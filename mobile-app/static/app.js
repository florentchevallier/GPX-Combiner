/*
 * GPX Combiner mobile — frontend.
 *
 * A single page, several "views" shown/hidden in JS. No framework: keeps
 * mobile traffic light and the code simple to maintain for a project of
 * this size (5-15 users).
 *
 * Deleting originals: never automated (see app.py) — just a direct link to
 * each activity on Strava, which the user deletes themselves with one tap.
 */

// Sports offered in the review-page dropdown. Deliberately short list
// (bike/walk/hike/run) — the rest of the ~40 possible types stays editable
// directly in the Strava app after upload.
const SPORT_CHOICES = [
  { value: "cycling", label: "Cycling" },
  { value: "gravel_biking", label: "Gravel biking" },
  { value: "mountain_biking", label: "Mountain biking" },
  { value: "ebikeride", label: "E-bike ride" },
  { value: "EMountainBikeRide", label: "E-mountain bike" },
  { value: "running", label: "Running" },
  { value: "trail_running", label: "Trail running" },
  { value: "walking", label: "Walking" },
  { value: "hiking", label: "Hiking" },
];

// Strava activity ("type" field) -> value in the dropdown above, to
// preselect the right sport. Subset of the equivalent table in
// core/strava_client.py (STRAVA_TYPE_TO_GPX_TYPE) — just the sports
// covered by SPORT_CHOICES.
const STRAVA_TYPE_TO_SPORT_CHOICE = {
  Ride: "cycling", VirtualRide: "cycling",
  MountainBikeRide: "mountain_biking",
  GravelRide: "gravel_biking",
  EBikeRide: "ebikeride",
  EMountainBikeRide: "EMountainBikeRide",
  Run: "running", VirtualRun: "running",
  TrailRun: "trail_running",
  Walk: "walking", Hike: "hiking",
};

const MAX_ACTIVITIES = 10;
const MAX_ACTIVITIES_PRO = 20; // Pro mode allows loading further back in history
const PAGE_SIZE = 5;

// ---------------------------------------------------------------------------
// Post-login reload (cosmetic-only fix)
// ---------------------------------------------------------------------------
// Landing here right after the Strava OAuth redirect chain, the very first
// paint can render zoomed out / "desktop-looking" even though the viewport
// meta tag is correct — a rendering-only quirk of that specific navigation
// path. One reload always fixes it. Guarded with sessionStorage so it only
// ever fires once per session, never in a loop.
// Back from Strava's authorization screen without allowing access.
(function authDeniedNotice() {
  const params = new URLSearchParams(location.search);
  if (params.get("auth") !== "denied") return;
  const el = document.getElementById("splash-notice");
  el.textContent = "Strava access was not granted. You can try again, or continue without Strava.";
  el.classList.remove("hidden");
  history.replaceState(null, "", location.pathname);
})();

(function forcePostLoginReload() {
  const params = new URLSearchParams(location.search);
  if (params.get("just_logged_in") !== "1") return;
  if (sessionStorage.getItem("gpxc_post_login_reload_done") === "1") return;
  sessionStorage.setItem("gpxc_post_login_reload_done", "1");
  setTimeout(() => {
    location.replace(location.pathname); // drop the query param, avoid a back-button loop
  }, 300);
})();

// ---------------------------------------------------------------------------
// "Install as an app" — capture the browser's install signal immediately
// ---------------------------------------------------------------------------
// Chrome can fire `beforeinstallprompt` before init()'s first network round
// trip (the /me call) resolves, so this listener has to be attached at
// script-load time, not from inside the async splash-screen setup below —
// otherwise the event fires with nobody listening and is lost for good.
let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  wireInstallButton(); // in case the splash screen is already visible
});

// ---------------------------------------------------------------------------
// Strava's "recently deleted activities" recovery link
// ---------------------------------------------------------------------------
// That Strava page is desktop-only, and on Android a plain https:// link to
// strava.com gets claimed by the Strava app itself (which then says the
// page isn't available there). The `intent://` form below forces it open in
// Chrome instead — bypassing the Strava app — which at least gets the user
// to a real browser; they may still need to request the desktop site or
// open it on a computer, which the copy button covers either way. There's
// no equivalent trick on iOS (no way to reliably defeat Universal Links
// from a plain web page), so iOS keeps the normal https:// link.
const RECOVERY_URL = "https://www.strava.com/athlete/training/recently_deleted";

(function setupRecoveryLink() {
  const link = document.getElementById("recovery-link");
  if (link && /android/i.test(navigator.userAgent)) {
    link.href =
      "intent://www.strava.com/athlete/training/recently_deleted" +
      "#Intent;scheme=https;package=com.android.chrome;end";
  }

  const copyBtn = document.getElementById("copy-recovery-link");
  if (!copyBtn) return;
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(RECOVERY_URL);
    } catch (e) {
      // Clipboard API unavailable (older WebView, non-HTTPS context, etc.)
      const ta = document.createElement("textarea");
      ta.value = RECOVERY_URL;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    copyBtn.classList.add("copied");
    copyBtn.title = "Copied!";
    setTimeout(() => {
      copyBtn.classList.remove("copied");
      copyBtn.title = "Copy link";
    }, 1500);
  });
})();

function wireInstallButton() {
  if (!deferredInstallPrompt) return;
  const btn = document.getElementById("install-btn");
  if (!btn) return;
  btn.classList.remove("hidden");
  btn.onclick = async () => {
    btn.disabled = true;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    btn.classList.add("hidden");
  };
}

const state = {
  activities: [],       // all activities loaded so far
  page: 1,
  combinedBlobText: null, // text content of the combined GPX, waiting to be uploaded
  mode: "strava",       // "strava" with a Strava session (the list can then also hold local files), "local" in guest mode
  guestMode: false,     // true once "Continue without Strava" is chosen — no
                         // Strava session exists at all, so uploading is
                         // never offered, only combining local files and
                         // downloading the result (see enterGuestHome below).
  lastUploadSucceeded: false, // set once doUpload succeeds; read by the
                         // "← Back to list" handler to clear the selection
                         // and refresh the recent activities.
};

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

function showView(id) {
  document.querySelectorAll(".view").forEach(el => el.classList.add("hidden"));
  document.getElementById(id).classList.remove("hidden");
}

function formatDistance(meters) {
  return (meters / 1000).toFixed(1) + " km";
}

function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  // "21 min", "2h05": never "21:30", which reads like a time of day.
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}`;
  if (m > 0) return `${m} min`;
  return `${s} s`;
}

// The start time shown next to the date: for a Strava activity, its own
// local time (start_date_local is the local clock time, written with a "Z"
// that doesn't mean UTC); for a local file, its UTC time shown in the
// phone's time zone.
function formatStartTime(activity) {
  const iso = activity.start_date_local || "";
  if (!activity._isLocal) return iso.slice(11, 16);
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

// A time of day from a timestamp in ms (shown in the phone's own time
// zone), or "—" when the point has no time.
function formatClock(ms, withSeconds = true) {
  if (ms == null) return "—";
  const opts = { hour: "2-digit", minute: "2-digit" };
  if (withSeconds) opts.second = "2-digit";
  return new Date(ms).toLocaleTimeString("en-GB", opts);
}

function formatDate(isoLocal) {
  const d = new Date(isoLocal);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// ---------------------------------------------------------------------------
// Login / home screen
// ---------------------------------------------------------------------------

async function init() {
  const res = await fetch("/me");
  const me = await res.json();
  if (!me.logged_in) {
    showView("view-splash");
    setupInstallHint();
    return;
  }
  document.getElementById("user-label").textContent =
    `Logged in as ${me.firstname} ${me.lastname}`;
  showView("view-home");
  await loadActivities();
}

// ---------------------------------------------------------------------------
// "Continue without Strava" — local-files-only guest flow
// ---------------------------------------------------------------------------
// No Strava account, no login at all: just load local GPX files, combine,
// and download the result. /combine accepts local_files without a session
// (see app.py); /upload still requires one, so the upload button is simply
// never shown in this mode — there's nothing to upload to.

function enterGuestHome() {
  state.guestMode = true;
  state.mode = "local";
  state.activities = [];

  document.getElementById("user-label").textContent =
    "Local mode — no Strava account connected.";
  document.getElementById("activity-list-heading").textContent = "Files to combine";
  document.getElementById("day-btn").classList.add("hidden");
  document.getElementById("disconnect-btn").classList.add("hidden");
  document.getElementById("load-more-btn").classList.add("hidden");
  document.getElementById("activities-max-hint").classList.add("hidden");
  document.getElementById("logout-link").classList.add("hidden");
  document.getElementById("connect-strava-link").classList.remove("hidden");

  renderActivityList();
  updateCombineButtonState();
  closeHomeMap();
  showView("view-home");
}

document.getElementById("guest-btn").addEventListener("click", enterGuestHome);

// ---------------------------------------------------------------------------
// "Install as an app" hint (splash screen only, first-time visitors)
// ---------------------------------------------------------------------------

function isRunningStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches
    || window.navigator.standalone === true; // legacy iOS Safari flag
}

function setupInstallHint() {
  if (isRunningStandalone()) return; // already installed — nothing to suggest

  const hint = document.getElementById("install-hint");
  const instructions = document.getElementById("install-instructions");
  hint.classList.remove("hidden");

  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIOS) {
    // No install API on iOS Safari — only the manual Share-sheet route exists.
    instructions.textContent = 'Tap the Share icon, then "Add to Home Screen".';
    instructions.classList.remove("hidden");
    return;
  }

  // Android/Chrome: pick up an already-captured install prompt (see the
  // top of this file), or wait for one to arrive. Either way, also show the
  // manual fallback — Chrome's menu often bundles "Install" together with
  // "Create shortcut" under one entry, and only the former actually installs
  // the app (the shortcut option just opens the page in a browser tab).
  wireInstallButton();
  instructions.textContent =
    'Or open Chrome\'s menu (⋮) → "Install app". If it offers both ' +
    '"Install" and "Create shortcut", choose Install.';
  instructions.classList.remove("hidden");
}

// All items live in one list (state.activities), newest first, each tagged
// with the section it is shown in (activity._section): "recent" (the latest
// Strava activities), "day:YYYY-MM-DD" (a day picked with 📅) or "local"
// (GPX files from the phone). Ticked items can be combined across sections.
// Compared as real dates: Strava's and local files' times aren't always
// written in the same format.
function sortActivitiesNewestFirst() {
  const t = a => Date.parse(a.start_date) || 0;
  state.activities.sort((a, b) => t(b) - t(a));
}

// The activities cap (10, or 20 in Pro mode) counts the recent activities
// only — local files and days picked with 📅 don't use it up.
function stravaActivityCount() {
  return state.activities.filter(a => a._section === "recent").length;
}

async function loadActivities() {
  const res = await fetch(`/activities?page=${state.page}&per_page=${PAGE_SIZE}`);
  if (!res.ok) {
    showHomeError("Couldn't load your activities. Try again later.");
    return;
  }
  const newActivities = await res.json();
  // An activity already shown (in a day picked with 📅) stays where it is.
  const shown = new Set(state.activities.map(a => String(a.id)));
  for (const a of newActivities) {
    if (shown.has(String(a.id))) continue;
    a._section = "recent";
    state.activities.push(a);
  }
  sortActivitiesNewestFirst();
  renderActivityList();
  loadDevices();

  // Pro mode allows loading two extra pages (10 -> 20) — same idea as the
  // extra HR/cadence/power/temp fields it unlocks, for people who want to
  // dig further into their history.
  const proMode = document.getElementById("pro-mode-toggle").checked;
  const maxActivities = proMode ? MAX_ACTIVITIES_PRO : MAX_ACTIVITIES;
  const reachedMax = stravaActivityCount() >= maxActivities;
  const loadMoreBtn = document.getElementById("load-more-btn");
  const maxHint = document.getElementById("activities-max-hint");
  if (reachedMax || newActivities.length < PAGE_SIZE) {
    loadMoreBtn.classList.add("hidden");
    // Only worth pointing to the desktop app when there's a real reason to
    // think older activities exist beyond this cap (a full last page) —
    // not when Strava itself just ran out.
    maxHint.classList.toggle("hidden", !(reachedMax && newActivities.length === PAGE_SIZE));
  } else {
    loadMoreBtn.classList.remove("hidden");
    maxHint.classList.add("hidden");
  }
}

// The device a local GPX says recorded it (its creator attribute), or "".
function localCreator(text) {
  const m = /<gpx\b[^>]*?\bcreator\s*=\s*"([^"]*)"/i.exec(text || "");
  if (!m) return "";
  const el = document.createElement("textarea");
  el.innerHTML = m[1]; // decodes &amp; etc.
  return el.value.trim();
}

// The device of each Strava activity shown (watch, bike computer...) isn't
// in Strava's activity list: it's fetched in the background once the list
// is drawn (one Strava call per activity, on the server), then the list is
// redrawn with it. Asked once per activity and remembered (a device never
// changes), so an activity loaded again — e.g. after "Back to list" — gets
// it straight away.
const deviceCache = new Map();   // activity id -> device name ("" if unknown)
const devicePending = new Set(); // ids being asked right now

async function loadDevices() {
  if (state.guestMode) return;
  let filled = false;
  for (const a of state.activities) {
    if (!a._isLocal && !("device_name" in a) && deviceCache.has(String(a.id))) {
      a.device_name = deviceCache.get(String(a.id));
      filled = true;
    }
  }
  if (filled) renderActivityList();
  const ids = state.activities
    .filter(a => !a._isLocal && !("device_name" in a) && !devicePending.has(String(a.id)))
    .map(a => String(a.id));
  if (ids.length === 0) return;
  ids.forEach(id => devicePending.add(id));
  try {
    const res = await fetch(`/activities/devices?ids=${ids.join(",")}`);
    if (!res.ok) throw new Error("devices not loaded");
    const devices = await res.json();
    for (const [id, d] of Object.entries(devices)) deviceCache.set(id, d);
    for (const a of state.activities) {
      const d = deviceCache.get(String(a.id));
      if (!a._isLocal && d !== undefined) a.device_name = d;
    }
    renderActivityList();
    rememberDevicesOfList();
  } catch (e) {
    // left without a device; asked again next time the list loads
  } finally {
    ids.forEach(id => devicePending.delete(id));
  }
}

function activityItem(activity, isChecked) {
  const li = document.createElement("li");
  li.className = "activity-item";
  const device = activity._isLocal ? localCreator(activity._localContent) : activity.device_name;
  const start = formatStartTime(activity);
  const when = formatDate(activity.start_date_local) + (start ? `, ${start}` : "");
  const metaLine = (activity._isLocal
    ? `Local ${activity._isFit ? "FIT" : "GPX"} file · ${when}`
    : `${escapeHtml(activity.type)} · ${when} · ` +
      `${formatDuration(activity.moving_time)} · ${formatDistance(activity.distance)}`) +
    (device ? ` · ${escapeHtml(device)}` : "");
  const id = String(activity.id);
  const t = activity._trim;
  const trimLine = t
    ? `<div class="activity-trim">✂️ Trimmed: ${formatClock(t.startTime, false)} → ${formatClock(t.endTime, false)}` +
      `${t.ranges.length > 1 ? ` · ${t.ranges.length} parts` : ""}</div>`
    : "";
  li.innerHTML = `
    <input type="checkbox" data-id="${escapeHtml(id)}" ${isChecked ? "checked" : ""}>
    <div class="activity-info">
      <div class="activity-name">${escapeHtml(activity.name)}</div>
      <div class="activity-meta">${metaLine}</div>
      ${trimLine}
    </div>
    <button type="button" class="trim-btn" data-trim-id="${escapeHtml(id)}"
            title="Trim" aria-label="Trim ${escapeHtml(activity.name)}">✂️</button>
  `;
  return li;
}

// "2026-11-12" -> "12 Nov 2026" (read as a calendar day, not a UTC instant,
// so it never shows the day before in a western time zone).
function formatDay(day) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// A titled list under the recent activities, with a ✕ to remove it.
function listSection(key, title) {
  const section = document.createElement("section");
  section.className = "list-section";
  section.dataset.section = key;
  section.innerHTML = `
    <div class="list-section-header">
      <h2>${escapeHtml(title)}</h2>
      <button type="button" class="section-remove" data-section="${escapeHtml(key)}"
              title="Remove from the list" aria-label="Remove ${escapeHtml(title)} from the list">✕</button>
    </div>
    <ul class="activity-list"></ul>
  `;
  return section;
}

function renderActivityList() {
  const home = document.getElementById("view-home");
  const recentList = document.getElementById("activity-list");
  const extra = document.getElementById("extra-sections");
  // The lists are redrawn each time (more activities loaded, files or a day
  // added), so remember what was ticked to tick it again.
  const boxes = Array.from(home.querySelectorAll(".activity-list input[type=checkbox]"));
  const known = new Set(boxes.map(cb => cb.dataset.id));
  const wasChecked = new Set(boxes.filter(cb => cb.checked).map(cb => cb.dataset.id));
  // Local files are checked by default when they first appear (the user
  // just picked them deliberately from their phone) — Strava activities
  // stay opt-in.
  const item = (a) => {
    const id = String(a.id);
    return activityItem(a, wasChecked.has(id) || (a._isLocal && !known.has(id)));
  };
  recentList.innerHTML = "";
  extra.innerHTML = "";

  if (state.guestMode) {
    // no Strava at all: the files are the whole list, no sections
    state.activities.forEach(a => recentList.appendChild(item(a)));
  } else {
    state.activities.filter(a => a._section === "recent").forEach(a => recentList.appendChild(item(a)));
    const days = [...new Set(state.activities.map(a => a._section).filter(s => s && s.startsWith("day:")))]
      .sort().reverse();
    for (const key of days) {
      const section = listSection(key, formatDay(key.slice(4)));
      const ul = section.querySelector("ul");
      state.activities.filter(a => a._section === key).forEach(a => ul.appendChild(item(a)));
      extra.appendChild(section);
    }
    const locals = state.activities.filter(a => a._section === "local");
    if (locals.length > 0) {
      const section = listSection("local", "Local files");
      const ul = section.querySelector("ul");
      locals.forEach(a => ul.appendChild(item(a)));
      extra.appendChild(section);
    }
  }
  updateCombineButtonState();
}

function getSelectedActivities() {
  // Compared as strings: Strava activity ids are numbers, local-file ids
  // are strings like "local-3" — String(a.id) makes both sides match.
  const checked = new Set(
    Array.from(document.querySelectorAll("#view-home .activity-list input[type=checkbox]:checked"))
      .map(cb => cb.dataset.id)
  );
  return state.activities.filter(a => checked.has(String(a.id)));
}

// One selected item is allowed too: nothing to combine then, the item just
// goes on to the review screen by itself (a local GPX to upload, or a copy
// of an existing activity) — the button says so.
function combineButtonLabel(selected) {
  if (selected.length !== 1) return "Combine selected activities";
  return selected[0]._isLocal ? "Continue with selected file" : "Continue with selected activity";
}

function updateCombineButtonState() {
  const combineBtn = document.getElementById("combine-btn");
  const selected = getSelectedActivities();
  combineBtn.disabled = selected.length < 1;
  combineBtn.textContent = combineButtonLabel(selected);
  document.getElementById("merge-btn").disabled = !canMerge(selected);
}

// Merging takes 2 recordings of one ride — or more, from exactly 2 known
// devices (e.g. 2 watch activities + 1 bike computer recording): the server
// combines those of one device first.
function itemDevice(a) {
  return a._isLocal ? localCreator(a._localContent) : (a.device_name || "");
}

function canMerge(selected) {
  if (selected.length === 2) return true;
  if (selected.length < 2) return false;
  const devices = selected.map(itemDevice);
  return !devices.includes("") && new Set(devices).size === 2;
}

function showHomeError(msg) {
  const el = document.getElementById("home-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

// ---------------------------------------------------------------------------
// Map preview (Leaflet + OSM tiles)
// ---------------------------------------------------------------------------
// Two independent toggles: one on the selection screen (one track per
// selected activity, distinct colors, before anything is combined) and one
// on the review screen (the single already-combined track). Each opens on
// first click and closes on the second; content is (re)computed fresh every
// time it opens rather than kept live in sync with the checkboxes, since
// that's simpler and matches how the rest of this app already works.
//
// No green anywhere in this palette — it disappears against OSM's parks and
// forests. (Note: #ffff33 is a pale yellow and can also wash out against
// some light tile colors — worth an eye on real tiles, but left as chosen.)
const TRACK_COLORS = ["#e41a1c", "#377eb8", "#984ea3", "#ff7f00", "#ffff33", "#f781bf"];

const mapInstances = {}; // "home" | "review" -> Leaflet map, created lazily

function ensureMap(containerId, key) {
  if (!mapInstances[key]) {
    mapInstances[key] = L.map(containerId);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(mapInstances[key]);
  }
  return mapInstances[key];
}

// Removes everything drawn on a map — tracks, dots, labels — but not the
// map tiles themselves.
function clearMapLayers(map) {
  map.eachLayer((layer) => {
    if (!(layer instanceof L.TileLayer)) map.removeLayer(layer);
  });
}

// Start = filled dot in the track's color; finish = white-filled dot with a
// colored ring — a simple way to tell the two ends apart without needing
// custom marker icons.
// points: [[lat, lon], ...], or a list of such parts for a track trimmed
// into several parts (drawn as one line with gaps).
function drawTrack(map, points, color) {
  if (!points || points.length === 0) return null;
  const parts = Array.isArray(points[0][0]) ? points : [points];
  const flat = parts.flat();
  if (flat.length < 2) return null;
  const line = L.polyline(parts, { color, weight: 4 }).addTo(map);
  L.circleMarker(flat[0], { radius: 6, color: "#fff", weight: 2, fillColor: color, fillOpacity: 1 }).addTo(map);
  L.circleMarker(flat[flat.length - 1], { radius: 6, color, weight: 2, fillColor: "#fff", fillOpacity: 1 }).addTo(map);
  return line;
}

function extractPointsFromGpxText(gpxText) {
  const doc = new DOMParser().parseFromString(gpxText, "application/xml");
  const points = [];
  doc.querySelectorAll("trkpt").forEach((pt) => {
    const lat = parseFloat(pt.getAttribute("lat"));
    const lon = parseFloat(pt.getAttribute("lon"));
    if (!Number.isNaN(lat) && !Number.isNaN(lon)) points.push([lat, lon]);
  });
  return points;
}

async function fetchStravaTrackPoints(activityId) {
  const res = await fetch(`/activities/${activityId}/track`);
  const data = await res.json().catch(() => ({}));
  return data.points || [];
}

function renderMapLegend(containerId, entries) {
  let legend = document.getElementById(`${containerId}-legend`);
  if (legend) legend.remove();
  if (entries.length === 0) return;
  legend = document.createElement("div");
  legend.id = `${containerId}-legend`;
  legend.className = "map-legend";
  for (const { name, color } of entries) {
    const item = document.createElement("div");
    item.className = "map-legend-item";
    const dot = document.createElement("span");
    dot.className = "map-legend-dot";
    dot.style.background = color;
    item.appendChild(dot);
    item.append(name);
    legend.appendChild(item);
  }
  document.getElementById(containerId).insertAdjacentElement("afterend", legend);
}

function closeHomeMap() {
  homeMapOpen = false;
  document.getElementById("home-map").classList.add("hidden");
  const legend = document.getElementById("home-map-legend");
  if (legend) legend.remove();
}

let homeMapOpen = false;
document.getElementById("map-toggle-home-btn").addEventListener("click", async () => {
  if (homeMapOpen) {
    closeHomeMap();
    return;
  }

  const selected = getSelectedActivities();
  if (selected.length === 0) {
    showHomeError("Select at least one activity to preview on the map.");
    return;
  }
  clearHomeError();

  homeMapOpen = true;
  const container = document.getElementById("home-map");
  container.classList.remove("hidden");
  const map = ensureMap("home-map", "home");
  requestAnimationFrame(() => map.invalidateSize());
  clearMapLayers(map);

  const lines = [];
  const legendEntries = [];
  for (let i = 0; i < selected.length; i++) {
    const activity = selected[i];
    const color = TRACK_COLORS[i % TRACK_COLORS.length];
    // a trimmed item: its kept parts, each drawn on its own
    const points = activity._trim && activity._track
      ? activity._trim.ranges.map(([i, j]) => activity._track.points.slice(i, j + 1).filter(Boolean))
        .filter(p => p.length > 0)
      : activity._isLocal
        ? extractPointsFromGpxText(activity._localContent)
        : await fetchStravaTrackPoints(activity.id);
    const line = drawTrack(map, points, color);
    if (line) {
      lines.push(line);
      legendEntries.push({ name: activity.name, color });
    }
  }
  renderMapLegend("home-map", legendEntries);
  if (lines.length > 0) {
    map.fitBounds(L.featureGroup(lines).getBounds().pad(0.1));
  }
});

let reviewMapOpen = false;
function closeReviewMap() {
  reviewMapOpen = false;
  document.getElementById("review-map").classList.add("hidden");
}

document.getElementById("map-toggle-review-btn").addEventListener("click", () => {
  if (reviewMapOpen) {
    closeReviewMap();
    return;
  }
  reviewMapOpen = true;
  const container = document.getElementById("review-map");
  container.classList.remove("hidden");
  const map = ensureMap("review-map", "review");
  requestAnimationFrame(() => map.invalidateSize());
  clearMapLayers(map);

  const points = extractPointsFromGpxText(state.combinedBlobText);
  const line = drawTrack(map, points, TRACK_COLORS[0]);
  if (line) map.fitBounds(line.getBounds().pad(0.1));
});

function clearHomeError() {
  document.getElementById("home-error").classList.add("hidden");
}

// Text gzipped by the browser itself, for sending: GPX shrinks several
// times, which matters for long rides on a phone connection (and for
// Strava's file size limit). null where the browser can't compress (older
// ones): the text is then sent as is.
async function gzipBlob(text) {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
    return await new Response(stream).blob();
  } catch (e) {
    return null;
  }
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s ?? "";
  return div.innerHTML;
}

// ---------------------------------------------------------------------------
// Pro mode
// ---------------------------------------------------------------------------

// Now in the help window's settings: "Load up to 20 recent Strava
// activities". Choosing which data to keep moved to the review screen.
document.getElementById("pro-mode-toggle").addEventListener("change", (e) => {
  // Turning pro mode on raises the activities cap (10 -> 20) — if the
  // normal cap was already hit, "Load 5 more" needs to reappear so the two
  // extra pages are actually reachable.
  if (e.target.checked && state.mode === "strava" &&
      stravaActivityCount() >= MAX_ACTIVITIES && stravaActivityCount() < MAX_ACTIVITIES_PRO) {
    document.getElementById("load-more-btn").classList.remove("hidden");
    document.getElementById("activities-max-hint").classList.add("hidden");
  }
});

// ---------------------------------------------------------------------------
// Help: a window over the app (❔ at the top right of every screen)
// ---------------------------------------------------------------------------

function openHelp() {
  document.getElementById("help-overlay").classList.remove("hidden");
  document.body.classList.add("modal-open");
}

function closeHelp() {
  document.getElementById("help-overlay").classList.add("hidden");
  document.body.classList.remove("modal-open");
}

document.querySelectorAll(".help-btn").forEach(b => b.addEventListener("click", openHelp));
document.getElementById("help-close").addEventListener("click", closeHelp);
document.getElementById("help-overlay").addEventListener("click", (e) => {
  if (e.target.id === "help-overlay") closeHelp();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeHelp();
});

// ---------------------------------------------------------------------------
// Data to keep (review screen): one box per data the file actually has,
// all ticked; an unticked one is removed from what is sent or saved.
// ---------------------------------------------------------------------------

const DATA_KEEP = [
  ["hr", "💗 Heart rate", /<gpxtpx:hr>/i, /<gpxtpx:hr>[\s\S]*?<\/gpxtpx:hr>/gi],
  ["cadence", "🦵 Cadence", /<gpxtpx:cad>/i, /<gpxtpx:cad>[\s\S]*?<\/gpxtpx:cad>/gi],
  ["power", "⚡ Power", /<(?:power|gpxpx:PowerInWatts)>/i,
   /<power>[\s\S]*?<\/power>|<gpxpx:PowerInWatts>[\s\S]*?<\/gpxpx:PowerInWatts>/gi],
  ["temp", "🌡️ Temperature", /<gpxtpx:atemp>/i, /<gpxtpx:atemp>[\s\S]*?<\/gpxtpx:atemp>/gi],
];

function renderDataKeep() {
  const box = document.getElementById("data-keep");
  box.innerHTML = "";
  const text = state.combinedBlobText || "";
  const present = DATA_KEEP.filter(([, , detect]) => detect.test(text));
  for (const [key, label] of present) {
    const l = document.createElement("label");
    l.innerHTML = `<input type="checkbox" data-key="${key}" checked> ${label}`;
    box.appendChild(l);
  }
  document.getElementById("data-keep-block").classList.toggle("hidden", present.length === 0);
}

function applyDataToKeep(gpxText) {
  let out = gpxText;
  for (const [key, , , strip] of DATA_KEEP) {
    const box = document.querySelector(`#data-keep input[data-key="${key}"]`);
    if (box && !box.checked) out = out.replace(strip, "");
  }
  if (out === gpxText) return gpxText;
  return out
    .replace(/<gpxtpx:TrackPointExtension>\s*<\/gpxtpx:TrackPointExtension>/gi, "")
    .replace(/<extensions>\s*<\/extensions>/gi, "");
}

// ---------------------------------------------------------------------------
// Local GPX file import — with a Strava session, the files are added in a
// "Local GPX files" section of their own and can be combined with the
// Strava activities. In guest mode (no Strava at all) they are the whole
// list. Either way, each import adds to what is already there.
// ---------------------------------------------------------------------------

// Reads the file name and start date out of a GPX file, the same way the
// desktop app locates a track's start time: <metadata><time> if present,
// else the first <trkpt><time>. Returns null if the file isn't valid XML.
// A FIT file as GPX text (converted by the server, which keeps the device
// as creator), or null if it can't be read.
async function fitToGpx(file) {
  try {
    const gz = await gzipBlob(file);
    const name = file.name.replace(/\.fit$/i, "");
    const res = await fetch(`/fit-to-gpx?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: gz ? { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip" }
                  : { "Content-Type": "application/octet-stream" },
      body: gz || file,
    });
    return res.ok ? await res.text() : null;
  } catch (e) {
    return null;
  }
}

function parseLocalGpxFile(filename, text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) return null;

  const nameEl = doc.querySelector("metadata > name") || doc.querySelector("trk > name");
  const name = (nameEl && nameEl.textContent.trim()) || filename.replace(/\.(gpx|fit)$/i, "");

  const timeEl = doc.querySelector("metadata > time") || doc.querySelector("trkpt > time");
  const startDate = timeEl ? timeEl.textContent.trim() : null;
  if (!startDate) return null; // no usable date to sort/name by

  // Many GPX files (Strava's own exports, and files this app previously
  // produced) carry a <type> tag using the same values as SPORT_CHOICES
  // (e.g. "running", "cycling") — read it so the sport dropdown can be
  // preselected, same as it is for Strava-sourced activities.
  const typeEl = doc.querySelector("trk > type");
  const gpxType = typeEl ? typeEl.textContent.trim() : null;

  return { name, startDate, gpxType };
}

let localFileCounter = 0; // gives each imported file its own id in the list

document.getElementById("load-local-btn").addEventListener("click", () => {
  document.getElementById("local-file-input").click();
});

document.getElementById("local-file-input").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = ""; // allow re-selecting the same file(s) later
  await loadLocalFiles(files);
});

// Files dropped anywhere on the list screen (from the Finder, on a
// computer) are loaded like with "Load GPX / FIT".
function homeVisible() {
  return !document.getElementById("view-home").classList.contains("hidden");
}

function dragHasFiles(e) {
  return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
}

document.addEventListener("dragover", (e) => {
  if (!dragHasFiles(e) || !homeVisible()) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  document.body.classList.add("drag-over");
});

document.addEventListener("dragleave", (e) => {
  if (e.relatedTarget === null) document.body.classList.remove("drag-over");
});

document.addEventListener("drop", async (e) => {
  document.body.classList.remove("drag-over");
  if (!dragHasFiles(e) || !homeVisible()) return;
  e.preventDefault();
  const files = Array.from(e.dataTransfer.files || []).filter(f => /\.(gpx|fit)$/i.test(f.name));
  if (files.length === 0) {
    showHomeError("Only GPX and FIT files can be loaded.");
    return;
  }
  await loadLocalFiles(files);
});

// Reads local GPX/FIT files into the list. Big files take a while (FIT
// files are converted by the server): the button says so meanwhile.
async function loadLocalFiles(files) {
  if (files.length === 0) return;
  const btn = document.getElementById("load-local-btn");
  btn.disabled = true;
  try {
    await readLocalFiles(files, (i) => {
      btn.textContent = files.length > 1 ? `Reading your files… (${i}/${files.length})` : "Reading your file…";
    });
  } finally {
    btn.disabled = false;
    btn.textContent = "Load GPX / FIT";
  }
}

async function readLocalFiles(files, progress) {
  clearHomeError();
  // A file already in the list isn't added twice.
  const alreadyThere = new Set(state.activities.filter(a => a._isLocal).map(a => a._localKey));
  const parsed = [];
  for (const [i, file] of files.entries()) {
    progress(i + 1);
    let text;
    if (/\.fit$/i.test(file.name)) {
      // FIT files are converted to GPX by the server, then handled as any
      // local GPX (combine, trim, merge).
      text = await fitToGpx(file);
      if (!text) {
        showHomeError(`"${file.name}" couldn't be read as a FIT activity with GPS positions — skipped.`);
        continue;
      }
    } else {
      text = await file.text();
    }
    const meta = parseLocalGpxFile(file.name, text);
    if (!meta) {
      showHomeError(`"${file.name}" doesn't look like a valid GPX file with a track date — skipped.`);
      continue;
    }
    const localKey = `${file.name}|${meta.startDate}`;
    if (alreadyThere.has(localKey)) continue;
    alreadyThere.add(localKey);
    localFileCounter += 1;
    parsed.push({
      id: `local-${localFileCounter}`,
      _localKey: localKey,
      name: meta.name,
      type: null,
      start_date: meta.startDate,
      start_date_local: meta.startDate,
      distance: null,
      moving_time: null,
      _isLocal: true,
      _section: "local",
      _localContent: text,
      _isFit: /\.fit$/i.test(file.name),
      _fileName: file.name,
      _gpxType: meta.gpxType,
    });
  }
  if (parsed.length === 0) return;

  // Added to the list, with or without Strava: files can be loaded (or
  // dropped) one after the other.
  state.activities.push(...parsed);
  sortActivitiesNewestFirst();
  renderActivityList();
  rememberDevicesOfList();
  closeHomeMap(); // selection just changed — any preview open is now stale
}

// ---------------------------------------------------------------------------
// Trim screen — keep only part of one activity or file
// ---------------------------------------------------------------------------
// Each item of the list can be trimmed on its own, before combining. The
// pauses found in the track split it into segments, each with a box to
// tick to keep it (Before / After on each pause tick or untick them all in
// one go); the two handles, or the ‹ › buttons point by point, then fine-
// tune the start of the first kept segment and the end of the last one.
// What's kept is stored on the item (activity._trim: ranges of point
// indexes) and only applied by the server when combining or sending (see
// _apply_trim in app.py) — nothing is changed before that, and the
// original activity or file never is.

// A pause splits the track when the recording stopped for this long, or
// jumped this far between two points. Same thresholds as find_pauses() in
// core/gpx_core.py.
const SEGMENT_MIN_PAUSE_SECONDS = 120;
const PAUSE_MIN_JUMP_METERS = 200;
const SNAP_PIXELS = 12; // a dragged handle sticks to a segment edge this close

// "Color each segment": one color per segment, used in turn — saturated
// enough to stand out on the OSM map, with no green (lost among parks) and
// no yellow (lost among roads), ordered so that neighbors always contrast.
const SEGMENT_COLORS = ["#e63946", "#1d4ed8", "#f97316", "#9333ea", "#0891b2", "#db2777", "#334155", "#7c2d12"];
let colorSegments = false; // kept while the app stays open
const segmentColor = k => SEGMENT_COLORS[k % SEGMENT_COLORS.length];

const trim = {
  activity: null, // item being trimmed
  track: null,    // its points and times (see loadTrackForTrim)
  cumDist: null,  // distance from the first point to each point, in meters
  segments: [],   // [{start, end}] point indexes, split at the pauses
  pauses: [],     // pause k sits between segments k and k + 1
  checked: [],    // one box per segment
  start: 0,       // index of the first point kept (handle)
  end: 0,         // index of the last point kept (handle)
  layers: null,   // map layers, redrawn as things change
};

function haversineMeters(a, b) {
  const rad = x => (x * Math.PI) / 180;
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// One entry per track point, in file order — the same order and count the
// server uses (list_trkpts / keep_trkpt_ranges), so indexes chosen here
// match there. A point without a readable position or time keeps its
// place (null).
function parseTrackFromGpxText(gpxText) {
  const doc = new DOMParser().parseFromString(gpxText, "application/xml");
  const points = [];
  const times = [];
  doc.querySelectorAll("trkpt").forEach((pt) => {
    const lat = parseFloat(pt.getAttribute("lat"));
    const lon = parseFloat(pt.getAttribute("lon"));
    points.push(Number.isNaN(lat) || Number.isNaN(lon) ? null : [lat, lon]);
    const timeEl = pt.querySelector("time");
    const ms = timeEl ? Date.parse(timeEl.textContent.trim()) : NaN;
    times.push(Number.isNaN(ms) ? null : ms);
  });
  return { points, times };
}

// {points: [[lat, lon] or null, ...], times: [ms or null, ...]} for one
// item, fetched once and kept on it. For a Strava activity the server
// sends each point's time as seconds from the start.
async function loadTrackForTrim(activity) {
  if (activity._track) return activity._track;
  let track;
  if (activity._isLocal) {
    track = parseTrackFromGpxText(activity._localContent);
  } else {
    const res = await fetch(`/activities/${activity.id}/track`);
    if (!res.ok) throw new Error("track not loaded");
    const data = await res.json();
    const points = data.points || [];
    const offsets = data.times || [];
    const startMs = Date.parse(activity.start_date);
    track = {
      points,
      times: points.map((_, i) =>
        offsets[i] != null && !Number.isNaN(startMs) ? startMs + offsets[i] * 1000 : null),
    };
  }
  activity._track = track;
  return track;
}

// Splits the track at its pauses: two consecutive points far apart in time
// or on the ground. Returns {segments, pauses}.
function splitTrackAtPauses(track) {
  const { points, times } = track;
  const segments = [];
  const pauses = [];
  let segStart = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const gap = times[i] != null && times[i + 1] != null ? (times[i + 1] - times[i]) / 1000 : null;
    const jump = points[i] && points[i + 1] ? haversineMeters(points[i], points[i + 1]) : null;
    if ((gap != null && gap >= SEGMENT_MIN_PAUSE_SECONDS) || (jump != null && jump >= PAUSE_MIN_JUMP_METERS)) {
      segments.push({ start: segStart, end: i });
      pauses.push({ index: i, gap, jump });
      segStart = i + 1;
    }
  }
  segments.push({ start: segStart, end: points.length - 1 });
  return { segments, pauses };
}

// The parts actually kept: each ticked segment, cut to the handles. Two
// ticked segments next to each other make one part (the pause between
// them is kept).
function keptRanges() {
  const ranges = [];
  trim.segments.forEach((seg, k) => {
    if (!trim.checked[k]) return;
    const a = Math.max(seg.start, trim.start);
    const b = Math.min(seg.end, trim.end);
    if (a > b) return;
    const prev = ranges[ranges.length - 1];
    if (prev && prev[1] + 1 === a) prev[1] = b;
    else ranges.push([a, b]);
  });
  return ranges;
}

function formatGap(seconds) {
  return seconds < 60 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;
}

function formatPauseLine(p) {
  const parts = [];
  if (p.gap != null) parts.push(`${formatGap(p.gap)} pause`);
  if (p.jump != null && p.jump >= PAUSE_MIN_JUMP_METERS) {
    parts.push(p.jump < 1000 ? `${Math.round(p.jump)} m jump` : `${(p.jump / 1000).toFixed(1)} km jump`);
  }
  return parts.join(" · ") || "Pause";
}

function showTrimError(msg) {
  const el = document.getElementById("trim-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

function setTrimControlsEnabled(enabled) {
  document.querySelectorAll("#view-trim .trim-nudge, #trim-apply-btn, #trim-reset-btn")
    .forEach((el) => { el.disabled = !enabled; });
}

async function openTrimScreen(activity) {
  clearHomeError();
  closeHomeMap();
  trim.activity = activity;
  trim.track = null;
  trim.layers = null;
  document.getElementById("trim-title").textContent = `Trim "${activity.name}"`;
  document.getElementById("trim-error").classList.add("hidden");
  document.getElementById("trim-times").textContent = "Loading the track…";
  document.getElementById("trim-stats").textContent = "";
  document.getElementById("trim-segments").innerHTML = "";
  document.getElementById("trim-segments-heading").classList.add("hidden");
  document.querySelectorAll(".trim-tick").forEach(el => el.remove());
  document.getElementById("trim-color-row").classList.add("hidden");
  document.getElementById("trim-color-toggle").checked = colorSegments;
  setTrimControlsEnabled(false);
  const hasMap = typeof L !== "undefined";
  if (hasMap) clearMapLayers(ensureMap("trim-map", "trim"));
  showView("view-trim");
  window.scrollTo(0, 0);

  let track;
  try {
    track = await loadTrackForTrim(activity);
  } catch (e) {
    document.getElementById("trim-times").textContent = "";
    showTrimError("Couldn't load this track. Try again later.");
    return;
  }
  if (trim.activity !== activity) return; // left the screen meanwhile
  const n = track.points.length;
  if (n < 2) {
    document.getElementById("trim-times").textContent = "";
    showTrimError("This track has too few points to trim.");
    return;
  }

  trim.track = track;
  trim.cumDist = [0];
  let lastPt = null;
  for (let i = 0; i < n; i++) {
    const pt = track.points[i];
    if (i > 0) trim.cumDist.push(trim.cumDist[i - 1] + (pt && lastPt ? haversineMeters(lastPt, pt) : 0));
    if (pt) lastPt = pt;
  }
  const { segments, pauses } = splitTrackAtPauses(track);
  trim.segments = segments;
  trim.pauses = pauses;
  const saved = activity._trim;
  if (saved && saved.checked && saved.checked.length === segments.length) {
    trim.checked = saved.checked.slice();
    trim.start = saved.start;
    trim.end = Math.min(saved.end, n - 1);
  } else {
    trim.checked = segments.map(() => true);
    trim.start = 0;
    trim.end = n - 1;
  }

  for (const id of ["trim-start", "trim-end"]) {
    document.getElementById(id).max = String(n - 1);
  }
  renderTrimTicks();
  setTrimControlsEnabled(true);

  if (hasMap) {
    const map = ensureMap("trim-map", "trim");
    const all = track.points.filter(Boolean);
    const color = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#fc4c02";
    trim.layers = {
      // the part left out: grey and dashed, under the part kept
      removed: L.polyline(all, { color: "#888", weight: 3, opacity: 0.8, dashArray: "4 6" }).addTo(map),
      kept: L.polyline([], { color, weight: 5 }).addTo(map),
      colored: L.layerGroup().addTo(map), // used instead of "kept" with colors on
      startDot: L.circleMarker(all[0], { radius: 7, color: "#fff", weight: 2, fillColor: color, fillOpacity: 1 }).addTo(map),
      endDot: L.circleMarker(all[all.length - 1], { radius: 7, color, weight: 2, fillColor: "#fff", fillOpacity: 1 }).addTo(map),
      labels: [],
    };
    if (segments.length > 1) {
      segments.forEach((seg, k) => {
        const first = track.points.slice(seg.start, seg.end + 1).find(Boolean);
        if (!first) return;
        trim.layers.labels.push(L.marker(first, {
          icon: L.divIcon({ className: "trim-seg-label", html: String(k + 1), iconSize: [20, 20] }),
          interactive: false,
        }).addTo(map));
      });
    }
    requestAnimationFrame(() => {
      map.invalidateSize();
      map.fitBounds(trim.layers.removed.getBounds().pad(0.1));
    });
  }

  renderTrimSegments();
  updateTrimView();
}

// Small marks on the slider where the pauses are — where a dragged handle
// sticks.
function renderTrimTicks() {
  const slider = document.querySelector(".trim-slider");
  slider.querySelectorAll(".trim-tick").forEach(el => el.remove());
  const n = trim.track.points.length;
  for (const p of trim.pauses) {
    const tick = document.createElement("div");
    tick.className = "trim-tick";
    tick.style.left = `calc(13px + (100% - 26px) * ${(p.index + 0.5) / (n - 1)})`;
    slider.appendChild(tick);
  }
}

function renderTrimSegments() {
  const list = document.getElementById("trim-segments");
  const heading = document.getElementById("trim-segments-heading");
  const { track, segments, pauses } = trim;
  list.innerHTML = "";
  heading.classList.remove("hidden");
  if (segments.length === 1) {
    heading.textContent = `No pause of ${formatGap(SEGMENT_MIN_PAUSE_SECONDS)} or more in this track`;
    return;
  }
  heading.textContent = `Segments (split at pauses of ${formatGap(SEGMENT_MIN_PAUSE_SECONDS)} or more)`;
  document.getElementById("trim-color-row").classList.remove("hidden");
  segments.forEach((seg, k) => {
    const li = document.createElement("li");
    li.className = "trim-seg";
    const dist = formatDistance(trim.cumDist[seg.end] - trim.cumDist[seg.start]);
    li.innerHTML = `
      <label>
        <input type="checkbox" data-seg="${k}" ${trim.checked[k] ? "checked" : ""}>
        <span class="trim-seg-num">${k + 1}</span>
        <span>${formatClock(track.times[seg.start], false)} → ${formatClock(track.times[seg.end], false)} · ${dist}</span>
      </label>
    `;
    list.appendChild(li);
    if (k < pauses.length) {
      const pli = document.createElement("li");
      pli.className = "trim-pause";
      pli.innerHTML = `
        <span class="trim-pause-info">${escapeHtml(formatPauseLine(pauses[k]))}</span>
        <button type="button" class="btn btn-small" data-keep="before" data-pause="${k}">Before</button>
        <button type="button" class="btn btn-small" data-keep="after" data-pause="${k}">After</button>
      `;
      list.appendChild(pli);
    }
  });
}

// After ticking or unticking segments, the handles go back to the edges of
// the first and last ticked segments.
function fitHandlesToCheckedSegments() {
  const ks = trim.checked.map((c, k) => (c ? k : -1)).filter(k => k >= 0);
  if (ks.length === 0) return;
  trim.start = trim.segments[ks[0]].start;
  trim.end = trim.segments[ks[ks.length - 1]].end;
  if (trim.end - trim.start < 1) {
    // a single one-point segment: widen to a valid range for the handles
    if (trim.end < trim.track.points.length - 1) trim.end += 1;
    else trim.start -= 1;
  }
}

function updateTrimView() {
  const { track, start, end } = trim;
  if (!track) return;
  const n = track.points.length;
  const startInput = document.getElementById("trim-start");
  const endInput = document.getElementById("trim-end");
  startInput.value = String(start);
  endInput.value = String(end);
  // When the two handles meet, the one that can still move goes on top.
  startInput.style.zIndex = start > (n - 1) / 2 ? "3" : "2";
  endInput.style.zIndex = start > (n - 1) / 2 ? "2" : "3";

  const fill = document.getElementById("trim-slider-fill");
  const a = start / (n - 1);
  const b = end / (n - 1);
  fill.style.left = `calc(13px + (100% - 26px) * ${a})`;
  fill.style.width = `calc((100% - 26px) * ${b - a})`;

  document.querySelectorAll("#trim-segments input[data-seg]").forEach((cb) => {
    cb.checked = trim.checked[Number(cb.dataset.seg)];
  });

  const ranges = keptRanges();
  const kept = ranges.reduce((s, [i, j]) => s + j - i + 1, 0);
  const applyBtn = document.getElementById("trim-apply-btn");
  applyBtn.disabled = kept < 2;
  if (kept < 2) {
    document.getElementById("trim-times").textContent = "Nothing kept";
    document.getElementById("trim-stats").textContent = "Tick at least one segment.";
  } else {
    const first = ranges[0][0];
    const last = ranges[ranges.length - 1][1];
    document.getElementById("trim-times").textContent =
      `${formatClock(track.times[first])} → ${formatClock(track.times[last])}`;
    let dist = 0;
    let ms = 0;
    let timed = true;
    for (const [i, j] of ranges) {
      dist += trim.cumDist[j] - trim.cumDist[i];
      if (track.times[i] != null && track.times[j] != null) ms += track.times[j] - track.times[i];
      else timed = false;
    }
    const whole = ranges.length === 1 && first === 0 && last === n - 1;
    const stats = [formatDistance(dist)];
    if (timed) stats.push(formatDuration(ms / 1000));
    if (ranges.length > 1) stats.push(`${ranges.length} parts`);
    document.getElementById("trim-stats").textContent =
      stats.join(" · ") + (whole ? " · whole track" : " kept");
  }

  if (trim.layers) {
    const parts = ranges.map(([i, j]) => track.points.slice(i, j + 1).filter(Boolean)).filter(p => p.length > 0);
    trim.layers.kept.setLatLngs(colorSegments ? [] : parts);
    trim.layers.colored.clearLayers();
    if (colorSegments) {
      // each kept segment (cut to the handles) in its own color
      trim.segments.forEach((seg, k) => {
        if (!trim.checked[k]) return;
        const a = Math.max(seg.start, start);
        const b = Math.min(seg.end, end);
        const pts = a <= b ? track.points.slice(a, b + 1).filter(Boolean) : [];
        if (pts.length > 0) L.polyline(pts, { color: segmentColor(k), weight: 5 }).addTo(trim.layers.colored);
      });
    }
    if (parts.length > 0) {
      trim.layers.startDot.setLatLng(parts[0][0]);
      const lastPart = parts[parts.length - 1];
      trim.layers.endDot.setLatLng(lastPart[lastPart.length - 1]);
    }
    trim.layers.labels.forEach((m, k) => {
      const el = m.getElement();
      if (!el) return;
      el.classList.toggle("trim-seg-label-off", !trim.checked[k]);
      el.style.background = trim.checked[k] && colorSegments ? segmentColor(k) : "";
    });
  }
  document.querySelectorAll("#trim-segments .trim-seg-num").forEach((el, k) => {
    el.style.background = colorSegments ? segmentColor(k) : "";
  });
}

// A dragged handle sticks to the nearest segment edge when it comes within
// a few pixels of it: a start handle to where a segment starts, an end
// handle to where one ends.
function snapToSegmentEdge(value, edges) {
  const n = trim.track.points.length;
  const width = document.querySelector(".trim-slider").clientWidth - 26;
  const pxPerPoint = width / (n - 1);
  let best = value;
  let bestPx = SNAP_PIXELS + 1;
  for (const edge of edges) {
    const px = Math.abs(edge - value) * pxPerPoint;
    if (px < bestPx) { best = edge; bestPx = px; }
  }
  return bestPx <= SNAP_PIXELS ? best : value;
}

document.getElementById("trim-start").addEventListener("input", (e) => {
  if (!trim.track) return;
  const v = snapToSegmentEdge(Number(e.target.value), trim.segments.map(s => s.start));
  trim.start = Math.min(v, trim.end - 1);
  updateTrimView();
});

document.getElementById("trim-end").addEventListener("input", (e) => {
  if (!trim.track) return;
  const v = snapToSegmentEdge(Number(e.target.value), trim.segments.map(s => s.end));
  trim.end = Math.max(v, trim.start + 1);
  updateTrimView();
});

// ‹ › buttons: one point per tap — no sticking, so a handle can always move
// off a segment edge. Held down, they repeat, faster and faster.
function nudgeHandle(which, delta) {
  if (!trim.track) return;
  const last = trim.track.points.length - 1;
  if (which === "start") {
    trim.start = Math.max(0, Math.min(trim.start + delta, trim.end - 1));
  } else {
    trim.end = Math.min(last, Math.max(trim.end + delta, trim.start + 1));
  }
  updateTrimView();
}

document.querySelectorAll(".trim-nudge").forEach((btn) => {
  const which = btn.dataset.handle;
  const dir = Number(btn.dataset.dir);
  let timer = null;
  let repeats = 0;
  const stop = () => { clearTimeout(timer); timer = null; };
  const tick = () => {
    repeats += 1;
    nudgeHandle(which, dir * (repeats < 15 ? 1 : repeats < 40 ? 5 : 20));
    timer = setTimeout(tick, 70);
  };
  btn.addEventListener("pointerdown", (e) => {
    if (btn.disabled) return;
    e.preventDefault();
    stop();
    repeats = 0;
    nudgeHandle(which, dir);
    timer = setTimeout(tick, 400);
  });
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) btn.addEventListener(ev, stop);
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
  // Keyboard (Enter / Space): one step per press.
  btn.addEventListener("click", (e) => { if (e.detail === 0) nudgeHandle(which, dir); });
});

document.getElementById("trim-segments").addEventListener("change", (e) => {
  const cb = e.target.closest("input[data-seg]");
  if (!cb || !trim.track) return;
  trim.checked[Number(cb.dataset.seg)] = cb.checked;
  fitHandlesToCheckedSegments();
  updateTrimView();
});

document.getElementById("trim-segments").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-keep]");
  if (!btn || !trim.track) return;
  const k = Number(btn.dataset.pause);
  const before = btn.dataset.keep === "before";
  trim.checked = trim.segments.map((_, i) => (before ? i <= k : i > k));
  fitHandlesToCheckedSegments();
  updateTrimView();
});

document.getElementById("trim-color-toggle").addEventListener("change", (e) => {
  colorSegments = e.target.checked;
  updateTrimView();
});

document.getElementById("trim-reset-btn").addEventListener("click", () => {
  if (!trim.track) return;
  trim.checked = trim.segments.map(() => true);
  trim.start = 0;
  trim.end = trim.track.points.length - 1;
  updateTrimView();
});

function leaveTrimScreen() {
  trim.activity = null;
  trim.track = null;
  trim.layers = null;
  showView("view-home");
}

document.getElementById("trim-cancel-btn").addEventListener("click", leaveTrimScreen);

document.getElementById("trim-apply-btn").addEventListener("click", () => {
  const { activity, track } = trim;
  if (!activity || !track) return;
  const ranges = keptRanges();
  const n = track.points.length;
  const whole = ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] === n - 1;
  activity._trim = whole ? null : {
    ranges,
    // to reopen the screen as it was left
    checked: trim.checked.slice(),
    start: trim.start,
    end: trim.end,
    // for the line shown in the list
    startTime: track.times[ranges[0][0]],
    endTime: track.times[ranges[ranges.length - 1][1]],
  };
  leaveTrimScreen();
  renderActivityList();
  // Trimming an item means it's going to be used: tick it.
  const box = document.querySelector(`#view-home .activity-list input[data-id="${CSS.escape(String(activity.id))}"]`);
  if (box) box.checked = true;
  updateCombineButtonState();
});

document.getElementById("view-home").addEventListener("click", (e) => {
  const btn = e.target.closest(".activity-list .trim-btn");
  if (!btn) return;
  const activity = state.activities.find(a => String(a.id) === btn.dataset.trimId);
  if (activity) openTrimScreen(activity);
});

// ---------------------------------------------------------------------------
// "Disconnect from Strava" — unlike "Log out", frees the user's place among
// the athletes Strava lets this app connect (see /disconnect in app.py)
// ---------------------------------------------------------------------------

document.getElementById("disconnect-btn").addEventListener("click", async () => {
  const ok = confirm(
    "This removes GPX Combiner's access to your Strava account and erases it " +
    "from the app. You can reconnect anytime.\n\nDisconnect from Strava?");
  if (!ok) return;
  const btn = document.getElementById("disconnect-btn");
  btn.disabled = true;
  try {
    const res = await fetch("/disconnect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.revoked === false) {
      alert("You're disconnected from the app, but Strava couldn't be reached. " +
            "To remove the access on Strava's side, go to Settings → My Apps " +
            "on the Strava website.");
    } else if (!res.ok) {
      alert("Couldn't disconnect. Please try again later.");
      btn.disabled = false;
      return;
    }
  } catch (e) {
    alert("Couldn't disconnect. Please try again later.");
    btn.disabled = false;
    return;
  }
  location.href = "/app/"; // back to the login screen
});

// ---------------------------------------------------------------------------
// One day's activities — 📅 next to Pro mode
// ---------------------------------------------------------------------------
// Picks a day in the phone's own calendar and adds that day's Strava
// activities in a section of their own — to reach an activity older than
// the recent ones, and combine it with anything else in the list.

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function showDayNotice(msg) {
  const el = document.getElementById("day-notice");
  el.textContent = msg;
  el.classList.toggle("hidden", !msg);
}

// The last day picked: the calendar opens on it again (so on that month),
// instead of today — fewer taps to reach the next day of an old trip.
let lastPickedDay = "";

// The day the calendar opens on: the last day picked. If its section has
// been removed with ✕ meanwhile, another day of the same month instead —
// a field doesn't fire "change" when the same value is picked again, so
// that day could otherwise not be loaded back.
function pickerStartDay() {
  if (!lastPickedDay) return "";
  if (document.querySelector(`#extra-sections [data-section="day:${lastPickedDay}"]`)) return lastPickedDay;
  return lastPickedDay.slice(0, 8) + (lastPickedDay.endsWith("-01") ? "02" : "01");
}

document.getElementById("day-btn").addEventListener("click", () => {
  const input = document.getElementById("day-input");
  input.max = todayIso(); // no future days
  input.value = pickerStartDay();
  showDayNotice("");
  try {
    input.showPicker();
  } catch (e) {
    // older browsers: focusing the field opens their own picker
    input.focus();
    input.click();
  }
});

document.getElementById("day-input").addEventListener("change", (e) => {
  // "YYYY-MM-DD", empty if cleared. Picking the last day again changes
  // nothing and fires nothing: its section is already shown.
  const day = e.target.value;
  if (day) {
    lastPickedDay = day;
    loadDay(day);
  }
});

async function loadDay(day) {
  const key = `day:${day}`;
  const existing = document.querySelector(`#extra-sections [data-section="${key}"]`);
  if (existing) {
    existing.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  // Strava filters on the moment an activity started, but "that day"
  // means the day where it happened, in its own time zone — the same day
  // Strava shows. So ask for a wider window (time zones run from -12 h to
  // +14 h) and keep the activities whose local date is the day picked.
  const [y, m, d] = day.split("-").map(Number);
  const midnight = Date.UTC(y, m - 1, d) / 1000;
  const after = midnight - 14 * 3600;
  const before = midnight + 24 * 3600 + 12 * 3600;

  const btn = document.getElementById("day-btn");
  btn.disabled = true;
  showDayNotice(`Loading the activities of ${formatDay(day)}…`);
  try {
    const res = await fetch(`/activities?after=${after}&before=${before}&per_page=50`);
    if (!res.ok) throw new Error("not loaded");
    const all = await res.json();
    const ofThatDay = all.filter(a => (a.start_date_local || "").slice(0, 10) === day);
    const shown = new Set(state.activities.map(a => String(a.id)));
    const added = ofThatDay.filter(a => !shown.has(String(a.id)));
    if (ofThatDay.length === 0) {
      showDayNotice(`No Strava activity on ${formatDay(day)}.`);
      return;
    }
    if (added.length === 0) {
      showDayNotice(`The activities of ${formatDay(day)} are already in the list.`);
      return;
    }
    added.forEach((a) => { a._section = key; });
    state.activities.push(...added);
    sortActivitiesNewestFirst();
    renderActivityList();
    loadDevices();
    closeHomeMap();
    showDayNotice("");
    document.querySelector(`#extra-sections [data-section="${key}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    showDayNotice("Couldn't load the activities of that day. Try again later.");
  } finally {
    btn.disabled = false;
  }
}

// ✕ on a section: takes its items out of the list (with their trims).
document.getElementById("extra-sections").addEventListener("click", (e) => {
  const btn = e.target.closest(".section-remove");
  if (!btn) return;
  const key = btn.dataset.section;
  state.activities = state.activities.filter(a => a._section !== key);
  renderActivityList();
  closeHomeMap();
});

// ---------------------------------------------------------------------------
// Combine
// ---------------------------------------------------------------------------

document.getElementById("load-more-btn").addEventListener("click", async () => {
  state.page += 1;
  await loadActivities();
});

document.getElementById("view-home").addEventListener("change", (e) => {
  if (e.target.closest(".activity-list")) updateCombineButtonState();
});

// Sends the selected items (Strava activities and local files, each with
// its trim) gzipped to /combine or /merge/prepare.
async function postSelection(url, selected, extra = {}, useFileNames = false) {
  const trimOf = a => (a._trim ? { ranges: a._trim.ranges } : null);
  const body = {
    activities: selected.filter(a => !a._isLocal).map((a) => {
      const { _track, _trim, ...activity } = a;
      return { ...activity, trim: trimOf(a) };
    }),
    local_files: selected.filter(a => a._isLocal)
      .map(a => ({ name: (useFileNames && a._fileName) || a.name, content: a._localContent, trim: trimOf(a) })),
    ...extra,
  };
  const json = JSON.stringify(body);
  const gz = await gzipBlob(json);
  return fetch(url, {
    method: "POST",
    headers: gz
      ? { "Content-Type": "application/json", "Content-Encoding": "gzip" }
      : { "Content-Type": "application/json" },
    body: gz || json,
  });
}

document.getElementById("combine-btn").addEventListener("click", async () => {
  clearHomeError();
  const selected = getSelectedActivities();
  if (selected.length < 1) return;

  const combineBtn = document.getElementById("combine-btn");
  combineBtn.disabled = true;
  combineBtn.textContent = selected.length === 1 ? "Preparing…" : "Combining…";

  try {
    // Strava activities and local files can be mixed: each kind goes in
    // its own list, the server puts everything in chronological order.
    // A trimmed item carries the part to keep (see the trim screen); the
    // track data cached for that screen stays on the phone.
    const res = await postSelection("/combine", selected, {});

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showHomeError(err.error || (selected.length === 1 ? "Preparing the file failed." : "Combining failed."));
      return;
    }

    state.combinedBlobText = await res.text();
    state.overlapSeconds = parseInt(res.headers.get("X-Overlap-Seconds") || "0", 10) || 0;
    try { state.leftOut = JSON.parse(res.headers.get("X-Left-Out") || "[]"); } catch (e) { state.leftOut = []; }
    let devices = [];
    try { devices = JSON.parse(res.headers.get("X-Source-Devices") || "[]"); } catch (e) { /* none */ }
    fillDeviceList(devices);
    openReviewScreen(selected);
  } catch (e) {
    showHomeError(selected.length === 1 ? "Preparing the file failed (connection problem?)."
                                        : "Combining failed (connection problem?).");
  } finally {
    updateCombineButtonState();
  }
});

// ---------------------------------------------------------------------------
// Review before upload
// ---------------------------------------------------------------------------

// Combined recordings that cover the same moment (more than a minute):
// probably two recordings of the same ride, a case for merging instead.
// Sources that couldn't be used (an activity with no GPS data, a file with
// no track): listed, so the result isn't taken for complete.
function renderLeftOutWarning() {
  const el = document.getElementById("review-left-out");
  const items = state.leftOut || [];
  el.classList.toggle("hidden", items.length === 0);
  el.textContent = items.length
    ? "⚠️ Left out: " + items.map(i => `"${i.name}" (${i.reason})`).join(", ") + "."
    : "";
}

function renderOverlapWarning() {
  const el = document.getElementById("review-overlap");
  const s = state.overlapSeconds || 0;
  el.classList.toggle("hidden", s <= 60);
  if (s > 60) {
    el.textContent = `⚠️ Some of these recordings overlap in time (${fmtShiftLength(Math.round(s / 60) * 60)}). ` +
      `Two recordings of the same ride? Use "Merge 2 recordings of the same ride" instead.`;
  }
}

function openReviewScreen(selectedActivities) {
  closeHomeMap();
  renderDataKeep();
  renderLeftOutWarning();
  renderOverlapWarning();
  closeReviewMap(); // fresh combine result — any previous preview is stale

  // Default name: names concatenated in chronological order, joined by
  // " + " — same convention as the desktop app.
  const startTime = a => Date.parse(a.start_date) || 0;
  const sorted = [...selectedActivities].sort((a, b) => startTime(a) - startTime(b));
  document.getElementById("activity-name").value = sorted.map(a => a.name).join(" + ");

  // Manual-deletion links to each source activity — only for the sources
  // that are actual Strava activities. Nothing to delete for a local GPX
  // file, so the whole block is hidden when there are only those.
  const hint = document.getElementById("delete-originals-hint");
  const linksList = document.getElementById("source-activity-links");
  linksList.innerHTML = "";
  const stravaSources = sorted.filter(a => !a._isLocal);
  if (stravaSources.length === 0) {
    hint.classList.add("hidden");
    linksList.classList.add("hidden");
  } else {
    hint.classList.remove("hidden");
    linksList.classList.remove("hidden");
    for (const activity of stravaSources) {
      const li = document.createElement("li");

      const check = document.createElement("span");
      check.className = "visited-check";
      check.textContent = "✴️";

      const a = document.createElement("a");
      a.href = activity.strava_url;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = `View "${activity.name}" on Strava`;
      a.addEventListener("click", () => { check.textContent = "✅"; });

      li.appendChild(check);
      li.appendChild(a);
      linksList.appendChild(li);
    }
  }

  // Preselected sport: the earliest activity's, since that's the one that
  // determines the combined file's <type> (see combine_gpx_files
  // server-side — the first file's <type> tag survives, the others' is
  // lost).
  const select = document.getElementById("activity-type");
  select.innerHTML = "";
  for (const choice of SPORT_CHOICES) {
    const opt = document.createElement("option");
    opt.value = choice.value;
    opt.textContent = choice.label;
    select.appendChild(opt);
  }
  const earliest = sorted[0];
  if (earliest._isLocal) {
    // Local files carry their own <type> tag (from Strava's own exports or
    // a previous run of this app), already using the same values as
    // SPORT_CHOICES — use it directly if recognized, else leave the first
    // option selected for the user to pick manually.
    const validValues = new Set(SPORT_CHOICES.map(c => c.value));
    if (earliest._gpxType && validValues.has(earliest._gpxType)) {
      select.value = earliest._gpxType;
    }
  } else {
    const defaultSport = STRAVA_TYPE_TO_SPORT_CHOICE[earliest.type];
    if (defaultSport) select.value = defaultSport;
  }

  document.getElementById("review-error").classList.add("hidden");
  document.getElementById("review-status").classList.add("hidden");
  document.getElementById("retry-upload-btn").classList.add("hidden");

  // Reset any leftover success state from a previous combine on this screen.
  state.lastUploadSucceeded = false;
  const uploadBtn = document.getElementById("upload-btn");
  uploadBtn.disabled = false;
  uploadBtn.textContent = "Upload to Strava";
  uploadBtn.classList.remove("btn-success");
  uploadBtn.classList.add("btn-primary");
  // No Strava session in guest mode — nothing to upload to, download only.
  uploadBtn.classList.toggle("hidden", state.guestMode);
  document.getElementById("view-combined-link").classList.add("hidden");

  showView("view-review");
}

document.getElementById("back-to-home-btn").addEventListener("click", () => {
  if (state.lastUploadSucceeded) {
    // After a successful upload: nothing stays ticked (that selection has
    // been sent), but the days loaded with 📅, the local files and any
    // trims stay — e.g. to send another part of the same track. Only
    // "Recent activities" is reloaded, so the new activity shows up there.
    document.querySelectorAll("#view-home .activity-list input[type=checkbox]")
      .forEach(cb => { cb.checked = false; });
    state.activities = state.activities.filter(a => a._section !== "recent");
    state.page = 1;
    state.combinedBlobText = null;
    state.lastUploadSucceeded = false;
    closeHomeMap();
    showDayNotice("");
    document.getElementById("load-more-btn").classList.remove("hidden");
    showView("view-home");
    loadActivities();
  } else {
    showView("view-home");
  }
});

// Replaces the content of the <type>...</type> tag in the combined GPX with
// the sport chosen on this page — a simple text replacement, no server
// round-trip needed since the file is plain text.
function applySelectedSportToGpx(gpxText, sportValue) {
  if (/<type>.*?<\/type>/is.test(gpxText)) {
    return gpxText.replace(/<type>.*?<\/type>/is, `<type>${sportValue}</type>`);
  }
  return gpxText.replace("</name>", `</name>\n    <type>${sportValue}</type>`);
}

// Escapes the 3 characters that are reserved in XML text content (quotes
// don't need escaping outside of attribute values).
function escapeXmlText(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Replaces every <name>...</name> tag in the GPX (metadata and/or track)
// with the activity name chosen on this page, so the file itself — not
// just the separate "name" field sent to Strava's upload API — reflects
// what the user typed, including for the locally-downloaded copy.
function applyNameToGpx(gpxText, name) {
  const escaped = escapeXmlText(name);
  return gpxText.replace(/<name>.*?<\/name>/gis, `<name>${escaped}</name>`);
}

// Strips anything that isn't a letter, digit, space, hyphen, underscore,
// parenthesis or "+" — drops emoji, quotes, #, commas, apostrophes,
// colons, etc., which otherwise make some OSes/browsers refuse to save
// the file. "+" is kept: it's the separator this app itself inserts
// between combined activity names. Runs of whitespace (which stripping
// out emoji etc. can leave behind) collapse to a single space.
function sanitizeFilename(name) {
  const cleaned = name
    .replace(/[^\p{L}\p{N}\s\-_()+]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "combined-activity";
}

// "Recorded with" on the review screen: the devices that recorded the
// sources (oldest source first, sent by /combine; the first one is the
// default, as the file already names it), then the user's own devices —
// every device seen in their list (Strava activities, local files) and every
// name they typed, kept in this browser — then "Unknown" (empty creator:
// hides the device) and "Other…" (free text, with suggestions from
// known_devices.json). Strava only shows a device whose name it knows.
const DEVICE_UNKNOWN = "__unknown__";
const DEVICE_OTHER = "__other__";
const SAVED_DEVICES_KEY = "gpxcombiner.devices";

function savedDevices() {
  try {
    const list = JSON.parse(localStorage.getItem(SAVED_DEVICES_KEY) || "[]");
    // isSoftware also clears names remembered before they were recognised
    return Array.isArray(list) ? list.filter(d => typeof d === "string" && d && !isSoftware(d)) : [];
  } catch (e) {
    return [];
  }
}

// Software, not devices: "StravaGPX" is what Strava writes in its own GPX
// exports, whatever the device; "Sauce for Strava™" (browser extension)
// in the files it rebuilds from an activity; "GPX Combiner" in what it
// uploaded before build 41; a web address, e.g. "https://www.komoot.de" in
// Komoot's GPX files. Strava gives such a name as the activity's device.
// Offered when a source says so, but not remembered as one of the user's
// devices.
const SOFTWARE_CREATORS = ["StravaGPX", "Sauce for Strava™", "GPX Combiner"];

function isSoftware(name) {
  return SOFTWARE_CREATORS.includes(name) || /^https?:\/\//i.test(name);
}

function rememberDevice(name) {
  if (!name || isSoftware(name)) return;
  try {
    const list = [name, ...savedDevices().filter(d => d !== name)].slice(0, 20);
    localStorage.setItem(SAVED_DEVICES_KEY, JSON.stringify(list));
  } catch (e) { /* storage unavailable: nothing remembered */ }
}

function fillDeviceList(devices) {
  const select = document.getElementById("activity-device");
  select.innerHTML = "";
  const add = (value, label) => {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    select.appendChild(opt);
  };
  devices.forEach(d => add(d, d));
  savedDevices().filter(d => !devices.includes(d)).forEach(d => add(d, d));
  add(DEVICE_UNKNOWN, "Unknown (not shown)");
  add(DEVICE_OTHER, "Other…");
  select.value = devices.length ? devices[0] : DEVICE_UNKNOWN;
  const other = document.getElementById("activity-device-other");
  other.value = "";
  other.classList.add("hidden");
}

// Suggestions while typing in "Other…": names Strava is known to show for
// a GPX first (static/known_devices.json), then names typed before, then
// the other known names. Loaded once; without it, typed names only.
let knownDevices = null;

async function fillDeviceSuggestions() {
  if (knownDevices === null) {
    try {
      const res = await fetch("/static/known_devices.json");
      knownDevices = res.ok ? ((await res.json()).devices || []) : [];
    } catch (e) {
      knownDevices = [];
    }
  }
  const names = [];
  const push = (n) => { if (n && !names.includes(n)) names.push(n); };
  knownDevices.filter(d => d.shown_from_gpx).forEach(d => push(d.name));
  savedDevices().forEach(push);
  knownDevices.forEach(d => push(d.name));
  const list = document.getElementById("device-suggestions");
  list.innerHTML = "";
  for (const n of names) {
    const opt = document.createElement("option");
    opt.value = n;
    list.appendChild(opt);
  }
}

// Remembers the devices of everything in the list (only the ones known).
function rememberDevicesOfList() {
  for (const a of state.activities) {
    rememberDevice(a._isLocal ? localCreator(a._localContent) : a.device_name);
  }
}

document.getElementById("activity-device").addEventListener("change", (e) => {
  const other = document.getElementById("activity-device-other");
  other.classList.toggle("hidden", e.target.value !== DEVICE_OTHER);
  if (e.target.value === DEVICE_OTHER) {
    fillDeviceSuggestions();
    other.focus();
  }
});

// The creator chosen above ("" for Unknown, or for "Other…" left empty).
// A typed name is remembered for next time.
function chosenCreator() {
  const value = document.getElementById("activity-device").value;
  if (value === DEVICE_UNKNOWN) return "";
  if (value === DEVICE_OTHER) {
    const typed = document.getElementById("activity-device-other").value.trim();
    if (typed) rememberDevice(typed);
    return typed;
  }
  return value;
}

// Sets the <gpx creator="..."> attribute (the recording device) as the
// FIRST attribute right after the tag name — matching the layout real
// Strava exports use (<gpx creator="StravaGPX" version="1.1" ...>) —
// regardless of where an existing creator attribute sat. An empty creator
// is allowed: it hides the device.
function applyCreatorToGpx(gpxText, creator) {
  const value = escapeXmlText(creator).replace(/"/g, "&quot;");
  const stripped = gpxText.replace(/\s+creator="[^"]*"/i, "");
  return stripped.replace(/<gpx\b/i, `<gpx creator="${value}"`);
}

const GPX_PROJECT_URL = "https://github.com/florentchevallier/GPX-Combiner";

// Adds our project link and a description inside <metadata>, right before
// <time> if the file already has one (matching real Strava exports'
// layout) — or creates a <metadata> block (with no <time>, since none
// exists yet) right before <trk> if the file has no metadata at all.
function applyMetadataSignatureToGpx(gpxText, description) {
  const signature =
    `<link href="${GPX_PROJECT_URL}">\n` +
    `      <text>GPX Combiner</text>\n` +
    `    </link>\n` +
    `    <desc>${escapeXmlText(description)}</desc>`;

  // Inserting right after the opening <metadata> tag naturally lands
  // before <time> when the file has one (real Strava/device exports
  // almost always do), and is still valid GPX when it doesn't.
  const metadataOpen = gpxText.match(/<metadata\b[^>]*>/i);
  if (metadataOpen) {
    const openTagEnd = metadataOpen.index + metadataOpen[0].length;
    return gpxText.slice(0, openTagEnd) + `\n    ${signature}` + gpxText.slice(openTagEnd);
  }

  const trkMatch = gpxText.match(/<trk\b[^>]*>/i);
  if (!trkMatch) return gpxText; // no <trk> to anchor on — leave untouched
  const block = `<metadata>\n    ${signature}\n  </metadata>\n  `;
  return gpxText.slice(0, trkMatch.index) + block + gpxText.slice(trkMatch.index);
}

// Builds the final GPX text (sport + name + creator + our project
// signature applied) and the plain activity name, shared by both the
// download button and the Strava upload so the file content is always
// consistent between the two.
function buildFinalGpx() {
  const name = document.getElementById("activity-name").value.trim() || "Combined activity";
  const sport = document.getElementById("activity-type").value;
  let gpxText = applyDataToKeep(state.combinedBlobText);
  gpxText = applySelectedSportToGpx(gpxText, sport);
  gpxText = applyNameToGpx(gpxText, name);
  gpxText = applyCreatorToGpx(gpxText, chosenCreator());
  gpxText = applyMetadataSignatureToGpx(gpxText, "Created with GPX Combiner");
  return { gpxText, name };
}

// Saves the combined GPX straight to the phone/computer's downloads,
// with the currently chosen name and sport applied — available both
// before and after uploading to Strava (the name/sport fields and
// state.combinedBlobText are never cleared until "Combine more
// activities" is pressed, so this works from either screen).
function downloadCombinedGpx() {
  const { gpxText, name } = buildFinalGpx();

  const blob = new Blob([gpxText], { type: "application/gpx+xml" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${sanitizeFilename(name)}.gpx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

document.getElementById("download-btn").addEventListener("click", downloadCombinedGpx);

async function doUpload() {
  const { gpxText, name } = buildFinalGpx();

  const uploadBtn = document.getElementById("upload-btn");
  const retryBtn = document.getElementById("retry-upload-btn");
  const errorEl = document.getElementById("review-error");
  const statusEl = document.getElementById("review-status");

  uploadBtn.disabled = true;
  retryBtn.classList.add("hidden");
  errorEl.classList.add("hidden");
  statusEl.classList.remove("hidden");
  statusEl.textContent = "Uploading… (Strava can take a few seconds to process the file)";

  let succeeded = false;

  const formData = new FormData();
  const gz = await gzipBlob(gpxText);
  if (gz) formData.append("file", gz, "combined.gpx.gz");
  else formData.append("file", new Blob([gpxText], { type: "application/gpx+xml" }), "combined.gpx");
  formData.append("name", name);

  try {
    const res = await fetch("/upload", { method: "POST", body: formData });
    const payload = await res.json().catch(() => ({}));

    if (res.ok && payload.activity_id) {
      succeeded = true;
      onUploadSuccess(payload.activity_id);
      return;
    }

    statusEl.classList.add("hidden");
    const message = payload.error || "Upload failed.";
    if (message.toLowerCase().includes("duplicate")) {
      // Strava's raw error contains a technical HTML link to the existing
      // activity (and sometimes a badly-encoded name) — not useful to show
      // as-is, replaced entirely with a clear message.
      errorEl.textContent =
        "The upload failed because of a duplicate. If you just deleted " +
        "the original activity on Strava, wait a moment (Strava can take " +
        "a little while to notice) then try again. The combined file " +
        "hasn't been lost — nothing to redo.";
      const rawEl = document.createElement("div");
      rawEl.className = "hint";
      rawEl.style.marginTop = "8px";
      rawEl.style.fontSize = "0.75rem";
      // Strava's raw message starts with the filename we uploaded (our own
      // temp file's random name, e.g. "tmpth0efhik.gpx duplicate of ...") —
      // meaningless to the user, so it's stripped before display.
      const cleanedMessage = message
        .replace(/<[^>]*>/g, "")
        .replace(/^\S+\.gpx\s+/i, "");
      rawEl.textContent = "Strava message: " + cleanedMessage;
      errorEl.appendChild(rawEl);
      retryBtn.classList.remove("hidden");
    } else {
      errorEl.textContent = message;
    }
    errorEl.classList.remove("hidden");
  } catch (e) {
    statusEl.classList.add("hidden");
    errorEl.textContent = "Connection lost during upload. Please try again.";
    errorEl.classList.remove("hidden");
    retryBtn.classList.remove("hidden");
  } finally {
    if (!succeeded) uploadBtn.disabled = false;
  }
}

document.getElementById("upload-btn").addEventListener("click", doUpload);
document.getElementById("retry-upload-btn").addEventListener("click", doUpload);

// ---------------------------------------------------------------------------
// Success — shown in place on the review screen rather than a separate
// screen, so the source-activity links (needed to go delete the originals)
// stay visible and reachable right alongside it.
// ---------------------------------------------------------------------------

function onUploadSuccess(activityId) {
  document.getElementById("review-status").classList.add("hidden");

  const uploadBtn = document.getElementById("upload-btn");
  uploadBtn.textContent = "Success! Sent to Strava ✓";
  uploadBtn.classList.remove("btn-primary");
  uploadBtn.classList.add("btn-success");

  const link = document.getElementById("view-combined-link");
  link.href = `https://www.strava.com/activities/${activityId}`;
  link.classList.remove("hidden");

  state.lastUploadSucceeded = true;
}

init();

// ---------------------------------------------------------------------------
// Merge 2 recordings of the same ride (e.g. watch + bike computer)
// ---------------------------------------------------------------------------
// The user picks the BASE recording (its GPS track is kept): it is "A",
// always in orange; the other one is "B" (anthracite) and only adds data.
// The server knows the two sources by start order (0 = started first, see
// core/merge_core.py); everything here is kept by source index and shown
// as A/B according to the chosen base. Each change asks the server for a
// new preview; "Merge" asks for the file, then the usual review screen.

const MERGE_KEYS = [
  ["gps", "🧭 GPS track"], ["hr", "💗 Heart rate"], ["cad", "🦵 Cadence"],
  ["power", "⚡ Power"], ["temp", "🌡️ Temperature"],
];
const MERGE_SETTINGS_KEY = "gpxcombiner.mergeSettings";

// 💻 indoor trainer apps, ⌚️ watches, 📟 bike computers, 📱 phone apps,
// a red ❓ otherwise — guessed from the device name.
function deviceIcon(name) {
  const n = (name || "").toLowerCase();
  if (!n) return '<span class="dev-unknown">❓</span>';
  if (/zwift|rouvy|mywhoosh|tacx|trainerroad|systm|kinomap|fulgaz|bkool|indievelo/.test(n)) return "💻";
  if (/watch|forerunner|f[eē]nix|venu|v[ií]voactive|instinct|epix|enduro|marq|coros (pace|apex|vertix)|suunto|polar|fitbit|amazfit|cirqa/.test(n)) return "⌚️";
  if (/edge|elemnt|karoo|bryton|rider|igpsport|binavi|magene|xoss|sigma|rox|dura|bolt|roam/.test(n)) return "📟";
  if (/app|health|phone|strava/.test(n)) return "📱";
  return '<span class="dev-unknown">❓</span>';
}

// Role of a source index: "A" for the base, "B" for the other.
const roleOf = (m, i) => (i === m.base ? "A" : "B");

// The rules sent to the server (by source index). A data the user hasn't
// changed follows the base: base first, completed by the other.
function mergeRules(m) {
  const other = 1 - m.base;
  const rules = { gps: { rule: m.complete ? "priority" : "only", source: m.base } };
  for (const [key] of MERGE_KEYS) {
    if (key === "gps") continue;
    const owners = [0, 1].filter(i => m.preview.sources[i].has[key]);
    if (owners.length === 0) continue;
    if (m.data[key]) rules[key] = m.data[key];
    else if (owners.length === 2) rules[key] = { rule: "priority", source: m.base };
    else rules[key] = { rule: "only", source: owners[0] };
  }
  return rules;
}

// Menu values are written in roles (A/B), turned into source indexes.
function roleValue(m, r) {
  if (!r || r.rule === "remove") return "remove";
  return `${r.rule}:${roleOf(m, r.source)}`;
}

function roleRule(m, v) {
  const [rule, role] = v.split(":");
  if (!role) return { rule };
  return { rule, source: role === "A" ? m.base : 1 - m.base };
}

function dataOptions(m, owners) {
  if (owners.length === 2) {
    return [["priority:A", "Use A, complete with B"], ["priority:B", "Use B, complete with A"],
            ["only:A", "Keep A only"], ["only:B", "Keep B only"], ["remove", "Discard"]];
  }
  const role = roleOf(m, owners[0]);
  return [[`only:${role}`, `Keep ${role} only`], ["remove", "Discard"]];
}

// Remembered per pair of devices, by device name: the base, "complete",
// and the data changed by hand.
function pairKey(devices) {
  return devices[0] && devices[1] && devices[0] !== devices[1] ? [...devices].sort().join("|") : null;
}

function saveMergeSettings(m) {
  const key = pairKey(m.devices);
  if (!key) return;
  const data = {};
  for (const [k, r] of Object.entries(m.data)) {
    data[k] = r.source === undefined ? { rule: r.rule } : { rule: r.rule, device: m.devices[r.source] };
  }
  try {
    const all = JSON.parse(localStorage.getItem(MERGE_SETTINGS_KEY) || "{}");
    all[key] = { base: m.devices[m.base], complete: m.complete, data };
    localStorage.setItem(MERGE_SETTINGS_KEY, JSON.stringify(all));
  } catch (e) { /* storage unavailable */ }
}

function loadMergeSettings(m) {
  const key = pairKey(m.devices);
  if (!key) return;
  try {
    const saved = (JSON.parse(localStorage.getItem(MERGE_SETTINGS_KEY) || "{}"))[key];
    if (!saved) return;
    if (m.devices.includes(saved.base)) m.base = m.devices.indexOf(saved.base);
    m.complete = saved.complete !== false;
    for (const [k, r] of Object.entries(saved.data || {})) {
      m.data[k] = r.device === undefined ? { rule: r.rule } : { rule: r.rule, source: m.devices.indexOf(r.device) };
    }
  } catch (e) { /* nothing remembered */ }
}

function clockOf(t) {
  return new Date(t * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function showMergeError(msg) {
  const el = document.getElementById("merge-error");
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}

function mergeSpan() {
  const srcs = state.merge.preview.sources;
  return [Math.min(srcs[0].start, srcs[1].start), Math.max(srcs[0].end, srcs[1].end)];
}

// A bar: spans [start, end, class] placed on the common time axis.
function mergeBar(spans, extraClass = "") {
  const [t0, t1] = mergeSpan();
  const len = Math.max(1, t1 - t0);
  const bar = document.createElement("div");
  bar.className = `merge-bar ${extraClass}`;
  for (const [a, b, cls] of spans) {
    const sp = document.createElement("span");
    sp.className = cls;
    sp.style.left = `${(100 * (a - t0)) / len}%`;
    sp.style.width = `${(100 * Math.max(1, b - a)) / len}%`;
    bar.appendChild(sp);
  }
  return bar;
}

function mergeLine(label, bar, share = "") {
  const line = document.createElement("div");
  line.className = "merge-line";
  const l = document.createElement("span");
  l.className = "line-label";
  l.innerHTML = label === "Result" ? "Result"
    : `<span class="src-chip small src-${label === "A" ? "a" : "b"}">${label}</span>`;
  const sh = document.createElement("span");
  sh.className = "share";
  sh.textContent = share;
  line.append(l, bar, sh);
  return line;
}

// The graph of one data (altitude for the GPS track): both devices' values
// in one chart, on the same scale and time axis as the bars; the source
// the setting uses first is drawn on top. Min and max on the right.
const GRAPH_SERIES = { gps: ["ele", "m"], hr: ["hr", "bpm"], cad: ["cad", "rpm"], power: ["power", "W"], temp: ["temp", "°C"] };

function mergeGraph(m, key, front) {
  const [field, unit] = GRAPH_SERIES[key];
  // rows: [t, mean, min, max, (1 = starts after a real interruption)]
  const series = [0, 1].map(i => (m.preview.sources[i].series || {})[field] || []);
  const rows = series.flat();
  const wrap = document.createElement("div");
  wrap.className = "merge-graph";
  if (rows.length === 0) {
    wrap.innerHTML = `<p class="hint">No values.</p>`;
    return wrap;
  }
  const [t0, t1] = mergeSpan();
  let lo = Math.min(...rows.map(r => r[2])), hi = Math.max(...rows.map(r => r[3]));
  if (hi === lo) { hi += 1; lo -= 1; }
  const W = 1000, H = 120;
  const x = t => (((t - t0) / Math.max(1, t1 - t0)) * W).toFixed(1);
  const y = v => (H - ((v - lo) / (hi - lo)) * (H - 8) - 4).toFixed(1);
  // continuous parts: a new one at each real interruption
  const parts = (pts) => {
    const out = [];
    for (const r of pts) {
      if (out.length === 0 || r[4]) out.push([]);
      out[out.length - 1].push(r);
    }
    return out;
  };
  const draw = (i, width) => {
    const color = i === m.base ? MERGE_COLORS.a : MERGE_COLORS.b;
    let svg = "";
    for (const part of parts(series[i])) {
      if (part.length > 1) {
        const band = part.map(r => `${x(r[0])},${y(r[3])}`).concat(
          [...part].reverse().map(r => `${x(r[0])},${y(r[2])}`)).join(" ");
        svg += `<polygon points="${band}" fill="${color}" fill-opacity="0.15" stroke="none"/>`;
        svg += `<polyline points="${part.map(r => `${x(r[0])},${y(r[1])}`).join(" ")}" fill="none" ` +
               `stroke="${color}" stroke-width="${width}" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`;
      } else if (part.length === 1) {
        svg += `<circle cx="${x(part[0][0])}" cy="${y(part[0][1])}" r="3" fill="${color}"/>`;
      }
    }
    return svg;
  };
  const fmt = v => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  wrap.innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="merge-graph-svg">` +
    `${draw(1 - front, 1.5)}${draw(front, 2.5)}</svg>` +
    `<div class="merge-graph-scale"><span>${fmt(hi)} ${unit}</span><span>${fmt(lo)} ${unit}</span></div>`;
  wrap.querySelector("svg").addEventListener("click", (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    showMergeMarker(t0 + ((e.clientX - box.left) / box.width) * (t1 - t0));
  });
  return wrap;
}

// ▶️ Graph / 🔽 Graph under the result line, open or closed per data.
function graphToggle(row, m, key, front) {
  const open = m.graphOpen.has(key);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "merge-graph-toggle";
  btn.textContent = `${open ? "🔽" : "▶️"} Graph`;
  btn.addEventListener("click", () => {
    if (m.graphOpen.has(key)) m.graphOpen.delete(key); else m.graphOpen.add(key);
    renderMerge();
    drawMergeMap();
  });
  row.appendChild(btn);
  if (open) row.appendChild(mergeGraph(m, key, front));
}

// The lines of one data: A (base) first, then B, then the result.
function mergeLines(row, m, key) {
  const p = m.preview;
  const ignore = document.getElementById("merge-ignore-stationary").checked;
  for (const i of [m.base, 1 - m.base]) {
    const s = p.sources[i];
    const cls = i === m.base ? "fill-a" : "fill-b";
    const spans = (s.periods[key] || []).map(([a, b]) => [a, b, cls]);
    // hatched: B's stationary start/end, never used to complete A
    if (i !== m.base && s.has[key] && s.window && ignore) {
      spans.push([s.start, s.window[0], "hatch"], [s.window[1], s.end, "hatch"]);
    }
    row.appendChild(mergeLine(roleOf(m, i), mergeBar(spans)));
  }
  const res = p.result[key] || { runs: [], share: 0 };
  const spans = res.runs.filter(r => r[2] !== null)
    .map(([a, b, src]) => [a, b, src === m.base ? "fill-a" : "fill-b"]);
  row.appendChild(mergeLine("Result", mergeBar(spans, "result"), `${res.share}%`));
}

// The map: the result track, orange where it comes from A, anthracite
// where B completes it; B's stationary start/end left out, dashed grey.
// Tapping a bar puts a marker where the track was at that time.
const MERGE_COLORS = { a: "#fc4c02", b: "#334155" };

function drawMergeMap() {
  if (typeof L === "undefined") return;
  const m = state.merge;
  const map = ensureMap("merge-map", "merge");
  map.invalidateSize();
  clearMapLayers(map);
  m.marker = null;
  const track = m.preview.track || [];
  if (track.length === 0) return;
  if (document.getElementById("merge-ignore-stationary").checked) {
    for (const part of (m.preview.sources[1 - m.base].stationary || [])) {
      if (part.length > 1) L.polyline(part, { color: "#888", weight: 3, opacity: 0.8, dashArray: "4 6" }).addTo(map);
    }
  }
  let run = [], runSrc = track[0][3];
  const flush = () => {
    if (run.length > 1) {
      L.polyline(run, { color: runSrc === m.base ? MERGE_COLORS.a : MERGE_COLORS.b, weight: 5 }).addTo(map);
    }
  };
  for (const [, lat, lon, src] of track) {
    if (src !== runSrc) {
      flush();
      run = run.length ? [run[run.length - 1]] : [];
      runSrc = src;
    }
    run.push([lat, lon]);
  }
  flush();
  const first = [track[0][1], track[0][2]];
  const last = [track[track.length - 1][1], track[track.length - 1][2]];
  L.circleMarker(first, { radius: 7, color: "#fff", weight: 2, fillColor: MERGE_COLORS.a, fillOpacity: 1 }).addTo(map);
  L.circleMarker(last, { radius: 7, color: MERGE_COLORS.a, weight: 2, fillColor: "#fff", fillOpacity: 1 }).addTo(map);
  if (!m.mapFitted) {
    map.fitBounds(L.latLngBounds(track.map(p => [p[1], p[2]])), { padding: [20, 20] });
    m.mapFitted = true;
  }
}

function showMergeMarker(t) {
  if (typeof L === "undefined") return;
  const m = state.merge;
  const track = m.preview.track || [];
  if (track.length === 0) return;
  let best = track[0];
  for (const p of track) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
  const map = ensureMap("merge-map", "merge");
  if (m.marker) map.removeLayer(m.marker);
  m.marker = L.circleMarker([best[1], best[2]], { radius: 8, color: "#1a1a1a", weight: 3, fillColor: "#fff", fillOpacity: 1 })
    .bindTooltip(clockOf(best[0]), { permanent: true, direction: "top", offset: [0, -8] })
    .addTo(map);
}

document.getElementById("merge-rows").addEventListener("click", (e) => {
  const bar = e.target.closest(".merge-bar");
  if (!bar || !state.merge) return;
  const box = bar.getBoundingClientRect();
  const [t0, t1] = mergeSpan();
  showMergeMarker(t0 + ((e.clientX - box.left) / box.width) * (t1 - t0));
});

function renderMerge() {
  const m = state.merge;
  const p = m.preview;
  const sources = document.getElementById("merge-sources");
  sources.innerHTML = "";
  p.sources.forEach((s, i) => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="dev-icon">${deviceIcon(m.devices[i])}</span>` +
      `<span class="src-text"><strong>${escapeHtml(m.devices[i] || "Unknown device")}` +
      ((m.counts || [])[i] > 1 ? ` · ${m.counts[i]} activities` : "") + `</strong>` +
      `<span class="src-meta">🏷️ ${escapeHtml(m.names[i] || "")}</span>` +
      `<span class="src-meta">⏱️ ${clockOf(s.start)} → ${clockOf(s.end)}` +
      (m.shift.seconds && m.shift.source === i ? ` (times shifted ${fmtShift(m.shift.seconds)})` : "") + `</span></span>`;
    sources.appendChild(li);
  });
  renderMergeShift(m);

  const [t0, t1] = mergeSpan();
  document.getElementById("merge-axis").innerHTML = [t0, (t0 + t1) / 2, t1]
    .map((t, i) => `<span style="left:${i * 50}%">${clockOf(t)}</span>`).join("");

  const rows = document.getElementById("merge-rows");
  rows.innerHTML = "";
  const rules = mergeRules(m);
  for (const [key, label] of MERGE_KEYS) {
    const row = document.createElement("div");
    row.className = "merge-row";
    const head = document.createElement("div");
    head.className = "merge-row-head";
    head.innerHTML = `<strong>${label}</strong>`;
    row.appendChild(head);

    if (key === "gps") {
      // The base: one button per device, the chosen one in orange.
      const pick = document.createElement("div");
      pick.className = "merge-base-pick";
      [0, 1].forEach((i) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `btn ${i === m.base ? "btn-primary" : "btn-other"}`;
        btn.innerHTML = `${deviceIcon(m.devices[i])} Select ${escapeHtml(m.devices[i] || m.names[i] || (i ? "second" : "first"))}`;
        btn.addEventListener("click", () => {
          if (m.base === i) return;
          m.base = i;
          refreshMergePreview();
        });
        pick.appendChild(btn);
      });
      row.appendChild(pick);
      const opt = document.createElement("label");
      opt.className = "merge-option merge-complete";
      opt.innerHTML = `<input type="checkbox" ${m.complete ? "checked" : ""}> Complete with B where A has no track`;
      opt.querySelector("input").addEventListener("change", (e) => {
        m.complete = e.target.checked;
        refreshMergePreview();
      });
      row.appendChild(opt);
      mergeLines(row, m, key);
      graphToggle(row, m, key, m.base);
      rows.appendChild(row);
      continue;
    }

    const owners = [0, 1].filter(i => p.sources[i].has[key]);
    if (owners.length === 0) {
      head.insertAdjacentHTML("beforeend", `<span class="merge-none">No data</span>`);
      rows.appendChild(row);
      continue;
    }
    const select = document.createElement("select");
    select.dataset.key = key;
    for (const [v, text] of dataOptions(m, owners)) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = text;
      select.appendChild(o);
    }
    select.value = roleValue(m, rules[key]);
    if (select.selectedIndex < 0) select.selectedIndex = 0;
    select.addEventListener("change", () => {
      m.data[key] = roleRule(m, select.value);
      refreshMergePreview();
    });
    head.appendChild(select);
    mergeLines(row, m, key);
    graphToggle(row, m, key, rules[key] && rules[key].source !== undefined ? rules[key].source : m.base);
    rows.appendChild(row);
  }
}

// Clocks that don't match (a file written in local time as if it were
// UTC): one file's times can be shifted by whole quarters of an hour.
// The shift stays with that file (m.shift.source) whichever role it has;
// m.offset is what the server found, as a shift of the second recording.
function shiftTarget(m) {
  return m.shift.seconds ? m.shift.source : 1 - m.base;
}

function roleName(m, i) {
  return i === m.base ? "A" : "B";
}

function mergeShiftBody(m) {
  return m.shift.seconds ? { source: m.shift.source, seconds: m.shift.seconds } : null;
}

function fmtShift(s) {
  const a = Math.abs(s);
  return `${s < 0 ? "−" : "+"}${Math.floor(a / 3600)}:${String(Math.round((a % 3600) / 60)).padStart(2, "0")}`;
}

function fmtShiftLength(s) {
  const a = Math.abs(s), h = Math.floor(a / 3600), min = Math.round((a % 3600) / 60);
  return [h ? `${h} h` : "", min ? `${min} min` : ""].filter(Boolean).join(" ");
}

function renderMergeShift(m) {
  const box = document.getElementById("merge-shift");
  box.innerHTML = "";
  const b = 1 - m.base;
  // the shift applied, seen as a shift of the second recording
  const applied = m.shift.source === 1 ? m.shift.seconds : -m.shift.seconds;
  if (m.offset && applied !== m.offset) {
    const suggestB = b === 1 ? m.offset : -m.offset;
    const warn = document.createElement("div");
    warn.className = "merge-shift-warn";
    warn.textContent = `⚠️ B's times look ${fmtShiftLength(suggestB)} ${suggestB < 0 ? "ahead of" : "behind"} A's (time zone?)`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-small";
    btn.textContent = `Shift B by ${fmtShift(suggestB)}`;
    btn.addEventListener("click", () => {
      m.shift = { source: b, seconds: suggestB };
      refreshMergePreview();
    });
    warn.appendChild(btn);
    box.appendChild(warn);
  }
  const target = shiftTarget(m);
  const line = document.createElement("label");
  line.className = "merge-shift-line";
  line.textContent = `Shift ${roleName(m, target)}'s times `;
  const select = document.createElement("select");
  for (let v = -14 * 3600; v <= 14 * 3600; v += 900) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = v ? fmtShift(v) : "No shift";
    select.appendChild(o);
  }
  select.value = String(m.shift.seconds);
  select.addEventListener("change", () => {
    m.shift = { source: target, seconds: parseInt(select.value, 10) };
    refreshMergePreview();
  });
  line.appendChild(select);
  box.appendChild(line);
}

// Sends the current merge settings. The two recordings are kept in the
// server's memory only: if it restarted meanwhile (a new version deployed,
// a restart, falling asleep), the merge is "expired" (410) — then it is
// prepared again from the phone's own selection, and the request retried.
async function mergeRequest(url) {
  const m = state.merge;
  const send = () => fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: m.token, rules: mergeRules(m), shift: mergeShiftBody(m),
                           ignore_stationary: document.getElementById("merge-ignore-stationary").checked }),
  });
  const res = await send();
  if (res.status !== 410) return res;
  const again = await postSelection("/merge/prepare", m.selected, {}, true);
  if (!again.ok) return res;
  const data = await again.json().catch(() => null);
  if (!data || !data.token) return res;
  m.token = data.token;
  return send();
}

async function refreshMergePreview() {
  const m = state.merge;
  showMergeError("");
  try {
    const res = await mergeRequest("/merge/preview");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showMergeError(data.error || "The preview couldn't be updated.");
      return;
    }
    m.preview = data.preview;
    renderMerge();
    drawMergeMap();
  } catch (e) {
    showMergeError("The preview couldn't be updated (connection problem?).");
  }
}

document.getElementById("merge-btn").addEventListener("click", async () => {
  clearHomeError();
  const selected = getSelectedActivities();
  if (!canMerge(selected)) return;
  const btn = document.getElementById("merge-btn");
  btn.disabled = true;
  btn.textContent = "Preparing…";
  try {
    const res = await postSelection("/merge/prepare", selected, {}, true);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showHomeError(data.error || "Preparing the merge failed.");
      return;
    }
    // Base by default: the one chosen last time for these two devices,
    // otherwise the one that started first.
    state.merge = { token: data.token, devices: data.devices, names: data.names, counts: data.counts || [1, 1],
                    preview: data.preview, selected, base: 0, complete: true, data: {}, graphOpen: new Set(),
                    offset: data.preview.time_offset || 0, shift: { source: 1, seconds: 0 } };
    loadMergeSettings(state.merge);
    document.getElementById("merge-ignore-stationary").checked = true;
    showMergeError("");
    renderMerge();
    showView("view-merge");
    drawMergeMap();
    refreshMergePreview();
  } catch (e) {
    showHomeError("Preparing the merge failed (connection problem?).");
  } finally {
    btn.textContent = "Merge 2 recordings of the same ride";
    updateCombineButtonState();
  }
});

document.getElementById("merge-ignore-stationary").addEventListener("change", refreshMergePreview);
document.getElementById("merge-cancel-btn").addEventListener("click", () => showView("view-home"));

document.getElementById("merge-apply-btn").addEventListener("click", async () => {
  const m = state.merge;
  const btn = document.getElementById("merge-apply-btn");
  btn.disabled = true;
  btn.textContent = "Merging…";
  showMergeError("");
  try {
    const res = await mergeRequest("/merge/build");
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showMergeError(err.error || "Merging failed.");
      return;
    }
    state.combinedBlobText = await res.text();
    state.overlapSeconds = 0;
    state.leftOut = [];
    let devices = [];
    try { devices = JSON.parse(res.headers.get("X-Source-Devices") || "[]"); } catch (e) { /* none */ }
    fillDeviceList(devices);
    saveMergeSettings(m);
    openReviewScreen(m.selected);
    // One ride: its name is the base's, not "A + B".
    document.getElementById("activity-name").value =
      (m.names[m.base] || m.names[0] || "").replace(/\.(fit|gpx)$/i, "");
  } catch (e) {
    showMergeError("Merging failed (connection problem?).");
  } finally {
    btn.disabled = false;
    btn.textContent = "Merge";
  }
});
