"""
GPX Combiner mobile — Flask backend.

Reuses core/strava_client.py and core/gpx_core.py as-is — no business logic
rewritten here, just an HTTP layer + multi-user handling (each friend has
their own Strava account/token, stored in SQLite via models.py).

Deleting originals: NOT automated. The Strava API exposes no
DELETE /activities/{id} endpoint (checked against the official docs,
https://developers.strava.com/docs/reference/ — only POST/GET/PUT exist for
/activities). Scripting the website's own "Delete" button would bypass its
CSRF protection, which we've explicitly ruled out. So the app just provides
a direct link to each activity on Strava
(https://www.strava.com/activities/{id}): the user deletes it themselves
with one tap, the same way they normally would.

Expected environment variables:
    STRAVA_CLIENT_ID
    STRAVA_CLIENT_SECRET
    FLASK_SECRET_KEY       (to sign session cookies)
    APP_BASE_URL           (e.g. https://gpx-combiner-mobile.onrender.com)
"""

import hmac
import io
import json
import os
import secrets
import tempfile
import time
import urllib.parse
import zlib
from datetime import datetime, timedelta, timezone

from dotenv import load_dotenv
from flask import (
    Flask,
    request,
    jsonify,
    session,
    redirect,
    send_file,
    send_from_directory,
    render_template,
)

load_dotenv()  # reads mobile-app/.env if present — see .env.example

from models import init_db, upsert_user, get_user, delete_user
from core.strava_client import (
    StravaClient,
    StravaAuthError,
    StravaAPIError,
    build_gpx_from_activity,
)
from core.merge_core import (
    fit_to_gpx, merge as merge_recordings, DATA_FIELDS, TIME_SHIFT_STEP, TIME_SHIFT_MAX,
)
from core.gpx_core import (
    combine_gpx_files,
    extract_all_trksegs,
    extract_first_trkseg,
    segments_overlap_seconds,
    prepare_single_gpx,
    gpx_creator,
    extract_sort_key,
    parse_gpx_time,
    list_trkpts,
    keep_trkpt_ranges,
)

STRAVA_CLIENT_ID = os.environ["STRAVA_CLIENT_ID"]
STRAVA_CLIENT_SECRET = os.environ["STRAVA_CLIENT_SECRET"]
APP_BASE_URL = os.environ.get("APP_BASE_URL", "http://localhost:5000")
OAUTH_REDIRECT_URI = f"{APP_BASE_URL}/oauth/callback"

# Not a real version number (mobile has none, by design — see README): just
# a discreet build counter in the footer, incremented by one on every file
# handed over, so it's obvious at a glance whether the phone is actually
# running the latest deploy or an older cached one.
BUILD_ID = "67"

app = Flask(__name__)
app.secret_key = os.environ["FLASK_SECRET_KEY"]

# Persistent session (30 days): without this, a Flask session expires when
# the browser closes — on mobile, that would force every friend to
# reconnect to Strava every time they open the app. session.permanent is
# set to True at login time (see oauth_callback).
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)

# Session cookie only ever sent over HTTPS when the app is served over HTTPS
# (Render), but still usable on http://localhost for local testing. Lax:
# not sent with requests made from other sites, but still sent when Strava
# redirects back to /oauth/callback (a top-level navigation).
app.config["SESSION_COOKIE_SECURE"] = APP_BASE_URL.startswith("https://")
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"

# The phone gzips what it sends (see gzipBlob in static/app.js): GPX text
# shrinks several times, so even long ultra rides travel light.
# MAX_REQUEST_MB caps the bytes received, compressed or not (older browsers
# that can't compress send plain text). MAX_GPX_MB caps what a compressed
# request may expand to: processing takes about six times the GPX size in
# memory (measured: 50 MB of GPX peaks around 300 MB), and Render's free
# instance has 512 MB. Bigger files are for the desktop app.
MAX_REQUEST_MB = 30
MAX_GPX_MB = 60
app.config["MAX_CONTENT_LENGTH"] = MAX_REQUEST_MB * 1024 * 1024


class _TooLarge(Exception):
    pass


def _request_bytes():
    """The request's body, gunzipped first if the phone compressed it
    (Content-Encoding: gzip), without ever expanding past MAX_GPX_MB."""
    data = request.get_data()
    if request.headers.get("Content-Encoding", "").lower() == "gzip":
        limit = MAX_GPX_MB * 1024 * 1024
        d = zlib.decompressobj(16 + zlib.MAX_WBITS)
        try:
            data = d.decompress(data, limit + 1)
        except zlib.error:
            raise ValueError("bad gzip")
        if len(data) > limit or d.unconsumed_tail:
            raise _TooLarge()
    return data


def _request_json():
    return json.loads(_request_bytes())

init_db()


# ---------------------------------------------------------------------------
# Single page (the frontend handles everything else in JS, see static/app.js)
# ---------------------------------------------------------------------------
#
# The app itself is served under /app/ — deliberately NOT at the domain
# root — because that's also the installed PWA's manifest `scope`
# (static/manifest.json). Keeping /login and /oauth/callback outside that
# scope matters: see the comment on oauth_callback() below for why.

@app.route("/")
def root():
    return redirect("/app/")


@app.route("/app/")
def index():
    return render_template("index.html", build_id=BUILD_ID)


@app.route("/sw.js")
def service_worker():
    """Served from the domain root (not /static/sw.js) so its default scope
    is "/" — covering /app/. A service worker served from /static/ would
    default to a /static/-only scope and never control the app itself,
    which is enough to make Chrome consider the app not "installable" in
    the full sense (no controlling service worker), even though the
    manifest and icons are otherwise all correct."""
    return send_from_directory(app.static_folder, "sw.js")


# ---------------------------------------------------------------------------
# Authentication (Strava OAuth — one Strava account per friend)
# ---------------------------------------------------------------------------

@app.route("/login")
def login():
    """Redirects to Strava's authorization page. Each friend authorizes
    with their own account — a single Strava app (your Client ID) is
    shared by everyone, which Strava natively allows."""
    # A random `state`, kept in this browser's session and checked when
    # Strava sends the user back (see oauth_callback): proves the callback
    # answers a login started here, so nobody can slip their own Strava
    # account into someone else's browser via a crafted callback link.
    state = secrets.token_urlsafe(16)
    session["oauth_state"] = state
    params = {
        "client_id": STRAVA_CLIENT_ID,
        "redirect_uri": OAUTH_REDIRECT_URI,
        "response_type": "code",
        "scope": "activity:read_all,activity:write",
        "state": state,
    }
    return redirect(f"{StravaClient.AUTHORIZE_URL}?{urllib.parse.urlencode(params)}")


def _oauth_error_page(message):
    return render_template("oauth_error.html", message=message), 400


@app.route("/oauth/callback")
def oauth_callback():
    """Strava redirects here with a `code` to exchange for tokens.

    This route (like /login) lives OUTSIDE the installed PWA's manifest
    scope ("/app/") on purpose. On Android, a URL that falls INSIDE an
    installed PWA's scope can get "link-captured": the OS hands that
    navigation to the standalone app window instead of letting the current
    browser tab load it. Since this URL carries a Strava authorization
    `code` that can only ever be exchanged once, that hand-off used to
    trigger a race — the browser tab AND the freshly-opened app both tried
    to exchange the same code, and whichever lost got Strava's
    "AuthorizationCode ... invalid" error (shown as a raw, unstyled page,
    which is what looked like a "desktop mode" bug). Keeping /login and
    /oauth/callback outside /app/ keeps the whole Strava round-trip inside
    a single browser tab; the installed app only opens at the very end, on
    the plain /app/ URL, by which point there's no code left to reuse.

    The session check below is an extra safety net for any other browser
    with similar link-capturing behaviour: if a session already exists when
    this runs, some other near-simultaneous request already completed the
    login successfully, so this one is a harmless duplicate rather than a
    real failure.
    """
    code = request.args.get("code")
    error = request.args.get("error")
    if error or not code:
        if session.get("athlete_id"):
            return redirect("/app/")
        # Cancelled or denied on Strava's screen: back to the start screen,
        # which says so, rather than an error page.
        return redirect("/app/?auth=denied")

    # Must match the state stored by /login in this browser, and is used
    # only once. A duplicate of a callback that already logged the user in
    # (see above) finds no state left: harmless, same as below.
    expected_state = session.pop("oauth_state", None)
    if not expected_state or not hmac.compare_digest(expected_state, request.args.get("state", "")):
        if session.get("athlete_id"):
            return redirect("/app/")
        return _oauth_error_page(
            "This connection link has expired or didn't start here — just try connecting again."
        )

    config = {"client_id": STRAVA_CLIENT_ID, "client_secret": STRAVA_CLIENT_SECRET}
    client = StravaClient(config)
    try:
        client._exchange_code(code)  # private method of the shared module, reused as-is
        athlete = client.get_athlete()
    except (StravaAuthError, StravaAPIError) as e:
        if session.get("athlete_id"):
            return redirect("/app/")
        return _oauth_error_page(
            "Strava didn't accept that authorization. This can happen if the "
            "connection page was opened twice — just try connecting again."
        )

    upsert_user(
        athlete_id=athlete["id"],
        firstname=athlete.get("firstname", ""),
        lastname=athlete.get("lastname", ""),
        access_token=config["access_token"],
        refresh_token=config["refresh_token"],
        expires_at=config["expires_at"],
    )
    session.permanent = True
    session["athlete_id"] = athlete["id"]
    # `just_logged_in=1` lets the frontend force a single reload shortly after
    # landing (see static/app.js). This is unrelated to the duplicate-code
    # race that /login and /oauth/callback being outside the PWA's scope
    # already fixes — it's a separate, purely cosmetic issue: the very first
    # paint of this page, reached through this exact redirect chain, can
    # render zoomed out/"desktop-looking" even though the viewport meta tag
    # is correct; one reload always fixes it.
    return redirect("/app/?just_logged_in=1")


@app.route("/logout")
def logout():
    session.clear()
    return redirect("/app/")


@app.route("/disconnect", methods=["POST"])
def disconnect():
    """"Disconnect from Strava": removes the app's access to the user's
    Strava account, erases their tokens from this server and ends the
    session. Unlike /logout (this phone only), this frees the user's place
    among the athletes Strava lets this app connect (10 for now). If Strava
    can't be reached, the local part is done anyway and the answer says so
    ("revoked": false), so the app can point to Strava's own settings.
    POST with a JSON body only, so another site can't trigger it."""
    if not request.is_json:
        return jsonify({"error": "Expected a JSON request."}), 400
    athlete_id, user = _require_login()
    client = StravaClient({
        "client_id": STRAVA_CLIENT_ID,
        "client_secret": STRAVA_CLIENT_SECRET,
        "access_token": user["access_token"],
        "refresh_token": user["refresh_token"],
        "expires_at": user["expires_at"],
    })
    # deauthorize() is what actually removes the app from the athlete's
    # account (revoke() alone doesn't, see strava_client.py). If it fails,
    # still invalidate the token we hold, and tell the app so it can point
    # to Strava's own settings.
    revoked = True
    try:
        client.deauthorize()
    except (StravaAPIError, StravaAuthError):
        revoked = False
        try:
            client.revoke()
        except (StravaAPIError, StravaAuthError):
            pass
    delete_user(athlete_id)
    session.clear()
    return jsonify({"revoked": revoked})


@app.route("/me")
def me():
    """Returns the login state — used by the frontend to choose between the
    login screen and the main screen."""
    athlete_id = session.get("athlete_id")
    if not athlete_id:
        return jsonify({"logged_in": False})
    user = get_user(athlete_id)
    if not user:
        session.clear()
        return jsonify({"logged_in": False})
    return jsonify({
        "logged_in": True,
        "firstname": user["firstname"],
        "lastname": user["lastname"],
    })


class _ClientSession:
    """Builds a StravaClient from the tokens stored for the connected user,
    and saves any refreshed tokens back on exit (StravaClient mutates its
    `config` in place on a refresh)."""

    def __init__(self, athlete_id, user_row):
        self.athlete_id = athlete_id
        self.user_row = user_row
        self.client = StravaClient({
            "client_id": STRAVA_CLIENT_ID,
            "client_secret": STRAVA_CLIENT_SECRET,
            "access_token": user_row["access_token"],
            "refresh_token": user_row["refresh_token"],
            "expires_at": user_row["expires_at"],
        })

    def __enter__(self):
        return self.client

    def __exit__(self, exc_type, exc_val, exc_tb):
        # Always persist (a refresh may have happened during the call)
        cfg = self.client.config
        upsert_user(
            athlete_id=self.athlete_id,
            firstname=self.user_row["firstname"],
            lastname=self.user_row["lastname"],
            access_token=cfg["access_token"],
            refresh_token=cfg["refresh_token"],
            expires_at=cfg["expires_at"],
        )
        return False  # don't swallow exceptions


def _require_login():
    athlete_id = session.get("athlete_id")
    if not athlete_id:
        raise PermissionError("Not logged in")
    user = get_user(athlete_id)
    if not user:
        raise PermissionError("Unknown user — please log in again")
    return athlete_id, user


@app.errorhandler(PermissionError)
def handle_permission_error(e):
    return jsonify({"error": str(e)}), 401


@app.errorhandler(413)
@app.errorhandler(_TooLarge)
def handle_too_large(e):
    return jsonify({"error": f"Too much data at once (over {MAX_GPX_MB} MB of GPX). Try with fewer or smaller files, or use the desktop app for very long tracks."}), 413


@app.errorhandler(StravaAPIError)
def handle_strava_api_error(e):
    return jsonify({"error": f"Strava error: {e}"}), 502


# ---------------------------------------------------------------------------
# GPX Combiner features
# ---------------------------------------------------------------------------

@app.route("/activities", methods=["GET"])
def list_activities():
    """Lists the connected user's most recent Strava activities — or, with
    `after` and/or `before` (Unix timestamps, in seconds), those that
    started in that window (used to load one chosen day). Each activity
    includes `strava_url`, so the frontend can offer a direct link for
    manual deletion on Strava."""
    athlete_id, user = _require_login()
    per_page = int(request.args.get("per_page", 25))
    page = int(request.args.get("page", 1))
    after = request.args.get("after", type=int)
    before = request.args.get("before", type=int)
    with _ClientSession(athlete_id, user) as client:
        activities = client.list_activities(page=page, per_page=per_page, before=before, after=after)

    for a in activities:
        a["strava_url"] = f"https://www.strava.com/activities/{a['id']}"
        # Strava often gives the device right in the list: then the phone
        # never asks /activities/devices, so it is logged here too.
        _log_device(a.get("device_name"))
    return jsonify(activities)


# Device names already written to the log since this server started.
_devices_logged = set()


def _log_device(name, source=""):
    """Writes "device seen: <name>" to the server log (Render's logs) the
    first time a device name shows up since the server started — only the
    name, nothing about the user. Read from time to time to grow
    static/known_devices.json, the suggestions offered in "Recorded with".
    source="FIT": a name read from a FIT file by our own fit_device_name()
    rather than given by Strava — logged apart ("device seen (FIT): ..."),
    to spot devices it names badly (e.g. a raw product code)."""
    label = f"device seen ({source})" if source else "device seen"
    if name and (label, name) not in _devices_logged:
        _devices_logged.add((label, name))
        print(f"{label}: {name}", flush=True)


# Ids per /activities/devices request: one Strava call each (Strava's
# default read limit is 100 calls per 15 minutes for the whole app).
MAX_DEVICE_IDS = 20


@app.route("/activities/devices")
def activity_devices():
    """The device that recorded each of the given activities (?ids=1,2,3),
    as {id: device name, "" if unknown} — shown in the list so two
    recordings of the same ride (watch and bike computer) can be told
    apart, and kept as the GPX creator. The activity list doesn't carry
    it, only each activity's detail does: one Strava call per id. An id
    Strava refuses is left out (the phone may ask again later)."""
    athlete_id, user = _require_login()
    ids = [int(i) for i in request.args.get("ids", "").split(",") if i.strip().isdigit()][:MAX_DEVICE_IDS]
    devices = {}
    with _ClientSession(athlete_id, user) as client:
        for aid in ids:
            try:
                devices[str(aid)] = client.get_activity(aid).get("device_name") or ""
                _log_device(devices[str(aid)])
            except StravaAPIError:
                pass
    return jsonify(devices)


@app.route("/activities/<int:activity_id>/track")
def activity_track(activity_id):
    """The lat/lon points of one Strava activity, with each point's time as
    seconds from the start — used by the map preview and the trim screen on
    the selection screen, before anything is combined. Cheaper than reusing
    /combine's build_gpx_from_activity for this: no full GPX file needed.
    The times come with the same Strava response as the points, so they
    cost no extra request."""
    athlete_id, user = _require_login()
    with _ClientSession(athlete_id, user) as client:
        streams = client.get_streams(activity_id)
    points = streams.get("latlng", {}).get("data") or []
    times = streams.get("time", {}).get("data") or []
    return jsonify({"points": points, "times": times})


def _apply_trim(content, trim):
    """Keeps only the parts of one file chosen on the trim screen: trim is
    {"ranges": [[i, j], ...]}, each range a first and last track point to
    keep (both included), indexes as keep_trkpt_ranges() counts them — the
    phone counts them the same way. Several ranges keep several segments,
    e.g. around a pause. The last range is capped to the file's last point,
    as a safety net should the two counts ever differ by a few points at
    the end. Raises ValueError if the ranges don't fit."""
    if not trim:
        return content
    last = len(list_trkpts(content)) - 1
    ranges = [[int(a), int(b)] for a, b in trim.get("ranges") or []]
    if ranges and ranges[-1][1] > last:
        ranges[-1][1] = last
    return keep_trkpt_ranges(content, ranges)


@app.route("/combine", methods=["POST"])
def combine():
    """Combines Strava activities, locally-imported GPX files, or a mix of
    both. A single item is accepted too: it is returned on its own, readied
    for sending (prepare_single_gpx) instead of being combined.

    Strava activities: receives the full objects as returned by
    /activities, downloads each one's streams and rebuilds a GPX per
    activity (build_gpx_from_activity).

    Local files: the frontend has already read the GPX files from the
    phone's storage and sends their raw content directly — no Strava call
    needed.

    Everything is then put in chronological order and combined
    (combine_gpx_files) — exactly like the desktop app does.

    Each item can carry a "trim" ({"ranges": [[i, j], ...]}, see
    _apply_trim) set on the trim screen: only those parts of it are then
    used.

    Expected JSON body (either key, or both):
        {
          "activities": [ {...activity as returned by /activities..., "trim": {...} or null}, ... ],
          "local_files": [ {"name": "...", "content": "<gpx>...</gpx>", "trim": {...} or null}, ... ],
          "include": {"hr": true, "cadence": true, "power": true, "temp": true}  // optional
        }

    A request with local files only needs no Strava account at all (the
    "Continue without Strava" guest flow) — login is only required when
    there are Strava activities to fetch, the only part that actually calls
    the Strava API.
    """
    try:
        body = _request_json()
    except ValueError:
        return jsonify({"error": "The data sent couldn't be read. Try again."}), 400
    include = body.get("include")  # None => combine_gpx_files keeps everything by default

    try:
        # The untrimmed originals too: the result must not start on any of
        # their start seconds either (see shift_to_free_start).
        originals = [f["content"] for f in body.get("local_files") or []]
        files = [{"path": f["name"], "content": _apply_trim(f["content"], f.get("trim"))}
                 for f in body.get("local_files") or []]
        # What can't be used is left out, and said so: the review screen
        # lists it, so a result is never shown as complete when it isn't.
        left_out = []

        activities = body.get("activities") or []
        if activities:
            athlete_id, user = _require_login()
            with _ClientSession(athlete_id, user) as client:
                for activity in activities:
                    streams = client.get_streams(activity["id"])
                    # The recording device, kept as the GPX creator: already
                    # known when the phone got it for the list (see
                    # /activities/devices), otherwise read from the detail.
                    if "device_name" in activity:
                        device = activity["device_name"] or ""
                    else:
                        try:
                            device = client.get_activity(activity["id"]).get("device_name") or ""
                        except StravaAPIError:
                            device = ""
                        _log_device(device)
                    gpx_text = build_gpx_from_activity(activity, streams, creator=device)  # "" if unknown
                    if gpx_text is None:  # no GPS data (e.g. an indoor session)
                        left_out.append({"name": activity.get("name") or "An activity", "reason": "no GPS data"})
                        continue
                    originals.append(gpx_text)
                    files.append({"path": f"{activity['id']}.gpx",
                                  "content": _apply_trim(gpx_text, activity.get("trim"))})
    except ValueError:
        return jsonify({"error": "A trimmed part no longer fits its track. Open the trim screen again and re-apply."}), 400

    # combine_gpx_files expects files already sorted chronologically (oldest
    # first). Sorted here on each file's own start time, read the same way
    # for both sources and compared as real dates (local files don't all
    # write their times in the same format). A file whose time can't be
    # read goes last, in the order received.
    for f in [f for f in files if extract_first_trkseg(f["content"]) is None]:
        left_out.append({"name": f["path"], "reason": "no track"})
        files.remove(f)
    far_future = datetime.max.replace(tzinfo=timezone.utc)
    files.sort(key=lambda f: parse_gpx_time(extract_sort_key(f["content"], "")) or far_future)

    if not files:
        return jsonify({"error": "No GPS data found in the selection."}), 400

    if len(files) == 1:
        # A single item: nothing to combine, the file is just readied to be
        # sent on its own (e.g. a local GPX to upload, or a copy of an
        # existing activity).
        try:
            combined_text, skipped = prepare_single_gpx(files[0]["content"], include=include, also_avoid=originals), []
        except ValueError:
            return jsonify({"error": "No GPS track found in this file."}), 400
    else:
        combined_text, skipped = combine_gpx_files(files, include=include, also_avoid=originals)

    # The devices that recorded the sources, oldest source first: the
    # combined file keeps the oldest one's creator (it is the base), and the
    # review screen offers the others in a list. Sent as ASCII-only JSON so
    # any name fits in an HTTP header.
    devices = []
    for f in files:
        d = gpx_creator(f["content"])
        if d and d not in devices:
            devices.append(d)

    buffer = io.BytesIO(combined_text.encode("utf-8"))
    response = send_file(
        buffer,
        as_attachment=True,
        download_name="combined.gpx",
        mimetype="application/gpx+xml",
    )
    response.headers["X-Source-Devices"] = json.dumps(devices)
    if len(files) > 1:
        # Recordings of the same moment: the phone suggests merging instead.
        response.headers["X-Overlap-Seconds"] = str(
            segments_overlap_seconds(extract_all_trksegs(combined_text)))
    left_out += [{"name": p, "reason": "no track"} for p in skipped]  # none left by now
    if left_out:
        # ASCII-only JSON, so any name fits in an HTTP header
        response.headers["X-Left-Out"] = json.dumps(left_out)
    return response


# ---------------------------------------------------------------------------
# FIT files, and merging two recordings of the same ride
# ---------------------------------------------------------------------------

def _known_devices():
    """The names in static/known_devices.json (to name a FIT file's device
    the way Strava does), or none if it can't be read."""
    try:
        with open(os.path.join(app.static_folder, "known_devices.json"), encoding="utf-8") as f:
            return [d["name"] for d in json.load(f).get("devices", [])]
    except (OSError, ValueError, KeyError):
        return []


@app.route("/fit-to-gpx", methods=["POST"])
def fit_to_gpx_route():
    """A FIT activity file (the raw bytes, possibly gzipped by the phone) as
    a GPX text, its device kept as creator — so a FIT file can be used
    everywhere a local GPX can. No Strava account needed. ?name= sets the
    track name (the file name, on the phone)."""
    try:
        data = _request_bytes()
        name = request.args.get("name", "Activity")
        gpx = fit_to_gpx(data, name=name, known_devices=_known_devices())
        _log_device(gpx_creator(gpx), source="FIT")
    except ValueError:
        return jsonify({"error": "This FIT file couldn't be read as an activity with GPS positions."}), 400
    return app.response_class(gpx, mimetype="application/gpx+xml")


# The two recordings being merged, kept in memory between the preview calls
# (each change of a rule on the phone asks for a new preview: the sources are
# sent and fetched from Strava only once). Lost on a restart: the phone then
# starts again. Small: a few entries, half an hour at most.
MERGE_TTL_SECONDS = 30 * 60
MERGE_MAX_ENTRIES = 20
_merge_cache = {}


def _merge_cache_put(entry):
    now = time.time()
    for k in [k for k, v in _merge_cache.items() if now - v["at"] > MERGE_TTL_SECONDS]:
        del _merge_cache[k]
    while len(_merge_cache) >= MERGE_MAX_ENTRIES:
        del _merge_cache[min(_merge_cache, key=lambda k: _merge_cache[k]["at"])]
    token = secrets.token_urlsafe(16)
    _merge_cache[token] = {**entry, "at": now}
    return token


def _merge_cache_get(token):
    entry = _merge_cache.get(token or "")
    if not entry or time.time() - entry["at"] > MERGE_TTL_SECONDS:
        return None
    if entry.get("athlete_id") != session.get("athlete_id"):
        return None  # only the one who prepared it
    entry["at"] = time.time()
    return entry


@app.route("/merge/prepare", methods=["POST"])
def merge_prepare():
    """Prepares merging two recordings of the same ride. Body (JSON, may be
    gzipped), like /combine: two items, or more from exactly two devices
    (those of one device are combined first; "counts" says how many):
        {"activities": [...], "local_files": [...]}  (each with an optional "trim")
    Returns {"token", "devices", "names", "preview"}: the preview with the
    default rules (see core/merge_core.py). The two sources, oldest first,
    are A (0) and B (1)."""
    try:
        body = _request_json()
    except ValueError:
        return jsonify({"error": "The data sent couldn't be read. Try again."}), 400
    items, originals = [], []
    try:
        for f in body.get("local_files") or []:
            originals.append(f["content"])
            items.append({"content": _apply_trim(f["content"], f.get("trim")), "name": f.get("name", "")})
        activities = body.get("activities") or []
        if activities:
            athlete_id, user = _require_login()
            with _ClientSession(athlete_id, user) as client:
                for activity in activities:
                    streams = client.get_streams(activity["id"])
                    if "device_name" in activity:
                        device = activity["device_name"] or ""
                    else:
                        try:
                            device = client.get_activity(activity["id"]).get("device_name") or ""
                        except StravaAPIError:
                            device = ""
                        _log_device(device)
                    gpx_text = build_gpx_from_activity(activity, streams, creator=device)
                    if gpx_text is None:
                        return jsonify({"error": f"\"{activity.get('name', 'An activity')}\" has no GPS data."}), 400
                    originals.append(gpx_text)
                    items.append({"content": _apply_trim(gpx_text, activity.get("trim")), "name": activity.get("name", "")})
    except ValueError:
        return jsonify({"error": "A trimmed part no longer fits its track. Open the trim screen again and re-apply."}), 400
    far_future = datetime.max.replace(tzinfo=timezone.utc)
    start_of = lambda f: parse_gpx_time(extract_sort_key(f["content"], "")) or far_future
    if len(items) > 2:
        # The same ride recorded by 2 devices, one of which made several
        # activities (e.g. 2 watch activities + 1 bike computer): those of
        # each device are combined first, then merged like 2 recordings.
        groups = {}
        for f in sorted(items, key=start_of):
            groups.setdefault(gpx_creator(f["content"]), []).append(f)
        if "" in groups or len(groups) != 2:
            return jsonify({"error": "To merge more than 2 activities, they must come from exactly 2 known devices "
                                     "(e.g. 2 watch activities + 1 bike computer recording)."}), 400
        items = []
        for device, group in groups.items():
            if len(group) == 1:
                items.append(group[0])
                continue
            combined, _ = combine_gpx_files([{"path": f["name"], "content": f["content"]} for f in group],
                                            free_start=False)
            if segments_overlap_seconds(extract_all_trksegs(combined)) > 60:
                return jsonify({"error": f"Some activities of {device} overlap in time: they can't be one recording."}), 400
            items.append({"content": combined, "name": " + ".join(f["name"] for f in group), "count": len(group)})
    if len(items) != 2:
        return jsonify({"error": "Tick 2 recordings of the same ride (or several from one device and the other's)."}), 400

    items.sort(key=start_of)
    counts = [f.get("count", 1) for f in items]
    contents = [f["content"] for f in items]
    try:
        _, preview = merge_recordings(contents, detect=True)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    token = _merge_cache_put({"contents": contents, "originals": originals,
                              "athlete_id": session.get("athlete_id")})
    return jsonify({"token": token, "devices": [gpx_creator(c) for c in contents],
                    "names": [f["name"] for f in items], "counts": counts, "preview": preview})


def _merge_shift(shift):
    """The time shift asked by the phone for one recording whose clock is
    off ({"source", "seconds"}: whole quarters of an hour, 14 h at most).
    It corrects that file, whichever role it has: as the GPS base, the
    result gets its corrected times."""
    if not shift:
        return None
    seconds = int(shift.get("seconds") or 0)
    if seconds % TIME_SHIFT_STEP or abs(seconds) > TIME_SHIFT_MAX:
        raise ValueError("bad shift")
    return {"source": 1 if shift.get("source") == 1 else 0, "seconds": seconds} if seconds else None


def _merge_from_request():
    body = request.get_json(silent=True) or {}
    entry = _merge_cache_get(body.get("token"))
    if entry is None:
        return None, None, (jsonify({"error": "This merge has expired. Go back to the list and start it again."}), 410)
    rules = {k: v for k, v in (body.get("rules") or {}).items() if k in ("gps",) + DATA_FIELDS}
    try:
        shift = _merge_shift(body.get("shift"))
        gpx, preview = merge_recordings(entry["contents"], rules,
                                        ignore_stationary=body.get("ignore_stationary", True),
                                        also_avoid=entry["originals"], shift=shift)
    except (ValueError, KeyError, TypeError, IndexError):
        return None, None, (jsonify({"error": "These merge settings couldn't be applied."}), 400)
    return gpx, preview, entry


@app.route("/merge/preview", methods=["POST"])
def merge_preview_route():
    """The preview for other rules: {"token", "rules", "ignore_stationary"}."""
    gpx, preview, err = _merge_from_request()
    if gpx is None:
        return err[0], err[1]
    return jsonify({"preview": preview})


@app.route("/merge/build", methods=["POST"])
def merge_build():
    """The merged GPX, as /combine returns a combined one (same review
    screen afterwards): {"token", "rules", "ignore_stationary"}."""
    gpx, preview, entry = _merge_from_request()
    if gpx is None:
        return entry[0], entry[1]
    response = send_file(io.BytesIO(gpx.encode("utf-8")), as_attachment=True,
                         download_name="merged.gpx", mimetype="application/gpx+xml")
    devices = []
    for c in entry["contents"]:
        d = gpx_creator(c)
        if d and d not in devices:
            devices.append(d)
    rule = (request.get_json(silent=True) or {}).get("rules", {}).get("gps", {})
    gps_device = gpx_creator(entry["contents"][rule.get("source", 0) if rule.get("source") in (0, 1) else 0])
    if gps_device in devices:  # the GPS source's device first: the default
        devices.remove(gps_device)
        devices.insert(0, gps_device)
    response.headers["X-Source-Devices"] = json.dumps(devices)
    return response


@app.route("/upload", methods=["POST"])
def upload():
    """Uploads a combined GPX to Strava, then waits (polls) for Strava to
    finish processing it before responding."""
    athlete_id, user = _require_login()
    file = request.files["file"]
    name = request.form.get("name", "Combined activity")
    # The phone sends the file gzipped when it can ("combined.gpx.gz"):
    # passed on to Strava as is, in its "gpx.gz" format.
    suffix = ".gpx.gz" if (file.filename or "").endswith(".gz") else ".gpx"

    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        file.save(tmp.name)
        tmp_path = tmp.name

    try:
        with _ClientSession(athlete_id, user) as client:
            upload_id = client.upload_gpx(tmp_path, name=name, description="Created with GPX Combiner")
            deadline = time.time() + 60
            while time.time() < deadline:
                status = client.check_upload(upload_id)
                if status.get("activity_id"):
                    return jsonify(status)
                if status.get("error"):
                    return jsonify(status), 502
                time.sleep(2)
            return jsonify({
                "error": "Strava is taking longer than expected to process the upload."
            }), 504
    finally:
        os.unlink(tmp_path)


if __name__ == "__main__":
    app.run(debug=True)
