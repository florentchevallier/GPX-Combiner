"""
Merging two recordings of the same ride (e.g. a watch and a bike computer)
into one track, data by data — and reading FIT files.

Plain Python, no GUI dependency, like the rest of core/. Reading FIT files
needs the `fitdecode` package (imported only when a FIT file is read).

The rules (one per data, GPS included), chosen by the user:
    "only"       the data of one source only; nothing where it didn't record
    "priority"   one source over its coverage periods, the other elsewhere
    "follow_gps" (data only) at each moment, from the device the position
                 comes from (not offered on the phone for now)
    "remove"     (data only) left out of the file
A data held by one source only is "only" (keep) or "remove".

Priority is decided by PERIOD, never point by point: within a period
covered by the priority source, the other source is never used, even if
the priority source records less often (its seconds without a value stay
empty). A period ends at a real interruption: a gap longer than 30 s and
than 3 times that source's usual interval for that data.

The other source only fills a gap of the priority one (before it starts,
after it stops, or during an interruption) if it really moved during that
gap — left a 100 m circle: both devices usually auto-pause at stops, and
filling a stop with the other device's points would only add standing
still points and small jumps between the two GPS.

Stationary start and end of each source — from the first record until the
track first leaves a 100 m circle around its first position, and the same
from the end backwards; a part with no position at all counts as
stationary — are ignored by default when that source FILLS IN for the other
one (e.g. a bike computer left running two more minutes at home). A source
used first always keeps its own points and values, stationary or not.
"""

import re
import statistics
from datetime import datetime, timezone

from .gpx_core import (
    TRKPT_BLOCK_RE, LAT_RE, LON_RE, TIME_RE,
    parse_gpx_time, haversine_meters, gpx_creator, shift_to_free_start,
)

DATA_FIELDS = ("hr", "cad", "power", "temp")
GAP_MIN_SECONDS = 30          # shorter gaps never end a coverage period
GAP_INTERVAL_FACTOR = 3       # ...nor gaps under 3 x the usual interval
STATIONARY_RADIUS_M = 100     # leaving this circle = really moving
LOOKUP_TOLERANCE_S = 1        # a value this close in time counts as "at t"

ELE_RE = re.compile(r"<ele>\s*([^<]+?)\s*</ele>", re.I)
FIELD_RES = {
    "hr": re.compile(r"<(?:\w+:)?(?:hr|heartrate)>\s*([^<]+?)\s*<", re.I),
    "cad": re.compile(r"<(?:\w+:)?cad(?:ence)?>\s*([^<]+?)\s*<", re.I),
    "power": re.compile(r"<(?:\w+:)?(?:power|PowerInW|watts)>\s*([^<]+?)\s*<", re.I),
    "temp": re.compile(r"<(?:\w+:)?(?:atemp|temp|temperature)>\s*([^<]+?)\s*<", re.I),
}
TRK_NAME_RE = re.compile(r"<trk\b[^>]*>.*?<name>(.*?)</name>", re.I | re.S)
TYPE_RE = re.compile(r"<type>(.*?)</type>", re.I | re.S)


# ----------------------------------------------------------------------------
# Points: one dict per second {t, lat, lon, ele, hr, cad, power, temp}
# ----------------------------------------------------------------------------

def _num(s):
    try:
        v = float(s)
    except (TypeError, ValueError):
        return None
    return int(v) if v.is_integer() else v


def gpx_points(content):
    """The track points of a GPX text, sorted by time, one per second (a
    later point at the same second replaces an earlier one). Points
    without a readable time are left out (they can't be matched in time)."""
    by_t = {}
    for block in TRKPT_BLOCK_RE.findall(content):
        tm = TIME_RE.search(block)
        dt = parse_gpx_time(tm.group(1)) if tm else None
        if dt is None:
            continue
        lat, lon = LAT_RE.search(block), LON_RE.search(block)
        ele = ELE_RE.search(block)
        p = {"t": int(dt.timestamp()),
             "lat": _num(lat.group(1)) if lat else None,
             "lon": _num(lon.group(1)) if lon else None,
             "ele": _num(ele.group(1)) if ele else None}
        for key, rx in FIELD_RES.items():
            m = rx.search(block)
            p[key] = _num(m.group(1)) if m else None
        by_t[p["t"]] = p
    return [by_t[t] for t in sorted(by_t)]


def _fmt(v):
    return f"{v:.7f}".rstrip("0").rstrip(".") if isinstance(v, float) else str(v)


def points_to_gpx(points, name="Activity", gpx_type="", creator="", meta_time=None):
    """A GPX text in the format the rest of the app writes (Strava's own
    export layout: <power> and gpxtpx:atemp/hr/cad), one <trk><trkseg>."""
    from .strava_client import escape_xml
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        f'<gpx creator="{escape_xml(creator)}" version="1.1" '
        'xmlns="http://www.topografix.com/GPX/1/1" '
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1" '
        'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 '
        'http://www.topografix.com/GPX/1/1/gpx.xsd">',
    ]
    first = meta_time if meta_time is not None else (points[0]["t"] if points else None)
    if first is not None:
        lines += [" <metadata>", f"  <time>{iso(first)}</time>", " </metadata>"]
    lines += [" <trk>", f"  <name>{escape_xml(name)}</name>"]
    if gpx_type:
        lines.append(f"  <type>{escape_xml(gpx_type)}</type>")
    lines.append("  <trkseg>")
    for p in points:
        if p.get("lat") is None or p.get("lon") is None:
            continue
        ele = f"<ele>{_fmt(p['ele'])}</ele>" if p.get("ele") is not None else ""
        tpx = "".join(f"<gpxtpx:{tag}>{_fmt(p[key])}</gpxtpx:{tag}>"
                      for key, tag in (("temp", "atemp"), ("hr", "hr"), ("cad", "cad"))
                      if p.get(key) is not None)
        ext = (f"<power>{_fmt(p['power'])}</power>" if p.get("power") is not None else "") + \
              (f"<gpxtpx:TrackPointExtension>{tpx}</gpxtpx:TrackPointExtension>" if tpx else "")
        ext = f"<extensions>{ext}</extensions>" if ext else ""
        lines.append(f'   <trkpt lat="{_fmt(p["lat"])}" lon="{_fmt(p["lon"])}">{ele}'
                     f'<time>{iso(p["t"])}</time>{ext}</trkpt>')
    lines += ["  </trkseg>", " </trk>", "</gpx>"]
    return "\n".join(lines) + "\n"


# ----------------------------------------------------------------------------
# FIT files
# ----------------------------------------------------------------------------

FIT_SPORT_TO_GPX_TYPE = {"cycling": "cycling", "running": "running", "walking": "walking",
                         "hiking": "hiking", "swimming": "swimming",
                         "cross_country_skiing": "nordic_skiing", "alpine_skiing": "skiing"}
FIT_SUBSPORT_TO_GPX_TYPE = {"gravel_cycling": "gravel_biking", "mountain": "mountain_biking",
                            "trail": "trail_running", "e_bike_fitness": "ebikeride"}
FIT_MANUFACTURERS = {"garmin": "Garmin", "wahoo_fitness": "Wahoo", "coros": "COROS",
                     "suunto": "Suunto", "polar": "Polar", "hammerhead": "Hammerhead",
                     "bryton": "Bryton", "sigmasport": "Sigma", "igpsport": "iGPSPORT",
                     "magene": "Magene", "xoss": "XOSS", "apple": "Apple"}
GARMIN_FAMILIES = [("fr", "Forerunner"), ("fenix", "fēnix"), ("edge", "Edge"),
                   ("vivoactive", "vívoactive"), ("venu", "Venu"), ("instinct", "Instinct"),
                   ("epix", "epix"), ("enduro", "Enduro"), ("marq", "MARQ")]
SEMICIRCLE = 180 / 2 ** 31


def _norm(name):
    """Lower-case letters and digits only, for comparing device names."""
    import unicodedata
    s = unicodedata.normalize("NFKD", name)
    return "".join(c for c in s.lower() if c.isalnum())


def fit_device_name(manufacturer, product_name="", garmin_product="", known=()):
    """A readable device name from a FIT file's creator info, matched to a
    known Strava name when possible: Wahoo + "ELEMNT BOLT" gives "Wahoo
    ELEMNT BOLT"; Garmin's "fr955" gives "Garmin Forerunner 955"."""
    brand = FIT_MANUFACTURERS.get(str(manufacturer or ""), str(manufacturer or "").replace("_", " ").title())
    model = (product_name or "").strip()
    if not model and garmin_product:
        code = str(garmin_product).lower()
        for prefix, family in GARMIN_FAMILIES:
            if code.startswith(prefix):
                rest = code[len(prefix):].strip("_ ")
                model = f"{family} {rest.upper() if rest.isalpha() else rest}".strip()
                break
        else:
            model = code.replace("_", " ")
    name = f"{brand} {model}".strip() if model else brand
    for k in known:
        if _norm(k) == _norm(name):
            return k
    return name


def fit_to_points(data, known_devices=()):
    """(points, device name, gpx type) from the bytes of a FIT activity
    file. Raises ValueError if it can't be read as one."""
    import io
    import fitdecode
    by_t, device, fallback, sport, subsport = {}, "", "", "", ""
    try:
        with fitdecode.FitReader(io.BytesIO(data)) as fr:
            for fm in fr:
                if not isinstance(fm, fitdecode.FitDataMessage):
                    continue
                f = {fld.name: fld.value for fld in fm.fields if fld.value is not None}
                if fm.name == "device_info" and f.get("device_index") == "creator" and not device:
                    device = fit_device_name(f.get("manufacturer"), f.get("product_name", ""),
                                             f.get("garmin_product", ""), known_devices)
                elif fm.name == "file_id" and not fallback and f.get("manufacturer"):
                    # only if no "creator" device_info names the model better
                    # (Wahoo: file_id has a product number, device_info the name)
                    fallback = fit_device_name(f.get("manufacturer"), f.get("product_name", ""),
                                               f.get("garmin_product", ""), known_devices)
                elif fm.name == "session" and not sport:
                    sport, subsport = str(f.get("sport", "")), str(f.get("sub_sport", ""))
                elif fm.name == "record" and isinstance(f.get("timestamp"), datetime):
                    lat, lon = f.get("position_lat"), f.get("position_long")
                    p = {"t": int(f["timestamp"].timestamp()),
                         "lat": round(lat * SEMICIRCLE, 7) if isinstance(lat, int) else None,
                         "lon": round(lon * SEMICIRCLE, 7) if isinstance(lon, int) else None,
                         "ele": f.get("enhanced_altitude", f.get("altitude")),
                         "hr": f.get("heart_rate"), "cad": f.get("cadence"),
                         "power": f.get("power"), "temp": f.get("temperature")}
                    if isinstance(p["ele"], float):
                        p["ele"] = round(p["ele"], 1)
                    by_t[p["t"]] = p
    except (fitdecode.FitError, ValueError, KeyError, EOFError) as e:
        raise ValueError(f"Not a readable FIT activity file: {e}")
    if not by_t:
        raise ValueError("No records in this FIT file")
    device = device or fallback
    gpx_type = FIT_SUBSPORT_TO_GPX_TYPE.get(subsport) or FIT_SPORT_TO_GPX_TYPE.get(sport, sport if sport not in ("", "generic") else "")
    return [by_t[t] for t in sorted(by_t)], device, gpx_type


def fill_missing_positions(points):
    """Gives a position to the records a device made without a GPS fix
    (tunnel, underpass, start before the first fix): a GPX point must have
    one, and without it their data (heart rate, temperature...) would be
    lost. Between two fixes, the position is interpolated in time, as
    Strava does for its own streams; before the first fix or after the
    last one, that fix is repeated (usually the rider standing still).
    Changes the points in place."""
    fixes = [i for i, p in enumerate(points) if p["lat"] is not None and p["lon"] is not None]
    if not fixes:
        return points
    for i in range(fixes[0]):
        points[i]["lat"], points[i]["lon"] = points[fixes[0]]["lat"], points[fixes[0]]["lon"]
    for i in range(fixes[-1] + 1, len(points)):
        points[i]["lat"], points[i]["lon"] = points[fixes[-1]]["lat"], points[fixes[-1]]["lon"]
    for a, b in zip(fixes, fixes[1:]):
        if b - a < 2:
            continue
        pa, pb = points[a], points[b]
        span = pb["t"] - pa["t"]
        for i in range(a + 1, b):
            f = (points[i]["t"] - pa["t"]) / span
            points[i]["lat"] = round(pa["lat"] + f * (pb["lat"] - pa["lat"]), 7)
            points[i]["lon"] = round(pa["lon"] + f * (pb["lon"] - pa["lon"]), 7)
    return points


def fit_to_gpx(data, name="Activity", known_devices=()):
    """A FIT activity file as a GPX text, its device kept as creator.
    Records without a GPS fix keep their data (fill_missing_positions)."""
    points, device, gpx_type = fit_to_points(data, known_devices)
    if not any(p["lat"] is not None for p in points):
        raise ValueError("No GPS positions in this FIT file")
    fill_missing_positions(points)
    return points_to_gpx(points, name=name, gpx_type=gpx_type, creator=device)


# ----------------------------------------------------------------------------
# Coverage: stationary ends, periods per data
# ----------------------------------------------------------------------------

def moving_window(points):
    """(first, last) times of the part where the track really moves: from
    the last position inside a 100 m circle around the first position before
    it first leaves it, to the same seen from the end. None if the track
    never leaves the circle (or has no position): nothing is then treated
    as stationary."""
    fixes = [p for p in points if p["lat"] is not None and p["lon"] is not None]
    if not fixes:
        return None

    def edge(seq):
        origin, inside = seq[0], seq[0]
        for p in seq:
            if haversine_meters(origin["lat"], origin["lon"], p["lat"], p["lon"]) > STATIONARY_RADIUS_M:
                return inside["t"]
            inside = p
        return None

    start, end = edge(fixes), edge(fixes[::-1])
    if start is None or end is None or start >= end:
        return None
    return start, end


def periods(times):
    """The coverage periods [(start, end), ...] of sorted sample times:
    split only at a gap longer than 30 s and than 3 x the usual interval."""
    if not times:
        return []
    gaps = [b - a for a, b in zip(times, times[1:])]
    usual = statistics.median(gaps) if gaps else 1
    limit = max(GAP_MIN_SECONDS, GAP_INTERVAL_FACTOR * usual)
    out, start = [], times[0]
    for a, b in zip(times, times[1:]):
        if b - a > limit:
            out.append((start, a))
            start = b
    out.append((start, times[-1]))
    return out


def _in(t, pers):
    return any(a <= t <= b for a, b in pers)


def _moved(points):
    """Whether these points leave a 100 m circle around the first position."""
    fixes = [p for p in points if p["lat"] is not None and p["lon"] is not None]
    return any(haversine_meters(fixes[0]["lat"], fixes[0]["lon"], p["lat"], p["lon"]) > STATIONARY_RADIUS_M
               for p in fixes[1:])


def fill_gaps(prio_periods, other):
    """The gaps of the priority source's periods (over the other source's
    moving span) in which the other source really moved: the only times it
    may fill in. [(start, end), ...]"""
    lo, hi = other.window if other.window else (other.points[0]["t"], other.points[-1]["t"])
    gaps, cursor = [], lo
    for a, b in sorted(prio_periods):
        if a > cursor:
            gaps.append((cursor, min(a - 1, hi)))
        cursor = max(cursor, b + 1)
    if cursor <= hi:
        gaps.append((cursor, hi))
    return [(a, b) for a, b in gaps if a <= b
            and _moved([p for p in other.points if a <= p["t"] <= b])]


class Source:
    """One recording: its points, per-second lookups and coverage periods
    (restricted to its moving window when stationary ends are ignored)."""

    def __init__(self, points, ignore_stationary=True):
        self.points = points
        self.window = moving_window(points) if ignore_stationary else None
        lo, hi = self.window if self.window else (float("-inf"), float("inf"))
        self.by_t = {p["t"]: p for p in points}
        self.has = {k: any(p[k] is not None for p in points) for k in DATA_FIELDS}
        self.has["gps"] = any(p["lat"] is not None for p in points)
        key_of = lambda k: (lambda p: p["lat"] is not None) if k == "gps" else (lambda p: p[k] is not None)
        self.periods_all, self.periods = {}, {}
        for k in ("gps",) + DATA_FIELDS:
            times = [p["t"] for p in points if key_of(k)(p)]
            self.periods_all[k] = periods(times)
            self.periods[k] = periods([t for t in times if lo <= t <= hi])

    def value(self, key, t):
        """The value of a data at second t (or within 1 s), or None."""
        for dt in (0, -1, 1)[:1 + 2 * LOOKUP_TOLERANCE_S]:
            p = self.by_t.get(t + dt)
            if p is not None and p[key] is not None:
                return p[key]
        return None


# ----------------------------------------------------------------------------
# The merge
# ----------------------------------------------------------------------------

def default_rules(sources):
    """GPS: the first source, completed by the other; each data held by
    both: the same as the GPS (first source, completed by the other); held
    by one: kept; by none: absent. (The phone then makes the data follow
    the GPS choice until the user changes them.)"""
    rules = {"gps": {"rule": "priority", "source": 0}}
    for k in DATA_FIELDS:
        owners = [i for i, s in enumerate(sources) if s.has[k]]
        if len(owners) == 2:
            rules[k] = {"rule": "priority", "source": 0}
        elif owners:
            rules[k] = {"rule": "only", "source": owners[0]}
        else:
            rules[k] = {"rule": "remove"}
    return rules


def _runs(items):
    """[(t, label), ...] sorted -> [(start, end, label), ...], merged."""
    out = []
    for t, label in items:
        if out and out[-1][2] == label and t - out[-1][1] <= GAP_MIN_SECONDS:
            out[-1][1] = t
        else:
            out.append([t, t, label])
    return [tuple(r) for r in out]


def merge_points(sources, rules):
    """The merged points and, for the preview, which source each output
    point's position and data came from. sources: two Source objects."""
    g = rules["gps"]
    s_idx = g.get("source", 0)
    o_idx = 1 - s_idx
    S, O = sources[s_idx], sources[o_idx]
    picked = []  # (t, source index, point)
    if g["rule"] == "only":
        picked = [(p["t"], s_idx, p) for p in S.points if p["lat"] is not None]
    else:  # priority
        picked = [(p["t"], s_idx, p) for p in S.points
                  if p["lat"] is not None]
        taken = {t for t, _, _ in picked}
        # the base keeps all its own points, stationary ends included;
        # ignoring stationary ends only stops the OTHER one from filling in
        gaps = fill_gaps(S.periods_all["gps"], O)
        picked += [(p["t"], o_idx, p) for p in O.points
                   if p["lat"] is not None and p["t"] not in taken
                   and _in(p["t"], gaps) and _in(p["t"], O.periods["gps"])]
        picked.sort(key=lambda x: x[0])

    # for "priority" data: when the other source may fill in (see fill_gaps)
    data_gaps = {k: fill_gaps(sources[r["source"]].periods_all[k], sources[1 - r["source"]])
                 for k, r in rules.items() if k in DATA_FIELDS and r["rule"] == "priority"}

    out, used = [], {k: [] for k in ("gps",) + DATA_FIELDS}
    for t, src, p in picked:
        q = {"t": t, "lat": p["lat"], "lon": p["lon"], "ele": p["ele"]}
        used["gps"].append((t, src))
        for k in DATA_FIELDS:
            r = rules.get(k, {"rule": "remove"})
            val, frm = None, None
            if r["rule"] == "follow_gps":
                frm = src
            elif r["rule"] == "only":
                frm = r["source"] if _in(t, sources[r["source"]].periods_all[k]) else None
            elif r["rule"] == "priority":
                a, b = r["source"], 1 - r["source"]
                frm = a if _in(t, sources[a].periods_all[k]) else (
                    b if _in(t, data_gaps[k]) and _in(t, sources[b].periods[k]) else None)
            if frm is not None:
                val = sources[frm].value(k, t)
            q[k] = val
            used[k].append((t, frm if val is not None else None))
        out.append(q)
    return out, used


# ----------------------------------------------------------------------------
# Clocks that don't match: a file written in local time as if it were UTC
# (e.g. rebuilt by a browser extension from a start time typed by hand) is
# off by a whole time zone. Time zones are all multiples of 15 minutes.
# ----------------------------------------------------------------------------

TIME_SHIFT_STEP = 15 * 60
TIME_SHIFT_MAX = 14 * 3600
OFFSET_SAMPLES = 600          # points of the first recording compared
OFFSET_MIN_MATCHES = 30       # common seconds needed to judge an offset
OFFSET_GOOD_M = 50            # median gap of two tracks of the same ride
OFFSET_BAD_M = 150            # ...and of two clocks that don't match


def shift_points(points, seconds):
    """A copy of the points with their times moved by `seconds`."""
    return [{**p, "t": p["t"] + seconds} for p in points] if seconds else points


def detect_time_offset(pts0, pts1):
    """The shift (seconds, a multiple of 15 min) to add to the second
    recording's times so that both tracks are at the same place at the same
    time — 0 if they already are, or if no shift clearly does better (too
    little in common, different routes...). Compares the positions at the
    seconds both have, for every shift from -14 h to +14 h."""
    fix = lambda p: p["lat"] is not None and p["lon"] is not None
    a = [p for p in pts0 if fix(p)]
    b = {p["t"]: p for p in pts1 if fix(p)}
    if not a or not b:
        return 0
    step = max(1, len(a) // OFFSET_SAMPLES)
    sample = a[::step]

    def median_gap(shift):
        gaps = []
        for p in sample:
            t = p["t"] - shift
            q = b.get(t) or b.get(t - 1) or b.get(t + 1)
            if q is not None:
                gaps.append(haversine_meters(p["lat"], p["lon"], q["lat"], q["lon"]))
        return statistics.median(gaps) if len(gaps) >= OFFSET_MIN_MATCHES else None

    scores = {s: median_gap(s) for s in range(-TIME_SHIFT_MAX, TIME_SHIFT_MAX + 1, TIME_SHIFT_STEP)}
    found = {s: g for s, g in scores.items() if g is not None}
    if not found:
        return 0
    best = min(found, key=lambda s: (found[s], abs(s)))
    at_zero = scores.get(0)
    if best == 0 or found[best] > OFFSET_GOOD_M:
        return 0
    if at_zero is not None and (at_zero <= OFFSET_BAD_M or at_zero <= 4 * found[best]):
        return 0
    return best


def merge(contents, rules=None, ignore_stationary=True, also_avoid=(), shift=None, detect=False):
    """Merges two recordings (GPX texts) of the same ride.

    rules: {"gps": {"rule": "only"|"priority", "source": 0|1},
            "hr"/"cad"/"power"/"temp": {"rule": "follow_gps"|"only"|
            "priority"|"remove", "source": 0|1}} — defaults: default_rules().
    shift: {"source": 0|1, "seconds": n} moves that recording's times
    (clocks that don't match); the other one keeps its own.
    detect: also look for such a mismatch (preview["time_offset"]: the
    seconds to add to the second recording's times, 0 if none found).
    Returns (gpx_text, preview): the merged GPX (name, type and creator of
    the GPS source; start moved back to a second no source started on), and
    preview data for the review screen (see merge_preview)."""
    if len(contents) != 2:
        raise ValueError("Merging needs exactly two recordings")
    pts = [gpx_points(c) for c in contents]
    if not all(any(p["lat"] is not None for p in ps) for ps in pts):
        raise ValueError("Both recordings need GPS positions")
    offset = detect_time_offset(pts[0], pts[1]) if detect else None
    if shift and shift.get("seconds"):
        i = shift["source"]
        pts[i] = shift_points(pts[i], int(shift["seconds"]))
    sources = [Source(ps, ignore_stationary) for ps in pts]
    rules = {**default_rules(sources), **(rules or {})}
    merged, used = merge_points(sources, rules)
    if not merged:
        raise ValueError("Nothing to merge")
    base = contents[rules["gps"].get("source", 0)]
    name_m, type_m = TRK_NAME_RE.search(base), TYPE_RE.search(base)
    import html
    gpx = points_to_gpx(
        merged,
        name=html.unescape(name_m.group(1).strip()) if name_m else "Activity",
        gpx_type=html.unescape(type_m.group(1).strip()) if type_m else "",
        creator=gpx_creator(base),
    )
    gpx = shift_to_free_start(gpx, list(contents) + list(also_avoid))
    preview = merge_preview(sources, rules, merged, used)
    if offset is not None:
        preview["time_offset"] = offset
    return gpx, preview


MAP_POINTS = 1500  # at most, per line sent for the map
GRAPH_POINTS = 400  # at most, per curve sent for the graphs


def _thin(items, limit=MAP_POINTS):
    step = max(1, -(-len(items) // limit))
    out = items[::step]
    if items and out[-1] is not items[-1]:
        out.append(items[-1])
    return out


def _graph_series(pts, pers, limit):
    """[[t, v], ...] for a graph: per time bucket, [t, mean, min, max] —
    the mean is drawn as the curve, min-max as a light band, so a single
    aberrant value stays visible. Buckets never straddle two coverage
    periods; a bucket starting a new period is marked (5th item: 1) so the
    curve breaks only at real interruptions, never because of thinning."""
    if not pts:
        return []
    size = max(1, -(-len(pts) // max(1, limit)))
    out, bucket, cur = [], [], None

    def flush(new_period):
        vals = [v for _, v in bucket]
        t = bucket[len(bucket) // 2][0]
        row = [t, round(sum(vals) / len(vals), 1), min(vals), max(vals)]
        if new_period:
            row.append(1)
        out.append(row)

    start_flag = True
    for t, v in pts:
        idx = next((i for i, (a, b) in enumerate(pers) if a <= t <= b), None)
        if bucket and (idx != cur or len(bucket) >= size):
            flush(start_flag)
            start_flag = idx != cur
            bucket = []
        bucket.append((t, v))
        cur = idx
    flush(start_flag)
    return out


def merge_preview(sources, rules, merged, used):
    """What the merge screen draws: per source, its span, moving window,
    coverage periods per data and stationary start/end positions (for the
    map); for the result, which source each data comes from over time, the
    share of points that got a value, and the track itself, thinned out
    for the map ([t, lat, lon, source] per point)."""
    preview = {"sources": [], "result": {}, "rules": rules}
    for s in sources:
        lo, hi = s.window if s.window else (None, None)
        fix = lambda p: p["lat"] is not None and p["lon"] is not None
        stationary = [] if not s.window else [
            [[p["lat"], p["lon"]] for p in _thin([p for p in s.points if fix(p) and p["t"] <= lo])],
            [[p["lat"], p["lon"]] for p in _thin([p for p in s.points if fix(p) and p["t"] >= hi])],
        ]
        preview["sources"].append({
            "start": s.points[0]["t"], "end": s.points[-1]["t"],
            "window": list(s.window) if s.window else None,
            "has": s.has,
            "periods": {k: [list(p) for p in v] for k, v in s.periods_all.items()},
            "stationary": stationary,
        })
        series = {}
        for k in ("ele",) + DATA_FIELDS:
            pts = [[p["t"], p[k]] for p in s.points if p[k] is not None]
            if pts:
                pers = s.periods_all["gps" if k == "ele" else k]
                series[k] = _graph_series(pts, pers, GRAPH_POINTS)
        preview["sources"][-1]["series"] = series
    src_of = dict(used["gps"])
    preview["track"] = [[p["t"], p["lat"], p["lon"], src_of.get(p["t"])] for p in _thin(merged)]
    n = len(merged)
    for k, items in used.items():
        filled = sum(1 for _, src in items if src is not None)
        preview["result"][k] = {
            "runs": [list(r) for r in _runs(items)],
            "share": round(100 * filled / n) if n else 0,
        }
    return preview
