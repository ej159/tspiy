// app.js — wires state, map, routing and the two screens together.
// `routeIds` (store.js) is the single source of truth for THE TOUR. v0.4.2:
// the planner is an ORIENTEERING planner — "Plan tour" SELECTS the max-count
// subset of the candidate pool (found − excluded − role-locked) that fits the
// start→finish-by budget and writes the tour into routeIds. v0.4.10: Drive is
// the default kind of distance — both the Plan tour button and Find's
// automatic plan try the OSRM road matrix first and fall back to crow.

import {
  state, save, load, clearAll, pubById,
  isStarred, toggleStar, includePub, excludePub, moveToFront, markRouteStale,
  DINNER_ID, START_ID, DEFAULT_DWELL_START, DEFAULT_DWELL_DINNER,
  setStartPoint, clearStartPoint, setStartPlan, setEndTime, setDinner, removeDinner,
  isDinnerStopId, isRoleLocked, startPoiId, planFindMessage,
} from './store.js';
import { findPubs } from './overpass.js';
import { planRoute, planTour, simulateRoute } from './route.js';
import { getRoadMatrix, cachedMatrixFor, projectedMatrixFor } from './matrix.js';
import {
  haversine, travelMinutes, formatDistance, formatTime, formatClock, parseClock,
  wrapPastMidnight, circleToPolygon, watchPosition, stopPosition, pointInPolygon,
  geoHref,
} from './geo.js';
import {
  computeOncrawl, routeOrderFrom, skipPub, unskipPub, dinnerSlack,
  unvisit, shouldAutoCheckin, travelAlarm,
  stayTimerText, travelTimerText, travelBetweenLog,
  crawlButton, crawlStart, crawlArrive, crawlHitRoad, crawlFinish,
} from './oncrawl.js';
import {
  initMap, setDraft, clearDraft, showArea, renderPois, renderRoute, renderSpecial,
  renderPosition, renderSelection, addLocateControl, removeLocateControl,
  fitArea, fitPubs, flyToPosition,
} from './map.js';

const $ = (s) => document.querySelector(s);

// ---- transient UI state (not persisted) ---------------------------------
let drawMode = null;        // null | 'polygon' | 'circle'
let draftPoints = [];       // {lat,lng} while drawing a polygon
let draftCenter = null;     // {lat,lng} while drawing a radius
let draftRadius = 500;      // metres
let loading = false;
let findMessage = '';
let watchId = null;
let locateControl = null;
let markerKey = '';         // skip marker re-render when nothing changed
let pubFilter = '';         // search-bar filter for the pub dropdown (transient)
let clearArmed = false;     // "clear all": first click arms, second click confirms
let clearArmTimer = null;
let flashTimer = null;
let unvisitGuard = null;    // v0.4.8: a just-unvisited stop isn't auto re-checked-in while you stand at it
let pickStart = false;      // planner: next map tap sets the start point
let pickDinner = false;     // planner: next map tap sets a hand-picked dinner point
let dinnerFormOpen = false; // planner: dinner card shows the picker even with no reservation yet
let solving = false;        // a Drive solve is in flight
let matrixHint = null;      // visible "road times unavailable — using crow" hint
let selectedPoiId = null;   // on-crawl: pub picked for the Location card
let crawlStartMinutes = nowMinutes(); // crawl start time (default: now, editable)
let lastPlan = null;        // v0.4.2: the last Plan tour's report (transient):
                            // { droppedIds, reason, violation, feasible } — what
                            // was dropped and why a plan is infeasible. Not
                            // persisted: re-planning regenerates it.

function nowMinutes() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

// ---- boot ---------------------------------------------------------------

load();
// The start's target time (startPlan.targetTime — which absorbed the old
// crawl-start-time input in v0.4.1) wins over "now" on reload.
if (state.startPlan && state.startPlan.targetTime) {
  const m = parseClock(state.startPlan.targetTime);
  if (m != null) crawlStartMinutes = m;
}

initMap($('#map'), {
  onMapClick: (latlng) => {
    if (pickStart) {
      pickStart = false;
      setStartPoint(latlng.lat, latlng.lng);
      save();
      render();
    } else if (pickDinner) {
      pickDinner = false;
      setDinner(null, { lat: latlng.lat, lng: latlng.lng });
      save();
      render();
    } else if (drawMode === 'polygon') {
      draftPoints.push({ lat: latlng.lat, lng: latlng.lng });
      setDraft({ mode: 'polygon', points: draftPoints });
      render();
    } else if (drawMode === 'circle') {
      draftCenter = { lat: latlng.lat, lng: latlng.lng };
      setDraft({ mode: 'circle', center: draftCenter, radius: draftRadius });
      render();
    }
  },
  // Draft-shape handles moved: panel text may need updating.
  onDraftChanged: () => render(),
  onDraftRadiusEnd: (radiusM) => {
    draftRadius = radiusM;
    render();
  },
  // Confirmed-area handles moved: geometry already mutated state.area in place.
  onAreaEdit: () => {
    if (!state.area) return;
    const dropped = pruneRouteToArea();
    save();
    render();
    if (dropped) {
      flashHint(`${dropped} stop${dropped === 1 ? '' : 's'} outside the new area — dropped from the route.`);
    }
  },
});

if (state.area) {
  fitArea(state.area);
} else if (state.pois.length) {
  fitPubs(state.pois);
}

$('#panel').addEventListener('click', onPanelClick);
$('#radius-slider').addEventListener('input', (e) => {
  draftRadius = Number(e.target.value);
  $('#radius-label').textContent = formatRadius(draftRadius);
  if (drawMode === 'circle' && draftCenter) {
    setDraft({ mode: 'circle', center: draftCenter, radius: draftRadius });
  }
});
$('#mode-planner').addEventListener('click', () => setMode('planner'));
$('#mode-oncrawl').addEventListener('click', () => setMode('oncrawl'));
$('#pub-search').addEventListener('input', (e) => {
  pubFilter = e.target.value;
  render();
});

// ---- start + dinner card inputs (static shells live in index.html) ----

const clampDwell = (n) => (Number.isFinite(n) ? Math.min(600, Math.max(0, Math.round(n))) : 0);

// Start spot: a found pub from the list (v0.4.1 — mirrors the dinner picker).
$('#start-poi').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!v) return;
  const pub = pubById(v);
  if (!pub) return;
  if (!setStartPoint(pub.lat, pub.lng, pub.id)) {
    flashHint('That pub is already the dinner spot — one pub, one role.');
  }
  save();
  render();
});
// Start target time: absorbs the old crawl-start-time input (v0.4.1). The
// simulation departs the start at this time + the start dwell.
$('#start-target-time').addEventListener('change', (e) => {
  setStartPlan({ targetTime: e.target.value || null });
  const m = parseClock(e.target.value);
  if (m != null) crawlStartMinutes = m;
  save();
  render();
});
// Finish-by (v0.4.2): you must be able to DEPART the last pub by then — travel
// + every dwell counted up to that point (the walk home is untimed but still
// minimised). Default midnight; a time behind the start is read as the next day
// (midnight-wrap-safe, like the dinner window).
$('#end-time').addEventListener('change', (e) => {
  setEndTime(e.target.value || null);
  save();
  render();
});
$('#start-dwell-slider').addEventListener('input', (e) => {
  setStartPlan({ dwell: Number(e.target.value) });
  save();
  renderStartCard();
});
$('#start-dwell-num').addEventListener('change', (e) => {
  setStartPlan({ dwell: clampDwell(Number(e.target.value)) });
  save();
  render();
});

$('#dinner-poi').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!v) return;
  if (!setDinner(v, null)) { // a found pub as the dinner spot
    flashHint('That pub is already the start point — one pub, one role.');
    return;
  }
  save();
  render();
});
// v0.4.3: the map popup's role buttons (▶️ / 🍽️ — wired in map.js) take the
// SAME role-assignment path as the list pickers above: same guards, same
// flash feedback, same pool exclusion. A role the pub already holds acts as
// clear (toggle off), matching the star toggle pattern. The v0.4.5 ☆/★ star
// button takes the same path as the list's star (the 'toggle-star' action):
// toggleStar + save + render, nothing else.
function popupRoleAction(pub, role) {
  if (role === 'start') {
    if (startPoiId() === pub.id) {
      clearStartPoint();
    } else if (!setStartPoint(pub.lat, pub.lng, pub.id)) {
      flashHint('That pub is already the dinner spot — one pub, one role.');
    }
  } else if (role === 'dinner') {
    if (isDinnerStopId(pub.id)) {
      removeDinner();
    } else if (!setDinner(pub.id, null)) {
      flashHint('That pub is already the start point — one pub, one role.');
    }
  } else if (role === 'star') {
    toggleStar(pub.id);
  }
  save();
  render();
}
$('#dinner-target-time').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.targetTime = e.target.value || null;
  save();
  renderDinnerCard();
});
$('#dinner-range-start').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.rangeStart = e.target.value || null;
  save();
  renderDinnerCard();
});
$('#dinner-range-end').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.rangeEnd = e.target.value || null;
  save();
  renderDinnerCard();
});
// v0.4.9 item 2: "Per stop" — THE per-stop dwell. It lives at the bottom of
// the start card now (one input, one source: state.dwellPerStop) and is BOTH
// the plan's budget dwell AND the check-in countdown's planned time. The
// dinner card no longer owns it (it was dinner-only, editable only with a
// reservation — now always visible and always the same value everywhere).
$('#dwell-stop-slider').addEventListener('input', (e) => {
  state.dwellPerStop = Number(e.target.value);
  save();
  renderStartCard();
});
$('#dwell-stop-num').addEventListener('change', (e) => {
  state.dwellPerStop = clampDwell(Number(e.target.value));
  save();
  render();
});
$('#dwell-dinner-slider').addEventListener('input', (e) => {
  if (!state.dinner) return;
  state.dinner.dwellDinner = Number(e.target.value);
  save();
  renderDinnerCard();
});
$('#dwell-dinner-num').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.dwellDinner = clampDwell(Number(e.target.value));
  save();
  render();
});

// v0.4.8: crawl settings — the minimal surface (GPS auto check-in, stay alarm
// threshold). No framework: clamped inline, persisted with the rest of the
// state. v0.4.9: the "Planned dwell" input is GONE from here — the check-in
// countdown reads state.dwellPerStop (the start card's "Per stop" input).
$('#set-autocheckin').addEventListener('change', (e) => {
  state.crawlSettings.autoCheckin = e.target.checked;
  save();
});
$('#set-stayalarm').addEventListener('change', (e) => {
  const n = Number(e.target.value);
  state.crawlSettings.stayAlarmMin = Number.isFinite(n) ? Math.min(60, Math.max(1, Math.round(n))) : 5;
  save();
  render();
});

// The GPS watch runs in BOTH modes: the default start point follows the
// current location (an explicitly-set start point never moves with the user).
if (state.manualPos) {
  state.position = { ...state.manualPos, accuracy: 0, manual: true };
  ensureLocate();
} else {
  startWatch();
}
render();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline shell is best-effort */ });
  });
}

// v0.4.8: the dwell timer ticks live while a stay is open (countdown +
// elapsed; the "drink up" alarm class flips when the threshold is crossed).
// v0.4.9: the travel-leg timer ticks the same way while no stay is open
// (elapsed since check-out + the planned-leg countdown). The LATE alarm is
// time-triggered too: with a manual (frozen) position nothing else
// re-renders, so the tick fires ONE render when the travel deadline crosses
// unmet (the flag stops per-second re-renders; any user action re-renders
// anyway).
let alarmFiredFor = 0;
setInterval(() => {
  const el = document.querySelector('#checkin-timer');
  if (el && state.checkIn) {
    const t = stayTimerText(state, Date.now());
    el.textContent = (t.alarm ? '🍻 ' : '') + t.txt;
    el.classList.toggle('warn', t.alarm);
  }
  const tel = document.querySelector('#travel-timer');
  if (tel && !state.checkIn && state.travelDue) {
    const t = travelTimerText(state, Date.now());
    if (t) {
      tel.textContent = t.txt;
      tel.classList.toggle('warn', t.over);
    }
  }
  const td = state.travelDue;
  const met = td && state.checkIn && state.checkIn.id === td.toId;
  if (td && !met && Date.now() > td.at && alarmFiredFor !== td.at) {
    alarmFiredFor = td.at;
    render();
  }
}, 1000);

// ---- mode switching ------------------------------------------------------

function setMode(mode) {
  if (mode === state.mode) return;
  disarmClear();
  pickStart = false;
  pickDinner = false;
  if (mode === 'oncrawl' && state.routeIds.length === 0) {
    findMessage = '';
    render();
    flashHint('Add at least one pub to the route first.');
    return;
  }
  state.mode = mode;
  if (mode === 'oncrawl') {
    if (state.manualPos) {
      // A manually patched position overrides GPS until the user opts back in.
      state.position = { ...state.manualPos, accuracy: 0, manual: true };
      ensureLocate();
    } else {
      startWatch();
    }
  } else {
    // Planner: the GPS watch keeps running (the default start point follows
    // your location); only the on-crawl UI state goes away.
    if (!state.manualPos) startWatch();
    selectedPoiId = null;
    removeLocateControl(locateControl);
    locateControl = null;
    renderRoute([]);
    renderPosition(null);
  }
  save();
  render();
}

function startWatch() {
  if (watchId == null) {
    watchId = watchPosition(
      (pos) => { state.position = pos; render(); },
      (msg) => { state.positionError = msg; render(); }
    );
    if (watchId == null) state.positionError = 'Geolocation is not supported by this browser.';
  }
  ensureLocate();
}

function ensureLocate() {
  // The locate control is an on-crawl affordance; the planner watches GPS for
  // the default start point but doesn't show the control.
  if (state.mode !== 'oncrawl') return;
  if (!locateControl) {
    locateControl = addLocateControl(() => flyToPosition(state.position));
  }
}

// Patch the position by hand (snap): stops GPS, persists the spot so a reload
// mid-crawl keeps it. snapId records a "snapped to pub" fix. This is what
// "Move position here" and "Arrived" use (v0.4.8: the only manual position
// path left — "Set on map" is gone, the position comes from GPS or a snap).
function setPositionManual(lat, lng, snapId = null) {
  state.position = { lat, lng, accuracy: 0, manual: true };
  state.manualPos = { lat, lng, snapId };
  state.positionError = null;
  stopWatch();
  ensureLocate();
  save();
  render();
}

function stopWatch() {
  stopPosition(watchId);
  watchId = null;
}

// ---- planner route -------------------------------------------------------

// The route as stop objects, in routeIds order. A hand-picked dinner resolves
// from state.dinner.point under DINNER_ID; dangling ids filter out.
function routeStops() {
  return state.routeIds.map((id) => {
    if (id === DINNER_ID) {
      const pt = state.dinner && state.dinner.point;
      return pt ? { id: DINNER_ID, name: 'Dinner', lat: pt.lat, lng: pt.lng, synthetic: true } : null;
    }
    return pubById(id);
  }).filter(Boolean);
}

// The resolved start (depot) as a matrix node, or null when nothing is known:
// an explicitly-set start point wins; otherwise the default follows the
// current location (GPS or manual). An explicit start never moves with the user.
function startNode() {
  const pt = state.startPoint || state.position;
  return pt ? { id: START_ID, name: 'Start', lat: pt.lat, lng: pt.lng } : null;
}

// Nodes for solving / matrix / stats: [depot?, ...stops]. The depot leads so
// the circuit closes start → stops → … → start. With no resolvable start the
// nodes are just the stops (the route stays an open path — degraded mode).
function circuitNodes() {
  const stops = routeStops();
  const s = startNode();
  return s ? [s, ...stops] : stops;
}

// Index of the dinner node in `nodes`, or -1 when there is no dinner reservation.
function dinnerNodeIndex(nodes) {
  if (!state.dinner) return -1;
  const poiId = state.dinner.poiId;
  return nodes.findIndex((p) => p.id === DINNER_ID || (!!poiId && p.id === poiId));
}

/**
 * The node set for a Plan tour (v0.4.2 OP planner): the depot (when
 * resolvable) + every CANDIDATE pub — found − manually excluded − role-locked
 * — + the dinner node (a POI dinner or the hand-picked point; the dinner POI
 * is role-locked out of the pool but is still a node, v0.4.1). Returns
 * { nodes, mandatory, candidates, dinnerIdx }: mandatory = starred nodes,
 * candidates = the rest; dinnerIdx names the reserved dinner node, which
 * planTour forces in (charging its dwell) whether or not a window is set.
 */
function planningSet() {
  const s = startNode();
  const nodes = s ? [s] : [];
  for (const p of state.pois) {
    if (isRoleLocked(p.id)) continue; // the start/dinner pubs serve their role
    if (state.excludedIds.includes(p.id)) continue;
    nodes.push(p);
  }
  if (state.dinner && state.dinner.poiId) {
    const p = pubById(state.dinner.poiId); // a POI dinner joins as the dinner node
    if (p && !nodes.some((x) => x.id === p.id)) nodes.push(p);
  }
  if (state.dinner && !state.dinner.poiId && state.dinner.point) {
    const pt = state.dinner.point;
    nodes.push({ id: DINNER_ID, name: 'Dinner', lat: pt.lat, lng: pt.lng, synthetic: true });
  }
  const dinnerIdx = dinnerNodeIndex(nodes);
  const mandatory = [];
  const candidates = [];
  nodes.forEach((p, i) => {
    if (i === 0) return; // the depot is never a candidate
    if (isStarred(p.id)) mandatory.push(i);
    else candidates.push(i);
  });
  return { nodes, mandatory, candidates, dinnerIdx };
}

// ---- time anchors and the dinner window (v0.4.1) ----------------------------

// The crawl's start anchor in minutes: the start's target time when set (it
// absorbed the old crawl-start-time input), else the boot-time "now" snapshot.
function startTargetMinutes() {
  if (state.startPlan && state.startPlan.targetTime != null) {
    const m = parseClock(state.startPlan.targetTime);
    if (m != null) return m;
  }
  return crawlStartMinutes;
}

// Minutes spent at the start before departure (v0.4.1; no dwell on the return).
function startDwellMinutes() {
  return state.startPlan && Number.isFinite(state.startPlan.dwell) ? state.startPlan.dwell : 0;
}

// The simulation/solver depart the start at its target time + start dwell.
function departureMinutes() {
  return startTargetMinutes() + startDwellMinutes();
}

/**
 * The "finish by" bound in ABSOLUTE minutes (v0.4.2). Default: midnight.
 * A bound behind the start is read across midnight — the v0.4.1 wrap rule
 * extended to the whole-tour budget (crawls run late). The budget ends at
 * the LAST PUB: departure from the last stop (arrival + its dwell) must beat
 * it; the walk home is untimed. Equal to the start ⇒ zero budget: planTour
 * flags it INFEASIBLE ('no-time').
 */
function endByMinutes() {
  const raw = state.endTime != null ? parseClock(state.endTime) : 0; // null → midnight
  if (raw == null) return startTargetMinutes(); // garbage → no bound (degraded)
  return wrapPastMidnight(startTargetMinutes(), raw);
}

/**
 * The dinner time window for the CURRENT settings, in absolute minutes, or
 * null when no constraint is set (fixed mode without a target, range mode
 * without a usable range). Fixed mode: [T−30, T] — by the reservation, up to
 * 30 minutes early; a target behind the crawl start is read across midnight
 * (v0.4 rule). Range mode: the user's [earliest, latest]; a latest bound
 * behind the crawl start is read across midnight.
 */
function dinnerWindow() {
  const d = state.dinner;
  if (!d) return null;
  const startMin = startTargetMinutes();
  let earliest = null;
  let latest = null;
  if (d.timeMode === 'range') {
    const e = parseClock(d.rangeStart);
    const l = parseClock(d.rangeEnd);
    if (e != null && l != null) {
      earliest = e;
      latest = l < startMin ? l + 1440 : l;
      if (earliest > latest) return null; // inverted range — no usable window
    }
  } else if (d.targetTime) {
    let t = parseClock(d.targetTime);
    if (t != null) {
      if (t < startMin) t += 1440;
      earliest = t - 30;
      latest = t;
    }
  }
  if (earliest == null) return null;
  return {
    earliestMin: earliest,
    latestMin: latest,
    departureMin: departureMinutes(),
    dwellPerStop: state.dwellPerStop,
  };
}

// Forward simulation of the CURRENT route order on the ACTIVE basis (v0.4.1):
// depart the start at its target + dwell, add travel per leg (OSRM road times
// when the Drive basis has a matrix for this exact node set, else crow), dwell
// per stop (+ the dinner dwell at dinner), and check the dinner arrival
// against the window. Returns { sim, road } or null when there is nothing to
// simulate (no reservation, no route, dinner stop missing).
function simulateCurrent() {
  if (!state.dinner) return null;
  const nodes = circuitNodes();
  if (nodes.length < 2) return null;
  const pinned = dinnerNodeIndex(nodes);
  if (pinned < 0) return null; // dinner stop missing from the route
  const d = state.dinner;
  let matrix = null;
  if (state.solveBasis === 'drive') {
    const hit = cachedMatrixFor(nodes);
    if (hit && hit.durations) matrix = hit.durations;
  }
  const sim = simulateRoute(nodes, nodes.map((_, i) => i), {
    matrix,
    dwellPerStop: state.dwellPerStop,
    dwellDinner: d.dwellDinner,
    dinnerIndex: pinned,
    startMinutes: startTargetMinutes(),
    dwellStart: startDwellMinutes(),
    window: dinnerWindow(),
  });
  return { sim, road: !!matrix };
}

// Pubs matching the current search filter (what the dropdown shows).
function filteredPubs() {
  const q = pubFilter.trim().toLowerCase();
  return q
    ? state.pois.filter((p) => (p.name || '').toLowerCase().includes(q) || (p.amenity || '') === q)
    : state.pois;
}

// Length + time of the circuit over `stops` on the solved basis. With a start
// the legs are start → s0 → … → sn → start (opts.fromDepot === false drops the
// outbound depot→s0 leg: the on-crawl "to go" view, which ends back at the
// start). Without a start it stays an open path over the stops. Returns
// { km, min, label, road }.
function routeStats(stops, opts = {}) {
  const fromDepot = opts.fromDepot !== false;
  const start = startNode();
  const legs = [];
  if (start && fromDepot && stops.length) legs.push([start, stops[0]]);
  for (let i = 0; i < stops.length - 1; i++) legs.push([stops[i], stops[i + 1]]);
  if (start && stops.length) legs.push([stops[stops.length - 1], start]);
  if (!legs.length) return { km: 0, min: 0, label: '', road: false };
  const drive = state.solveBasis === 'drive';
  if (drive && state.routeSolved) {
    // Road times from the cached OSRM matrix (it still covers the remaining
    // route after visits/skips shrink it); the solved set includes the depot.
    const full = circuitNodes();
    const sub = start ? [start, ...stops] : stops;
    const m = projectedMatrixFor(full, sub) || cachedMatrixFor(sub);
    if (m && m.durations && m.distances) {
      const at = new Map(sub.map((p, i) => [p.id, i]));
      let sec = 0;
      let meters = 0;
      let ok = true;
      for (const [a, b] of legs) {
        const i = at.get(a.id);
        const j = at.get(b.id);
        const d = i != null && j != null ? m.durations[i][j] : null;
        const dist = i != null && j != null ? m.distances[i][j] : null;
        if (typeof d !== 'number' || !Number.isFinite(d) ||
            typeof dist !== 'number' || !Number.isFinite(dist)) ok = false;
        else { sec += d; meters += dist; }
      }
      if (ok) return { km: meters / 1000, min: sec / 60, label: 'OSRM driving times', road: true };
    }
  }
  let km = 0;
  for (const [a, b] of legs) km += haversine(a, b);
  // The basis reflects the ACTIVE solve mode even before a solve: Drive shows
  // driving-speed estimates, Crow the straight-line walking estimates (bug B).
  if (drive) return { km, min: travelMinutes(km, 'driving'), label: 'straight-line · driving estimates', road: false };
  return { km, min: travelMinutes(km, 'walking'), label: 'straight-line crow estimates', road: false };
}

// Distance/time for ONE leg (your position → a pub, or pub → pub).
// Drive basis: road times from the cached matrix when BOTH ends are POIs
// (position snapped to a pub, or any two route stops — the matrix covers the
// depot too). From a free GPS/manual point that one leg stays straight-line,
// computed at driving speed, and labelled as such. Crow basis: straight-line
// walking. The mode follows the ACTIVE basis whether or not the route is
// solved yet (bug B: it used to fall through to "walking" when unsolved).
// Returns { km, min, label, mode }.
function legStats(from, to, fromPub = null) {
  const km = haversine(from, to);
  if (state.solveBasis === 'drive') {
    if (fromPub && to && to.id) {
      const m = projectedMatrixFor(circuitNodes(), [fromPub, to]) ||
        cachedMatrixFor([fromPub, to]);
      const sec = m && m.durations && m.durations[0] ? m.durations[0][1] : null;
      const meters = m && m.distances && m.distances[0] ? m.distances[0][1] : null;
      if (typeof sec === 'number' && Number.isFinite(sec) &&
          typeof meters === 'number' && Number.isFinite(meters)) {
        return { km: meters / 1000, min: sec / 60, label: 'OSRM driving times', mode: 'drive' };
      }
    }
    return { km, min: travelMinutes(km, 'driving'), label: 'straight-line · driving speed', mode: 'drive' };
  }
  return { km, min: travelMinutes(km, 'walking'), label: 'straight-line crow estimates', mode: 'walk' };
}

// v0.4.9 item 3: the drop suggestion's road-time source — the SAME cache the
// rest of the app reads (legStats/routeStats): the solved set's matrix
// projected onto the given stops, else a cached matrix for those stops
// exactly. Null on the crow basis or when nothing is cached → the suggestion
// stays crow (the banner says which estimate it quotes).
function suggestionMatrixFor(pubs) {
  if (state.solveBasis !== 'drive' || !pubs.length) return null;
  const m = projectedMatrixFor(circuitNodes(), pubs) || cachedMatrixFor(pubs);
  return m && m.durations ? m.durations : null;
}

// Drop route stops that fall outside the current area (after a redraw or a
// handle drag — "we can't go that far"). Returns how many were dropped.
// A hand-picked dinner point is exempt (the reservation stands anywhere);
// a dinner POI that gets pruned cancels its reservation with the stop.
// v0.4.2: dropped pubs are also EXCLUDED from candidacy, so the next Plan
// tour doesn't re-insert them (starred pubs stay mandatory — the star wins).
function pruneRouteToArea() {
  if (!state.area) return 0;
  const ring = state.area.type === 'polygon'
    ? state.area.points
    : circleToPolygon(state.area.center, state.area.radius);
  // v0.4.8 item 1: the start ROLE must not dangle — a start pub outside the
  // new area loses the role (the point is independent of routeIds, so this
  // check runs even when the route is empty).
  if (state.startPoint && state.startPoint.poiId) {
    const sp = pubById(state.startPoint.poiId);
    if (sp && !pointInPolygon(sp.lat, sp.lng, ring)) state.startPoint = null;
  }
  if (state.routeIds.length === 0) return 0;
  const outside = state.routeIds.filter((id) => {
    if (id === DINNER_ID) return false;
    const p = pubById(id);
    return p && !pointInPolygon(p.lat, p.lng, ring);
  });
  if (!outside.length) return 0;
  const drop = new Set(outside);
  state.routeIds = state.routeIds.filter((id) => !drop.has(id));
  for (const id of outside) {
    if (!isStarred(id) && !state.excludedIds.includes(id)) state.excludedIds.push(id);
  }
  if (state.dinner && state.dinner.poiId && drop.has(state.dinner.poiId)) {
    state.dinner = null;
  }
  return outside.length;
}

// ---- panel event delegation ---------------------------------------------

function onPanelClick(e) {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const { action, id, mode } = el.dataset;
  if (action !== 'clear-all') disarmClear(); // any other action cancels a pending clear
  switch (action) {
    case 'draw-poly': startDraw('polygon'); break;
    case 'draw-circle': startDraw('circle'); break;
    case 'clear-area': clearArea(); break;
    case 'cancel-draw': cancelDraw(); break;
    case 'finish-draw': finishPolygon(); break;
    case 'use-radius': confirmRadius(); break;
    case 'find': doFindPubs(); break;
    // v0.4.2: Add/✕ Remove edit CANDIDACY (the candidate pool), not the tour —
    // "Plan tour" selects the subset that fits. Removing also leaves the
    // current tour so the live view reflects it at once (store.excludePub).
    case 'add-pub': includePub(id); save(); render(); break;
    case 'remove-pub':
      // The dinner point is removable regardless of stars (spec v0.4): removing
      // it cancels the reservation. Other stops keep star protection (which
      // lives in store.excludePub: it refuses starred ids).
      if (isDinnerStopId(id)) removeDinner();
      else if (isStarred(id)) flashHint('Un-star to remove this stop first.');
      else excludePub(id);
      save();
      render();
      break;
    case 'toggle-star': toggleStar(id); save(); render(); break;
    case 'pick-start':
      pickStart = !pickStart;
      pickDinner = false;
      render();
      break;
    case 'clear-start':
      pickStart = false;
      clearStartPoint();
      save();
      render();
      break;
    case 'open-dinner':
      dinnerFormOpen = true; // no reservation yet: reveal the spot picker
      render();
      break;
    case 'pick-dinner':
      pickDinner = !pickDinner;
      pickStart = false;
      render();
      break;
    case 'dinner-time-mode':
      // v0.4.1: fixed reservation time vs free dinner within a user range.
      if (!state.dinner) break;
      state.dinner.timeMode = mode === 'range' ? 'range' : 'fixed';
      save();
      render();
      break;
    case 'remove-dinner':
      pickDinner = false;
      dinnerFormOpen = false;
      removeDinner();
      save();
      render();
      break;
    case 'snap': {
      const pub = pubById(id);
      if (pub) setPositionManual(pub.lat, pub.lng, pub.id);
      break;
    }
    // v0.4.8: "Use GPS" is gone from the box as a standing control — but a
    // snap STOPS the GPS watch, so this recovery (shown only while the
    // position is manual) is the only way back to GPS. Without it, one snap
    // would freeze the position forever and break auto check-in at every
    // later stop.
    case 'use-gps':
      state.manualPos = null;
      state.position = null;
      state.positionError = null;
      startWatch();
      save();
      render();
      break;
    // v0.4.10 item 4: the four-state crawl machine — ONE big button in the
    // green Current-location box moves the crawl: Start (crawl not begun) →
    // Travelling (the first leg's travel timer arms) → Arrived = check-in
    // (Drinking: stay opens, timer runs) → Hit the Road = check-out
    // (Travelling: stay logged, next leg armed) … Finish! at the LAST stop
    // (terminal). The stays are still checkInStop/checkOutStop (timers
    // unchanged); the phase is the machine's position. GPS auto check-in IS
    // the "Arrived" move and fires only while Travelling (gated in
    // shouldAutoCheckin). The old Check-in/Check-out/Arrived buttons are gone.
    case 'crawl-start': {
      const vm = computeOncrawl(state);
      const hop = vm.nextHop;
      if (!hop) { flashHint('Plan a tour first — there is no stop to crawl to yet.'); break; }
      // First leg: from the current location (or the start point) to stop 1.
      const from = state.position || startNode();
      const fromPub = state.manualPos && state.manualPos.snapId
        ? pubById(state.manualPos.snapId)
        : from && from.id === START_ID ? from : null;
      const leg = from ? legStats(from, hop, fromPub) : null;
      const min = leg && Number.isFinite(leg.min) && leg.min > 0 ? leg.min : null;
      if (crawlStart(state, hop.id, min, Date.now())) { save(); render(); }
      break;
    }
    case 'crawl-arrive': {
      const vm = computeOncrawl(state);
      const hop = vm.nextHop;
      if (!hop) { flashHint('Nowhere to arrive — every remaining stop is skipped.'); break; }
      // Arrived IS the check-in (stay opens, timer starts). The position is
      // NOT moved — GPS / snap / selection manage it (Navigate: geo link).
      if (crawlArrive(state, hop.id, Date.now())) { unvisitGuard = null; save(); render(); }
      break;
    }
    case 'crawl-hitroad': {
      // Leaving IS the check-out: the stay closes and is logged, the next
      // leg's travel timer + late alarm arm (leg time known → crow/road).
      const openId = state.checkIn ? state.checkIn.id : null;
      const from = openId ? pubById(openId) : null;
      const vm = computeOncrawl(state);
      const hop = vm.nextHop;
      const leg = from && hop ? legStats(from, hop, from) : null;
      const min = leg && Number.isFinite(leg.min) && leg.min > 0 ? leg.min : null;
      if (crawlHitRoad(state, hop ? hop.id : null, min, Date.now())) { save(); render(); }
      break;
    }
    case 'crawl-finish':
      // Finish! — ONE press, terminal (the paused v0.5 two-step arm stays
      // unbuilt). Closes an open stay so its duration is logged.
      if (crawlFinish(state, Date.now())) { save(); render(); }
      break;
    case 'select-pub':
      selectedPoiId = id; // "Route from here" dropdown: make it the selected point
      render();
      break;
    case 'clear-selection': selectedPoiId = null; render(); break;
    case 'basis':
      state.solveBasis = mode;
      markRouteStale(); // switching basis after solving means re-solve
      save();
      render();
      break;
    case 'units':
      state.units = mode === 'mi' ? 'mi' : 'km';
      save();
      render();
      break;
    case 'plan': doPlanTour(); break;
    case 'start-crawl': setMode('oncrawl'); break;
    case 'browse-prev': browseStops(-1); break;
    case 'browse-next': browseStops(1); break;
    case 'skip': skipPub(state, id); afterCrawlAction(); break;
    case 'force-next': moveToFront(id); save(); render(); break; // progression, not an edit
    case 'unskip': unskipPub(state, id); afterCrawlAction(); break;
    // v0.4.8 item 7: un-visit a previous stop (mistake correction) — it
    // leaves the log and returns to the route as not visited.
    // v0.4.8 item 7: un-visit a previous stop (mistake correction) — it
    // leaves the log and returns to the route as not visited. The guard
    // stops the auto check-in from instantly re-visiting the stop you are
    // still standing at (which would make the ✕ look broken).
    case 'unvisit': unvisitGuard = id; unvisit(state, id); save(); render(); break;
    case 'end-crawl': endCrawl(); break;
    case 'clear-all':
      if (!clearArmed) {
        clearArmed = true;
        clearTimeout(clearArmTimer);
        clearArmTimer = setTimeout(() => { clearArmed = false; clearArmTimer = null; render(); }, 10000);
        render();
      } else {
        disarmClear();
        doClearAll();
      }
      break;
  }
}

function afterCrawlAction() {
  save();
  render();
}

// v0.4.7: the ‹ › controls in the unified location box walk the selection
// through the numbered route (vm.stops order — the same order the header and
// the previous-stops list quote). With nothing selected they jump to the next
// stop; browsing is display-only (it moves the selection, never the route).
function browseStops(dir) {
  const stops = computeOncrawl(state).stops;
  if (!stops.length) return;
  const i = selectedPoiId ? stops.findIndex((s) => s.pub.id === selectedPoiId) : -1;
  let j;
  if (i < 0) {
    j = stops.findIndex((s) => s.next);
    if (j < 0) j = 0;
  } else {
    j = Math.min(stops.length - 1, Math.max(0, i + dir));
  }
  selectedPoiId = stops[j].pub.id;
  render();
}

// ---- planning (v0.4.2: the OP tour planner) ----------------------------------

// The planTour opts for the CURRENT settings: the budget [departure,
// finish-by], the dinner window (v0.4.1 shape — dinnerArrival/windowViolation
// reuse it) and the dwells. `matrix` (seconds, or null for crow) feeds both
// the cycle cost and the window check, so solve-time and display-time agree.
function planOptsFor(set, matrix) {
  const win = dinnerWindow();
  return {
    mandatory: set.mandatory,
    candidates: set.candidates,
    // v0.4.2: a reserved dinner is ALWAYS in the tour — the window (when set)
    // bounds its ARRIVAL; without one it is still mandatory, and its dwell
    // must be charged in the budget check (planTour's dinnerIndex).
    dinnerIndex: set.dinnerIdx >= 0 ? set.dinnerIdx : undefined,
    budget: { departureMin: departureMinutes(), endMin: endByMinutes() },
    dwellPerStop: state.dwellPerStop,
    dwellDinner: state.dinner ? state.dinner.dwellDinner : DEFAULT_DWELL_DINNER,
    window: win && set.dinnerIdx >= 0
      ? { ...win, dinnerIndex: set.dinnerIdx, matrix: matrix || undefined }
      : undefined,
    durationMatrix: matrix || undefined,
  };
}

// Write a plan result into the state: routeIds BECOMES the planned tour;
// lastPlan records the drops / infeasibility for the route card. A 'no-time'
// result (finish-by at/before the start) plans nothing — the current tour is
// kept and the card says why.
function applyPlan(set, result, basis) {
  if (result.reason === 'no-time') {
    lastPlan = { droppedIds: [], reason: 'no-time', violation: 0, feasible: false };
    return;
  }
  state.routeIds = result.order.slice(1).map((i) => set.nodes[i].id); // depot leads → drop it
  state.solveBasis = basis;
  state.routeSolved = true;
  lastPlan = {
    droppedIds: result.dropped.map((i) => set.nodes[i].id),
    reason: result.reason,
    violation: result.violation,
    feasible: result.feasible,
  };
}

// v0.4.10 item 1: Drive is the default kind of distance. ONE solver path for
// the Plan tour button AND Find's automatic plan: on the Drive basis, try the
// OSRM road matrix (cached per node-set; the depot joins it as an extra
// coordinate, over the 100-node cap it refuses → crow) and fall back to crow
// with a visible hint whenever it can't be fetched — planning never blocks on
// the network. Returns { result, basis }; result is null only when there is no
// resolvable start (the caller then does the degraded open path — v0.4.1: no
// depot, no budget, no selection).
async function solveSet(set) {
  let basis = state.solveBasis;
  let result = null;
  if (basis === 'drive' && startNode()) {
    const res = await getRoadMatrix(set.nodes);
    if (res.ok) {
      result = planTour(set.nodes, planOptsFor(set, res.durations));
    } else {
      console.info('OSRM fallback:', res.reason);
      basis = 'crow';
      matrixHint = 'road times unavailable — using crow';
    }
  }
  if (!result && startNode()) result = planTour(set.nodes, planOptsFor(set, null));
  return { result, basis };
}

// The only user-triggered plan. Crow: straight-line greedy insertion +
// windowed 2-opt, synchronous. Drive: OSRM road times (cached per node-set);
// ANY failure falls back to crow with a visible hint — planning never blocks
// on the network. With no resolvable start the route stays an open path
// (degraded mode — the start card says so).
async function doPlanTour() {
  const set = planningSet();
  if (set.nodes.length < 2 || solving) return;
  solving = true;
  matrixHint = null;
  render();
  const { result, basis } = await solveSet(set);
  solving = false;
  if (result) {
    applyPlan(set, result, basis);
  } else {
    // Degraded open path (v0.4.1): no depot, no budget, no selection.
    state.routeIds = planRoute(set.nodes).map((i) => set.nodes[i].id);
    state.solveBasis = basis;
    state.routeSolved = true;
    lastPlan = null;
  }
  // v0.4.9 item 1: the Find-pubs status line is re-queried after EVERY plan
  // attempt — a stale verdict never survives a new one (success → "tour
  // planned"; a failure → points at the tour card, v0.4.10).
  findMessage = planFindMessage(state.pois.length, state.routeIds.length, lastPlan);
  save();
  render();
}

// ---- area drawing --------------------------------------------------------

function startDraw(mode) {
  drawMode = mode;
  draftPoints = [];
  draftCenter = null;
  draftRadius = 500;
  setDraft(mode === 'polygon' ? { mode, points: [] } : { mode, center: null, radius: draftRadius });
  render();
}

function cancelDraw() {
  drawMode = null;
  draftPoints = [];
  draftCenter = null;
  clearDraft();
  render();
}

function clearArea() {
  state.area = null;
  save();
  cancelDraw();
}

function finishPolygon() {
  if (draftPoints.length < 3) return;
  const pts = draftPoints.map((p) => [p.lat, p.lng]);
  pts.push(pts[0].slice()); // close the ring for Overpass
  state.area = { type: 'polygon', points: pts };
  drawMode = null;
  clearDraft();
  fitArea(state.area);
  const dropped = pruneRouteToArea();
  save();
  render();
  if (dropped) {
    flashHint(`${dropped} stop${dropped === 1 ? '' : 's'} outside the new area — dropped from the route.`);
  }
}

function confirmRadius() {
  if (!draftCenter) return;
  state.area = { type: 'circle', center: draftCenter, radius: draftRadius };
  drawMode = null;
  clearDraft();
  fitArea(state.area);
  const dropped = pruneRouteToArea();
  save();
  render();
  if (dropped) {
    flashHint(`${dropped} stop${dropped === 1 ? '' : 's'} outside the new area — dropped from the route.`);
  }
}

// ---- pub lookup ----------------------------------------------------------

async function doFindPubs() {
  if (!state.area || loading) return;
  disarmClear();
  pubFilter = '';
  $('#pub-search').value = '';
  loading = true;
  findMessage = 'Searching for pubs…';
  render();
  try {
    const polygon = state.area.type === 'polygon'
      ? state.area.points
      : circleToPolygon(state.area.center, state.area.radius);
    const pois = await findPubs(polygon);
    state.pois = pois;
    // v0.4.2: Find fills the CANDIDATE POOL (everything found, minus the
    // role-locked pubs); the one automatic solve becomes an automatic PLAN
    // TOUR on the crow basis — the one-shot behaviour is unchanged.
    state.starredIds = [];
    state.excludedIds = [];
    state.visitedIds = [];
    state.skippedIds = [];
    state.routeSolved = false;
    matrixHint = null;
    selectedPoiId = null;
    lastPlan = null;
    // The dinner reservation survives Find when its stop survives: a POI dinner
    // must still be a known pub, else the reservation is dropped. A hand-picked
    // dinner point is independent of the pub set and joins as an extra node.
    if (state.dinner && state.dinner.poiId && !pois.some((p) => p.id === state.dinner.poiId)) {
      state.dinner = null;
    }
    // v0.4.8 item 1: a start that WAS a found pub leaves with its pub (a role
    // must not dangle at a removed pub). A hand-picked map-point start is
    // independent of the pub set — like a hand-picked dinner point, it stays.
    if (state.startPoint && state.startPoint.poiId
        && !pois.some((p) => p.id === state.startPoint.poiId)) {
      state.startPoint = null;
    }
    const set = planningSet();
    const hasStart = !!startNode();
    if (set.nodes.length >= 2 && hasStart) {
      // v0.4.10: the automatic plan uses the SAME drive-first solver as
      // "Plan tour" — drive is the default kind of distance, crow the
      // fallback (with a visible hint). The solve is async now: hold the
      // solving flag so "Plan tour" can't race it.
      solving = true;
      const { result, basis } = await solveSet(set);
      solving = false;
      if (result.reason === 'no-time') {
        // Degenerate budget (finish-by at/before the start): no auto-plan —
        // the route card explains it when Plan tour is pressed.
        state.routeSolved = false;
      } else {
        applyPlan(set, result, basis);
      }
    } else {
      state.routeIds = planRoute(set.nodes).map((i) => set.nodes[i].id); // degraded open path
      state.routeSolved = true;
    }
    loading = false;
    // v0.4.9 item 1: the SAME message source as doPlanTour — whatever the
    // auto-plan just produced, the status line quotes it (never a stale one).
    findMessage = planFindMessage(pois.length, state.routeIds.length, lastPlan);
    if (pois.length) fitPubs(pois);
    save();
  } catch (err) {
    loading = false;
    solving = false; // the auto-plan's solve flag must not stick after a failure
    findMessage = `Lookup failed: ${err.message}. Try again.`;
  }
  render();
}

// ---- crawl lifecycle -----------------------------------------------------

function endCrawl() {
  state.visitedIds = [];
  state.skippedIds = [];
  state.crawlPhase = 'start'; // v0.4.10: ending the crawl resets the machine —
  // a new crawl begins at Start (Clear all resets it too).
  selectedPoiId = null;
  state.mode = 'planner';
  stopWatch();
  state.position = null;
  removeLocateControl(locateControl);
  locateControl = null;
  save();
  render();
}

function disarmClear() {
  clearArmed = false;
  if (clearArmTimer != null) {
    clearTimeout(clearArmTimer);
    clearArmTimer = null;
  }
}

// Wipe everything — area, pub list, route, crawl progress — and start over.
function doClearAll() {
  clearAll(); // store: reset state + drop the persisted copy
  drawMode = null;
  draftPoints = [];
  draftCenter = null;
  pubFilter = '';
  $('#pub-search').value = '';
  findMessage = '';
  loading = false;
  solving = false;
  matrixHint = null;
  selectedPoiId = null;
  lastPlan = null;
  pickStart = false;
  pickDinner = false;
  dinnerFormOpen = false;
  crawlStartMinutes = nowMinutes();
  markerKey = '';
  stopWatch();
  removeLocateControl(locateControl);
  locateControl = null;
  clearDraft();
  showArea(null);
  renderPois([]);
  renderRoute([]);
  renderPosition(null);
  render();
}

// ---- rendering -----------------------------------------------------------

function render() {
  const planner = state.mode === 'planner';
  // The area layer is cheap to rebuild and stays in sync with mode/draft state:
  // drag handles only exist while planning and not mid-draw.
  showArea(state.area, { editable: planner && !drawMode });
  $('#mode-planner').classList.toggle('active', planner);
  $('#mode-oncrawl').classList.toggle('active', !planner);
  $('#planner-view').hidden = !planner;
  $('#oncrawl-view').hidden = planner;
  if (planner) renderPlanner();
  else renderOncrawl();
}

function renderPlanner() {
  // area card
  const status = $('#area-status');
  const drawControls = $('#draw-controls');
  const radiusControls = $('#radius-controls');
  if (drawMode === 'polygon') {
    status.textContent = `Tap the map to add corners (${draftPoints.length} so far).`;
    drawControls.hidden = false;
    radiusControls.hidden = true;
    $('#btn-finish-draw').disabled = draftPoints.length < 3;
    $('#btn-finish-draw').textContent = `Finish (${draftPoints.length})`;
  } else if (drawMode === 'circle') {
    status.textContent = draftCenter
      ? 'Tap again to move the centre, or set the radius below.'
      : 'Tap the map to place the centre of your radius.';
    drawControls.hidden = true;
    radiusControls.hidden = false;
    $('#radius-slider').value = draftRadius;
    $('#radius-label').textContent = formatRadius(draftRadius);
    $('#btn-use-radius').disabled = !draftCenter;
  } else {
    drawControls.hidden = true;
    radiusControls.hidden = true;
    status.textContent = state.area
      ? (state.area.type === 'polygon' ? 'Polygon area selected.' : `Radius area selected (${formatRadius(state.area.radius)}).`)
      : 'No area yet — draw a polygon or pick a radius.';
  }
  $('#btn-find').disabled = !state.area || loading;
  $('#btn-clear-area').disabled = !state.area && !drawMode;

  // pub dropdown — the full raw list of found POIs; removed pubs stay here
  const dd = $('#pub-dropdown');
  dd.hidden = loading || !state.pois.length;
  $('#pub-dropdown-summary').textContent = `All found pubs (${state.pois.length})`;
  $('#pub-count').textContent = state.pois.length ? `${state.pois.length} found` : '';
  $('#find-message').textContent = loading
    ? 'Searching Overpass…'
    : (!state.pois.length && findMessage ? findMessage : '');
  const shown = filteredPubs();
  const q = pubFilter.trim();
  const list = $('#pub-list');
  if (loading) {
    list.innerHTML = '<div class="hint">Searching Overpass…</div>';
  } else if (!state.pois.length) {
    list.innerHTML = '';
  } else {
    const head = q
      ? `<div class="hint">${shown.length
          ? `Showing ${shown.length} of ${state.pois.length}`
          : `No pubs match &ldquo;${esc(pubFilter.trim())}&rdquo;`}</div>`
      : '';
    list.innerHTML = head + shown.map(pubRow).join('');
  }

  // clear-all button: two-step arm/confirm
  const clearBtn = $('#btn-clear-all');
  clearBtn.disabled = loading || (!clearArmed && !state.area && !state.pois.length);
  clearBtn.textContent = clearArmed ? 'Tap again to clear everything' : 'Clear all';
  clearBtn.classList.toggle('armed', clearArmed);

  // start + dinner reservation cards
  renderStartCard();
  renderDinnerCard();

  // route card
  const route = routeStops();
  $('#btn-start-crawl').disabled = route.length === 0;
  renderRouteSummary(route);
  renderRouteList(route);
  renderPlanControls();
  renderPlanReport();

  // map markers — ALL found POIs; out-of-tour stay dimmed
  const routeIds = route.map((p) => p.id);
  const dinnerId = state.dinner ? (state.dinner.poiId || DINNER_ID) : null;
  const startId = startPoiId();
  // startId/dinnerId in the key: the popup's active role buttons must refresh
  // when a role is set or cleared (v0.4.3).
  const key = `planner|${routeIds.join(',')}|${state.starredIds.join(',')}|${state.pois.length}|${dinnerId || ''}|${startId || ''}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      routeIds,
      starredIds: state.starredIds,
      dinnerId,
      startId,
      onRoleAction: popupRoleAction,
      onClick: (pub) => {
        // Marker click toggles CANDIDACY (v0.4.2 OP planner): tap a candidate
        // to exclude it from the next Plan tour, tap an excluded pub to
        // re-include it. Starred stops are protected; the dinner stop is
        // managed from its card — no toggle here.
        if (isDinnerStopId(pub.id)) return;
        if (state.excludedIds.includes(pub.id)) {
          includePub(pub.id);
        } else if (isStarred(pub.id)) {
          flashHint('Un-star to exclude this pub.');
        } else if (!excludePub(pub.id)) {
          // Pool exclusion (v0.4.1): the start pub serves its role only.
          if (isRoleLocked(pub.id)) flashHint('That pub is the start point — one pub, one role.');
        }
        save();
        render();
      },
    });
    markerKey = key;
  }
  const start = startNode();
  // v0.4.2: NO route lines until the tour is planned — "the route between the
  // points should not be drawn until I press optimise". Markers stay; only the
  // connecting path waits for Plan tour (or the one-shot plan after Find).
  if (state.routeSolved) renderRoute(route, { start }); // circuit closes at the depot
  else renderRoute([]);
  renderSpecial(start, state.dinner && !state.dinner.poiId ? state.dinner.point : null);
  renderSelection(null); // no selection in the planner — clear any leftover ring/lines
}

function pubRow(pub) {
  // v0.4.2: the dropdown's Add/✕ verbs edit CANDIDACY (the candidate pool),
  // not tour membership — "Plan tour" selects the subset that fits.
  const excluded = state.excludedIds.includes(pub.id);
  const starred = isStarred(pub.id);
  const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
  const hours = pub.openingHours ? `<span class="hrs">${esc(pub.openingHours)}</span>` : '';
  // Pool exclusion (v0.4.1): a found pub serving as the START leaves the
  // visitable pool — no Add button until the role is removed. (The dinner pub
  // stays in the route as the dinner stop, so it keeps its Remove button —
  // which cancels the reservation.)
  if (startPoiId() === pub.id) {
    return `<div class="pub-row">
      <span class="pub-name">${starred ? '<span class="star-ic" title="Must visit">★</span> ' : ''}${name}</span>
      <span class="badge" title="This pub is the start point — it leaves the visitable pool until you reset the start">start</span>
      ${hours}
    </div>`;
  }
  return `<div class="pub-row">
    <span class="pub-name">${starred ? '<span class="star-ic" title="Must visit">★</span> ' : ''}${name}</span>
    <span class="badge">${pub.amenity === 'bar' ? 'bar' : 'pub'}</span>
    ${hours}
    ${excluded
      ? `<button class="btn tiny" type="button" data-action="add-pub" data-id="${esc(pub.id)}" title="Re-include as a candidate for the next Plan tour">Add</button>`
      : `<button class="btn tiny danger" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Exclude from the next Plan tour"'} aria-label="Exclude from candidacy">✕ Remove</button>`}
  </div>`;
}

function starBtn(pub) {
  const on = isStarred(pub.id);
  return `<button class="btn tiny star-btn${on ? ' on' : ''}" type="button" data-action="toggle-star" data-id="${esc(pub.id)}" aria-label="${on ? 'Un-star' : 'Star'} — must visit" title="${on ? 'Must visit — un-star to allow removal' : 'Mark as must visit'}">${on ? '★' : '☆'}</button>`;
}

function renderPlanControls() {
  document.querySelectorAll('[data-action="basis"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.solveBasis);
  });
  document.querySelectorAll('[data-action="units"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.units);
  });
  const btn = $('#btn-plan');
  const { nodes } = planningSet();
  const stale = !state.routeSolved && nodes.length >= 2;
  btn.disabled = solving || nodes.length < 2;
  btn.textContent = solving ? 'Planning…' : 'Plan tour';
  btn.classList.toggle('cta', stale); // stale plan: Plan tour is the primary CTA
  const hint = $('#plan-hint');
  if (matrixHint) {
    hint.textContent = matrixHint;
    hint.hidden = false;
  } else if (stale && state.routeIds.length > 0) {
    // v0.4.8 item 2: a planning edit (star, exclude, …) since the last Plan
    // tour — the old tour stays on screen; say so plainly. No auto-replan:
    // the route stays gated on "Plan tour".
    hint.textContent = 'Plan changed — press Plan tour to re-apply.';
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

// The plan report (v0.4.2): what the last Plan tour dropped and why, or why
// the plan is INFEASIBLE — the OP planner may DROP non-mandatory candidates
// that don't fit the [start, finish-by] budget; mandatory (starred + dinner)
// are never dropped, they make the plan infeasible instead.
function renderPlanReport() {
  const el = $('#plan-report');
  if (!el) return;
  if (!lastPlan) { el.innerHTML = ''; el.hidden = true; return; }
  el.hidden = false;
  const endLabel = formatClock(endByMinutes());
  let html = '';
  if (lastPlan.reason === 'no-time') {
    html += `<div class="sim-bad">INFEASIBLE — the finish-by time (${endLabel}) is at or before the start. Set a later finish-by (or an earlier start) and plan again.</div>`;
  } else if (lastPlan.reason === 'mandatory-overflow') {
    html += `<div class="sim-bad">INFEASIBLE — even the must-visits alone (starred pubs + dinner) don't fit before ${endLabel}. Un-star some stops, shorten the dwells, or finish later. The tour shown is the best attempt.</div>`;
  } else if (lastPlan.reason === 'window') {
    const win = dinnerWindow();
    const v = lastPlan.violation;
    // Which bound broke: the planned tour's projected dinner arrival
    // (simulateCurrent runs the forward sim on the current routeIds order).
    const res = simulateCurrent();
    const arr = res ? res.sim.dinnerArrivalMin : null;
    const side = win && arr != null
      ? (arr < win.earliestMin ? ' EARLY' : arr > win.latestMin ? ' LATE' : '')
      : '';
    html += `<div class="sim-bad">INFEASIBLE — no tour of the candidates fits the budget AND lands dinner inside its window${win ? ` (${formatClock(win.earliestMin)}–${formatClock(win.latestMin)})` : ''}${side ? `: the best tour arrives ${formatTime(v)} ${side}` : ''}. Move the dinner reservation, widen the window, or plan again with more time.</div>`;
  }
  if (lastPlan.droppedIds.length) {
    const names = lastPlan.droppedIds
      .map((id) => pubById(id))
      .filter(Boolean)
      .map((p) => esc(p.name || `Unnamed ${p.amenity || 'pub'}`));
    if (names.length) {
      html += `<details class="plan-drops">
        <summary>Dropped ${names.length} pub${names.length === 1 ? '' : 's'} — didn't fit before ${endLabel}</summary>
        <div class="hint">They stay candidates — plan again with a later finish-by or shorter dwells to fit more. ${names.join(' · ')}</div>
      </details>`;
    }
  }
  // v0.4.9 item 1: a clean success leaves nothing to report — hide the box
  // instead of leaving an empty (or stale-looking) one behind.
  el.innerHTML = html;
  el.hidden = !html;
}

function renderRouteSummary(route) {
  const el = $('#route-summary');
  if (route.length === 0) {
    el.innerHTML = state.pois.length
      ? '<span class="hint">No tour yet — press <strong>Plan tour</strong> to pick the pubs that fit your night.</span>'
      : '<span class="hint">Find pubs (or tap markers) to build the candidate pool, then press <strong>Plan tour</strong>.</span>';
    $('#matrix-attr').hidden = true;
    return;
  }
  if (!state.routeSolved) {
    el.innerHTML = `<strong>${route.length} ${route.length === 1 ? 'stop' : 'stops'}</strong> · <span class="stale-tag">not planned</span>`;
    $('#matrix-attr').hidden = true;
    return;
  }
  const s = routeStats(route);
  el.innerHTML = `<strong>${route.length} ${route.length === 1 ? 'stop' : 'stops'}</strong> · ${formatDistance(s.km, state.units)} · ${formatTime(s.min)} <span class="hint">${s.label}</span>`;
  $('#matrix-attr').hidden = !s.road;
}

function renderRouteList(route) {
  const el = $('#route-list');
  if (route.length === 0) { el.innerHTML = ''; return; }
  // v0.4.2: no manual ↑/↓ — the OP planner owns the order ("Plan tour").
  // ✕ excludes the pub from candidacy (and from this tour); ★ marks a
  // must-visit (mandatory in every plan). S and F are the SAME point (the
  // depot): the circuit starts and ends there, so both endpoints appear in
  // the list — pubs keep the stop numbering (1..n), S/F are the endpoints.
  const start = startNode();
  let html = '';
  if (start) {
    const startPub = startPoiId() ? pubById(startPoiId()) : null;
    const sName = startPub
      ? esc(startPub.name || 'Unnamed pub')
      : state.startPoint ? 'Your start point' : 'Your location';
    html += `<div class="route-row route-endpoint">
      <span class="route-num endpoint-s">S</span>
      <span class="route-name">${sName}</span>
      <span class="route-leg hint">start &amp; finish — same point</span>
    </div>`;
  }
  let prev = start;
  html += route.map((pub, i) => {
    // v0.4.10 item 1: legs follow the ACTIVE basis — road distance from the
    // cached OSRM matrix when Drive has one, else the basis's straight-line
    // estimate (legStats; the card's summary line above quotes the basis).
    const leg = prev ? formatDistance(legStats(prev, pub, prev).km, state.units) : '';
    prev = pub;
    const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
    const starred = isStarred(pub.id);
    return `<div class="route-row">
      <span class="route-num">${i + 1}</span>
      ${starBtn(pub)}
      <span class="route-name">${name}</span>
      <span class="route-leg">${leg}</span>
      <span class="route-btns">
        <button class="btn tiny" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Exclude — stays a candidate in the dropdown"'} aria-label="Exclude from the tour">✕</button>
      </span>
    </div>`;
  }).join('');
  if (start) {
    const backLeg = route.length
      ? formatDistance(legStats(route[route.length - 1], start, route[route.length - 1]).km, state.units)
      : '';
    html += `<div class="route-row route-endpoint">
      <span class="route-num endpoint-s">F</span>
      <span class="route-name">Finish — back at the start</span>
      <span class="route-leg">${backLeg}</span>
    </div>`;
  }
  el.innerHTML = html;
}

// ---- start point + dinner reservation cards (v0.4) -------------------------

function renderStartCard() {
  // Static shells live in index.html; this fills them (inputs survive
  // re-renders, so an open dropdown / mid-typed time is not clobbered).
  const explicit = !!state.startPoint;
  const resolved = startNode();
  const where = explicit
    ? (startPoiId()
      ? 'A found pub is the start — the route starts and ends there, and the pub leaves the visitable pool until you reset.'
      : 'Pinned on the map — the route starts and ends here.')
    : resolved
      ? 'Following your current location.'
      : 'No location yet — share your location or set the start on the map. Until then the route stays an open path (no return leg).';
  $('#start-where').textContent = where;
  $('#start-pick-hint').hidden = !pickStart;

  // Start-from-pub picker (v0.4.1): the found pubs. Role-locked dinner pub is
  // offered but refused on change (one pub, one role) with a visible reason.
  const sel = $('#start-poi');
  const key = state.pois.map((p) => p.id).join(',') + '|' + (startPoiId() || '@none');
  if (sel.dataset.key !== key) {
    sel.innerHTML =
      (!explicit ? '<option value="" selected>— follow my current location —</option>'
        : startPoiId() ? ''
        : '<option value="" selected>— map point / current location —</option>') +
      state.pois
        .map((p) => `<option value="${esc(p.id)}"${startPoiId() === p.id ? ' selected' : ''}>${esc(p.name || 'Unnamed pub')}</option>`)
        .join('');
    sel.dataset.key = key;
  }
  const pickBtn = $('#btn-pick-start');
  pickBtn.classList.toggle('primary', pickStart);
  pickBtn.textContent = pickStart ? 'Cancel' : (explicit ? 'Move start on map' : 'Set start on map');
  $('#btn-clear-start').hidden = !explicit;

  const plan = state.startPlan || { targetTime: null, dwell: DEFAULT_DWELL_START };
  setInput($('#start-target-time'), plan.targetTime || formatClock(crawlStartMinutes));
  setInput($('#end-time'), state.endTime || '00:00');
  setInput($('#start-dwell-slider'), String(plan.dwell));
  setInput($('#start-dwell-num'), String(plan.dwell));
  // v0.4.9 item 2: the "Per stop" input lives at the bottom of this card —
  // THE per-stop dwell (the plan's budget dwell AND the check-in countdown).
  setInput($('#dwell-stop-slider'), String(state.dwellPerStop));
  setInput($('#dwell-stop-num'), String(state.dwellPerStop));

  // Departure preview: target + dwell (the simulation departs then); the
  // finish-by shows the wrapped absolute bound the tour must beat.
  const hint = $('#start-sim-hint');
  const dep = departureMinutes();
  hint.textContent = (plan.targetTime
    ? `Departs at ${formatClock(dep)} (start by ${plan.targetTime}${plan.dwell ? ` + ${formatTime(plan.dwell)} at the start` : ''}).`
    : 'No start time set — the crawl departs "now" (the time you loaded the page).')
    + ` You must leave the last pub by ${formatClock(endByMinutes())} (the walk home isn't timed).`;
}

// Only touch an input when it isn't focused — re-renders fire on every GPS
// tick and must not clobber a time the user is mid-way through typing.
function setInput(el, value) {
  if (document.activeElement !== el && el.value !== value) el.value = value;
}

function renderDinnerCard() {
  const d = state.dinner;
  // Three states: no reservation (collapsed note), picker revealed but no
  // reservation yet ("Set dinner reservation…" pressed), and a live reservation.
  const open = !!d || dinnerFormOpen;
  $('#dinner-none').hidden = open;
  $('#dinner-form').hidden = !open;
  $('#dinner-details').hidden = !d;
  if (!open) return;

  // Spot picker: the found pubs (plus a note when it's a hand-picked point).
  // Rebuilt only when the option set actually changes, so an open dropdown
  // survives unrelated re-renders.
  const sel = $('#dinner-poi');
  const key = state.pois.map((p) => p.id).join(',') + '|' + (d ? (d.poiId || '@point') : '@none');
  if (sel.dataset.key !== key) {
    sel.innerHTML =
      (!d ? '<option value="" selected>— choose a pub —</option>'
        : d.poiId ? ''
        : '<option value="" selected>— hand-picked map point —</option>') +
      state.pois
        .map((p) => `<option value="${esc(p.id)}"${d && p.id === d.poiId ? ' selected' : ''}>${esc(p.name || 'Unnamed pub')}</option>`)
        .join('');
    sel.dataset.key = key;
  }
  const pickBtn = $('#btn-pick-dinner');
  pickBtn.classList.toggle('primary', pickDinner);
  pickBtn.textContent = pickDinner ? 'Cancel'
    : !d ? 'Place on map'
    : !d.poiId ? 'Move point on map'
    : 'Use a map point instead';
  $('#dinner-point-hint').textContent = pickDinner
    ? 'Tap the map to place (or move) the dinner point…'
    : !d
      ? 'Choose your dinner spot first — pick a found pub above, or place a point on the map. Once you do, the reservation time and dwell controls appear here.'
      : d.poiId
        ? ''
        : `Dinner point at ${d.point.lat.toFixed(4)}, ${d.point.lng.toFixed(4)} — not a pub; it joins the route as the dinner stop.`;
  if (!d) return; // picker-only state: nothing else to fill in yet

  // Time mode (v0.4.1): fixed reservation time vs free dinner within a range.
  const range = d.timeMode === 'range';
  document.querySelectorAll('[data-action="dinner-time-mode"]').forEach((b) => {
    b.classList.toggle('active', (b.dataset.mode === 'range') === range);
  });
  $('#dinner-fixed-time').hidden = range;
  $('#dinner-range-time').hidden = !range;
  setInput($('#dinner-target-time'), d.targetTime || '');
  setInput($('#dinner-range-start'), d.rangeStart || '');
  setInput($('#dinner-range-end'), d.rangeEnd || '');
  const win = dinnerWindow();
  $('#dinner-time-hint').textContent = range
    ? (win
      ? 'The optimiser picks the order and dinner’s position to land inside the window at minimum route cost. The chosen time becomes your reservation.'
      : 'Set both bounds (earliest no later than latest) to enable the window.')
    : (d.targetTime
      ? 'Hard window: dinner must arrive within 30 min of the reservation. Plan tour checks it.'
      : 'Set a reservation time to enable the window (arrival within 30 min of it, never later).');

  // v0.4.9 item 2: the "Per stop" dwell input moved to the start card — the
  // dinner card keeps only the dinner dwell.
  setInput($('#dwell-dinner-slider'), String(d.dwellDinner));
  setInput($('#dwell-dinner-num'), String(d.dwellDinner));

  // The forward simulation: projected dinner arrival vs the window.
  const out = $('#dinner-sim');
  const res = simulateCurrent();
  if (!res) {
    out.innerHTML = '<div class="hint">Add more stops (or a start point) to simulate the night.</div>';
    return;
  }
  const { sim, road } = res;
  const total = sim.totalTravelMin + sim.totalDwellMin;
  let html = `<div class="sim-grid">
    <div><span class="hint">Depart start</span><strong>${formatClock(departureMinutes())}</strong></div>
    <div><span class="hint">Dinner arrival</span><strong>${sim.dinnerArrivalMin != null ? formatClock(sim.dinnerArrivalMin) : '—'}</strong></div>
    ${!range && d.targetTime ? `<div><span class="hint">Reservation</span><strong>${esc(d.targetTime)}</strong></div>` : ''}
    ${range && win && sim.dinnerArrivalMin != null ? `<div><span class="hint">Effective reservation</span><strong>${formatClock(sim.dinnerArrivalMin)}</strong></div>` : ''}
    <div><span class="hint">Leave last pub</span><strong>${formatClock(sim.lastDepartMin)}</strong></div>
    <div><span class="hint">Back at start</span><strong>${formatClock(sim.endMin)}</strong></div>
  </div>`;
  if (win && sim.dinnerArrivalMin != null) {
    const arr = sim.dinnerArrivalMin;
    // v0.4.10: the dinner card PROJECTS (never verdicts). The INFEASIBLE
    // verdict belongs to the plan attempt and lives ONLY at the top of the
    // Tour card — a live projection must not cry INFEASIBLE before any plan
    // has run (or after a reload).
    if (arr < win.earliestMin) {
      html += `<div class="hint warn">Projection: about ${formatTime(win.earliestMin - arr)} EARLY for the window (earliest ${formatClock(win.earliestMin)}) — Plan tour checks the window.</div>`;
    } else if (arr > win.latestMin) {
      html += `<div class="hint warn">Projection: about ${formatTime(arr - win.latestMin)} LATE for the window (latest ${formatClock(win.latestMin)}) — Plan tour checks the window.</div>`;
    } else if (range) {
      html += `<div class="sim-ok">Feasible — dinner lands at ${formatClock(arr)}, inside your window (${d.rangeStart}–${d.rangeEnd}). Solve to let the optimiser lock this in at minimum route cost.</div>`;
    } else {
      html += `<div class="sim-ok">On time — about ${formatTime(sim.slackMin)} to spare before the reservation.</div>`;
    }
  } else if (!range && !d.targetTime) {
    html += '<div class="hint">No reservation time set — set one to check the window.</div>';
  }
  // v0.4.2: the budget ends at the LAST PUB — departure from the last stop
  // (arrival + its dwell) must beat the finish-by bound. The walk home is
  // untimed ("it doesn't matter how long it takes me to get home"), so the
  // check is on lastDepartMin, not endMin.
  const endBy = endByMinutes();
  if (sim.lastDepartMin > endBy) {
    html += `<div class="hint warn">Projection: you'd leave the last pub at ${formatClock(sim.lastDepartMin)}, after your finish-by (${formatClock(endBy)}) — Plan tour will drop what doesn't fit.</div>`;
  }
  html += `<div class="hint">Travel ${formatTime(sim.totalTravelMin)} + dwell ${formatTime(sim.totalDwellMin)} = <strong>${formatTime(total)}</strong> total · ${road ? 'OSRM road times' : 'straight-line crow estimates'}${sim.fallbackLegs ? ` · ${sim.fallbackLegs} leg${sim.fallbackLegs === 1 ? '' : 's'} fell back to straight-line` : ''}</div>`;
  out.innerHTML = html;
}

/**
 * Live dinner status for the on-crawl pane (v0.4.2): are we running late or
 * too early for dinner, and by how much? The ETA comes from the timeline the
 * pane already has: with a position, walk the REMAINING stops from where we
 * are (each stop before dinner adds its dwell); without one, fall back to the
 * planned timeline (simulateCurrent). Mode 1 compares against the hard window
 * [T−30, T]; mode 2 against the optimiser's picked time (when the plan knows
 * it) and the user's range. Returns null when there is nothing to say.
 */
function dinnerLiveStatus(vm) {
  const d = state.dinner;
  if (!d) return null;
  const dinnerId = d.poiId || DINNER_ID;
  if (state.visitedIds.includes(dinnerId)) return { visited: true };
  if (!state.routeIds.includes(dinnerId)) return null; // dinner left the route
  const win = dinnerWindow();
  if (!win) return null; // no usable window → nothing to be late/early for
  let etaMin = null;
  if (state.position) {
    // ETA from NOW along the remaining route, stopping AT dinner's arrival.
    const snapPub = state.position.manual && state.manualPos && state.manualPos.snapId
      ? pubById(state.manualPos.snapId)
      : null;
    let t = nowMinutes();
    let prev = state.position;
    let prevPub = snapPub;
    for (const p of vm.routePubs) {
      t += legStats(prev, p, prevPub).min;
      if (p.id === dinnerId) { etaMin = t; break; }
      t += state.dwellPerStop;
      prev = p;
      prevPub = pubById(p.id) || null; // a hand-picked dinner point is not a POI
    }
  } else {
    const res = simulateCurrent();
    if (res && res.sim.dinnerArrivalMin != null) etaMin = res.sim.dinnerArrivalMin;
  }
  if (etaMin == null) return null; // dinner not reachable on the remaining route
  // Mode 2: the LATE bound is the optimiser's picked time when the plan knows
  // one inside the range; else the range end. The EARLY bound is always the
  // window's earliest (range start / T−30).
  let lateRef = win.latestMin;
  if (d.timeMode === 'range') {
    const res = simulateCurrent();
    const pick = res ? res.sim.dinnerArrivalMin : null;
    if (pick != null && pick >= win.earliestMin && pick <= win.latestMin) lateRef = pick;
  }
  return { ...dinnerSlack(etaMin, win.earliestMin, lateRef), etaMin, win };
}

function renderDinnerStatus(vm) {
  const el = $('#dinner-status');
  const info = dinnerLiveStatus(vm);
  if (!info) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  if (info.visited) { el.innerHTML = '<div class="sim-ok">Dinner — visited ✓</div>'; return; }
  const eta = `Dinner ${formatClock(info.etaMin)}`;
  if (info.status === 'late') {
    el.innerHTML = `<div class="sim-bad">${eta} — ${formatTime(info.minutes)} late</div>`;
  } else if (info.status === 'early') {
    el.innerHTML = `<div class="sim-warn">Too early — window opens ${formatClock(info.win.earliestMin)} · ${eta} is ${formatTime(info.minutes)} early</div>`;
  } else {
    el.innerHTML = `<div class="sim-ok">${eta} — on track, ${formatTime(info.minutes)} to spare</div>`;
  }
}

function renderOncrawl() {
  // v0.4.9 item 3: the drop suggestion may quote road times when the Drive
  // basis has a cached matrix for the remaining stops (see suggestionMatrixFor).
  const vm = computeOncrawl(state, { durationsFor: suggestionMatrixFor });

  // v0.4.8 item 5 / v0.4.10 item 4: GPS auto check-in (setting, default ON) —
  // within ~40 m of the next stop the machine's "Arrived" move fires: the
  // stay opens, the timer starts, the stop is marked visited (numbering
  // unchanged). It only fires while the crawl is Travelling (gated in
  // shouldAutoCheckin — never before Start, never while Drinking/Done).
  // Setting OFF → the manual big button only.
  // unvisitGuard: a just-unvisited stop is NOT auto re-checked-in while you
  // still stand at it (the ✕ would look broken); the guard lifts once the
  // position moves away, and an explicit Arrived clears it outright.
  if (unvisitGuard) {
    const gPub = pubById(unvisitGuard);
    if (!gPub || !state.position || haversine(state.position, gPub) >= 0.04) {
      unvisitGuard = null;
    }
  }
  if (shouldAutoCheckin(state, vm) && vm.nextHop.id !== unvisitGuard) {
    crawlArrive(state, vm.nextHop.id, Date.now());
    save();
    return render(); // recompute with the open stay
  }

  // Display numbering re-roots at the selected pub (bug A): the selected pub
  // becomes stop 1 ("from here"), later stops count up, and earlier ones wrap
  // to the end (the route is a circuit). DISPLAY ONLY — the journey itself is
  // never reordered by selecting; that's what "Go next" is for.
  const displayRoute = routeOrderFrom(vm.routePubs, selectedPoiId);

  // Route box: progress + remaining distance/time + basis note. Always visible
  // and position-independent (the crawl reads routeIds, not your fix).
  // v0.4.6: the header quotes the NUMBERED next stop (the route list below,
  // vm.stops) so "Stop x of n" matches the highlighted row even when a skip
  // or "Go next" makes visitedCount+1 drift from the list's numbering.
  const nextStop = vm.stops.find((s) => s.next);
  const stopNo = nextStop ? nextStop.num : Math.min(vm.visitedCount + 1, vm.totalCount);
  $('#crawl-progress').textContent = vm.done
    ? (vm.totalCount ? `${vm.totalCount} of ${vm.totalCount} stops done` : 'No stops left')
    : `Stop ${stopNo} of ${vm.totalCount} · ${vm.routePubs.length} to go`;

  const stats = $('#crawl-stats');
  let roadUsed = false;
  if (vm.done) {
    stats.innerHTML = vm.totalCount
      ? '<span class="hint">That’s the last one — crawl complete! 🍻</span>'
      : '<span class="hint">No stops in this route yet — add pubs in Plan mode.</span>';
  } else {
    // "To go" = the rest of the circuit: first remaining stop → … → depot.
    // The leg from your position to the first stop is the next-stop box's job.
    // Follows the ACTIVE basis: road times from cache when solved with Drive.
    const s = routeStats(vm.routePubs, { fromDepot: false });
    roadUsed = s.road;
    stats.innerHTML = `<strong>${formatDistance(s.km, state.units)}</strong> to go · ${formatTime(s.min)} <span class="hint">${s.label}</span>`;
  }
  $('#crawl-attr').hidden = !roadUsed;

  // v0.4.8: previous stops = the stops the crawl has ACTUALLY visited (the
  // vm.stops done flag), in crawl order — not the planned route. Each row
  // carries its logged stay duration (check-out − check-in; entries without
  // timestamps show no time) and a ✕ that UN-VISITS it (mistake correction:
  // back in the route as not visited, log entry dropped). Skipped stops are
  // not "previous" (they live in the skipped card).
  const stayOf = (id) => {
    for (let i = state.visitLog.length - 1; i >= 0; i--) {
      if (state.visitLog[i].id === id) return state.visitLog[i];
    }
    return null;
  };
  const prev = vm.stops.filter((s) => s.done);
  // v0.4.9 item 4: between consecutive visited stops, show the MEASURED travel
  // time (next check-in − previous check-out) when both timestamps exist; no
  // separator when either is missing (an open stay, a legacy visit) — never a
  // guess. Pure helper travelBetweenLog keeps this honest.
  const travelSep = (a, b) => {
    const min = travelBetweenLog(state, a.pub.id, b.pub.id);
    if (min == null) return '';
    return `<div class="travel-sep" title="Measured travel between these stops">🚶 ${formatTime(min)} between</div>`;
  };
  $('#prev-list').innerHTML = prev.length
    ? prev.map((s, i) => {
        const stay = stayOf(s.pub.id);
        const dur = stay
          ? `<span class="stop-dur" title="Time at this stop">${formatTime((stay.out - stay.in) / 60000)}</span>`
          : '';
        return `
    ${i > 0 ? travelSep(prev[i - 1], s) : ''}
    <div class="route-row crawl-stop done">
      <span class="route-num muted">${s.num}</span>
      ${s.dinner ? '<span class="d-badge" title="Dinner reservation">D</span>' : ''}
      <span class="route-name">${esc(s.pub.name || 'unnamed')}</span>
      ${dur}
      <span class="stop-tag">✓</span>
      <button class="btn tiny ghost" type="button" data-action="unvisit" data-id="${esc(s.pub.id)}" title="Undo this visit — back to the route as not visited">✕</button>
    </div>`;
      }).join('')
    : '<div class="hint">No stops visited yet — check in at one from the location box.</div>';

  // v0.4.8 item 2: a planning edit since the last Plan tour (star, exclude,
  // …) leaves the old tour on screen — say so; the route stays gated on
  // "Plan tour" (no auto-replan).
  const staleHint = $('#crawl-stale-hint');
  const crawlStale = !state.routeSolved && state.routeIds.length > 0;
  staleHint.hidden = !crawlStale;
  if (crawlStale) staleHint.textContent = 'Plan changed — press Plan tour (Plan mode) to re-apply.';

  // v0.4.8: keep the crawl-settings controls in sync (never mid-typing).
  const acBox = $('#set-autocheckin');
  if (document.activeElement !== acBox) acBox.checked = state.crawlSettings.autoCheckin;
  setInput($('#set-stayalarm'), String(state.crawlSettings.stayAlarmMin));

  // v0.4.2: live dinner status — late / too early / on track, with the slack.
  renderDinnerStatus(vm);

  renderLocationBox(vm);
  renderNearby();

  // Next stop box (orange): the next hop on top; alternatives and the
  // "Route from here" dropdown live INSIDE this box (static shells in
  // index.html, so the <details> open state survives re-renders).
  const body = $('#next-hop-body');
  const snapPub = state.position && state.position.manual && state.manualPos && state.manualPos.snapId
    ? pubById(state.manualPos.snapId)
    : null;
  if (!state.position) {
    body.innerHTML = '<div class="hint">Next stop appears once we know where you are.</div>';
  } else if (vm.done) {
    body.innerHTML = '<div class="hint">No pubs left to visit.</div>';
  } else {
    const pub = vm.nextHop;
    // Position → next stop: road times when Drive and both ends are POIs
    // (position snapped to a pub); from a free GPS/manual point this one leg
    // stays straight-line at driving speed — labelled either way.
    const leg = legStats(state.position, pub, snapPub);
    // v0.4.2: "Navigate" hands the device's maps app the next stop's coords via
    // a geo: URI (latitude FIRST). The next stop is a found POI or a hand-picked
    // dinner point — both carry lat/lng; the link is omitted if coords aren't
    // finite rather than rendering a broken href.
    const stopName = pub.name || 'Unnamed ' + (pub.amenity || 'pub');
    const navHref = geoHref(pub.lat, pub.lng, stopName);
    // v0.4.7: the stop's number from vm.stops, so the header, the next box
    // and the previous-stops list all quote ONE numbering.
    const nextNum = vm.stops.find((s) => s.next)?.num;
    // v0.4.8: the LATE alarm — the planned travel time to this stop has
    // passed and the user hasn't checked in (only when the plan knows the
    // leg time; travelDue is set on check-out).
    const late = travelAlarm(state, vm, Date.now());
    body.innerHTML = `
      <div class="hint">Next stop</div>
      <div class="next-name">${nextNum ? `<span class="route-num">${nextNum}</span>` : ''}${starBtn(pub)} ${isDinnerStopId(pub.id) ? '<span class="d-badge" title="Dinner reservation">D</span> ' : ''}${esc(stopName)}</div>
      <div class="next-meta">${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode} <span class="hint">(${leg.label})</span></div>
      ${navHref ? `<div class="next-nav"><a class="btn small ghost" href="${navHref}" rel="noopener">📍 Navigate to ${esc(stopName)}</a></div>` : ''}
      ${late ? `<div class="loc-note warn">⏰ Travel time to ${esc(stopName)} has passed — check in when you arrive.</div>` : ''}
      <div class="row">
        <button class="btn" type="button" data-action="skip" data-id="${esc(pub.id)}">Skip for now</button>
        <button class="btn danger" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${isStarred(pub.id) ? 'disabled title="Un-star to remove"' : ''}>Remove</button>
      </div>`;
  }

  // alternatives — inside the next-stop box. Times on the ACTIVE basis (bug
  // B): road times from the cached matrix when both ends are route POIs under
  // Drive, else the basis's straight-line estimate — same legStats the boxes use.
  const altWrap = $('#alt-wrap');
  $('#alt-basis-hint').textContent = state.solveBasis === 'drive'
    ? 'Drive basis — OSRM road times where cached, else driving-speed estimates'
    : 'straight-line crow estimates';
  if (vm.alternatives.length === 0) {
    altWrap.hidden = true;
  } else {
    altWrap.hidden = false;
    $('#alt-list').innerHTML = vm.alternatives.map((a) => {
      const leg = legStats(state.position, a.pub, snapPub);
      return `
      <div class="alt-row">
        ${starBtn(a.pub)}
        <span class="alt-name">${esc(a.pub.name || 'Unnamed pub')}</span>
        <span class="alt-meta">${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode === 'drive' ? 'drive' : 'walk'}</span>
        <button class="btn tiny" type="button" data-action="force-next" data-id="${esc(a.pub.id)}">Go next</button>
      </div>`;
    }).join('');
  }

  // "Route from here" dropdown: tap a name to make that pub the selected
  // point (blue card + blue ring on the map); each row's red ✕ removes the
  // pub from the route (starred protected). Numbering counts from the selected
  // pub when one is set (bug A, display only).
  $('#route-from-list').innerHTML = displayRoute.length
    ? displayRoute.map((p, i) => {
        const starred = isStarred(p.id);
        const fromHere = selectedPoiId === p.id;
        return `<div class="sel-row${fromHere ? ' selected' : ''}">
          <span class="route-num">${i + 1}</span>
          ${isDinnerStopId(p.id) ? '<span class="d-badge" title="Dinner reservation">D</span>' : ''}
          <button class="sel-name" type="button" data-action="select-pub" data-id="${esc(p.id)}">${esc(p.name || 'unnamed')}${fromHere ? ' <span class="sel-from-tag">· from here</span>' : ''}</button>
          <button class="btn tiny danger" type="button" data-action="remove-pub" data-id="${esc(p.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Exclude from candidacy and the tour"'} aria-label="Exclude from the tour">✕</button>
        </div>`;
      }).join('')
    : '<div class="hint">—</div>';

  // v0.4.9 item 3: the drop suggestion — crow (straight-line) by default, or
  // ROAD TIME when the Drive basis has a cached matrix for the remaining stops.
  // The basis note quotes whichever estimate produced the number.
  const banner = $('#suggestion-banner');
  if (vm.suggestion && state.position) {
    const s = vm.suggestion;
    const drive = s.unit === 'min';
    const saveMin = drive ? s.cost : travelMinutes(s.cost, 'walking');
    banner.innerHTML = `
      <div>💡 Dropping <strong>${esc(s.pub.name || 'this pub')}</strong> could save about ${formatTime(saveMin)} <span class="hint">(${drive ? 'driving estimate' : 'straight-line estimate'})</span>.</div>
      <div class="row">
        <button class="btn small" type="button" data-action="remove-pub" data-id="${esc(s.pub.id)}">Drop it</button>
      </div>`;
    banner.hidden = false;
  } else {
    banner.hidden = true;
    banner.innerHTML = '';
  }

  // skipped pool
  const skipEl = $('#skipped-list');
  $('#skip-card').hidden = vm.skippedPubs.length === 0;
  skipEl.innerHTML = vm.skippedPubs.map((p) =>
    `<button class="chip" type="button" data-action="unskip" data-id="${esc(p.id)}">↩ ${esc(p.name || 'unnamed')}</button>`
  ).join('');

  // map — ALL found POIs in both modes; out-of-route dimmed, nothing hidden.
  // Marker numbers follow the re-rooted display order (bug A).
  const routeIds = displayRoute.map((p) => p.id);
  const dinnerId = state.dinner ? (state.dinner.poiId || DINNER_ID) : null;
  const startId = startPoiId();
  // dinnerId/startId in the key: the popup's active role buttons + the D
  // marker must refresh when a role is set or cleared from the popup (v0.4.3).
  // visitedIds dropped from the key in v0.4.4: marker look no longer depends
  // on the visited state (the on-crawl pane tracks progress instead).
  const key = `oncrawl|${routeIds.join(',')}|${state.starredIds.join(',')}|${vm.nextHop?.id || ''}|${dinnerId || ''}|${startId || ''}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      routeIds,
      starredIds: state.starredIds,
      highlightNextId: vm.nextHop?.id || null,
      dinnerId,
      startId,
      onRoleAction: popupRoleAction,
      onClick: (pub) => {
        selectedPoiId = pub.id; // show it in the (blue) Selected Location box
        render();
      },
    });
    markerKey = key;
  }
  // Blue selection ring + lines: selected point → next stop and all
  // alternatives. The official next-stop line is BRIGHT; alternatives are
  // duller. Each line carries its stats (name · distance · time) at its
  // midpoint, in the line's colour — computed from the SELECTED pub on the
  // active basis, shown when zoomed in (map.js gates the labels).
  const sel = selectedPoiId ? pubById(selectedPoiId) : null;
  const selLines = [];
  if (sel) {
    const targets = [vm.nextHop, ...vm.alternatives.map((a) => a.pub)]
      .filter((p) => p && p.id !== sel.id);
    for (const p of targets) {
      const leg = legStats(sel, p, sel);
      selLines.push({
        lat: p.lat,
        lng: p.lng,
        primary: !!vm.nextHop && p.id === vm.nextHop.id,
        label: `${p.name || 'Unnamed pub'} · ${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode === 'drive' ? 'drive' : 'walk'}`,
      });
    }
  }
  renderSelection(sel, selLines);
  // The route line closes back to the depot in BOTH modes (v0.4); the dashed
  // leg from your position to the first stop is an on-crawl-only extra.
  renderRoute(vm.routePubs, { from: state.position, start: startNode() });
  // Explicit S/D markers stay visible on-crawl (a GPS-following default start
  // would just sit under the position dot — the position dot IS that marker).
  renderSpecial(state.startPoint, state.dinner && !state.dinner.poiId ? state.dinner.point : null);
  renderPosition(state.position);
}

// v0.4.8 item 3: ONE location box, ONE state at a time — green "Current
// Location" XOR blue "Selected Location". Selecting a pub (map tap, ‹ ›
// browse, the Route-from-here dropdown) → blue; "Return to current location"
// / clearing the selection → green; "Move position here" (snap) → green. A
// selection inside the ~40 m auto check-in radius IS the current location, so
// it gets cleared (the box stays green). Item 4: the "I'm here ✓" button is
// gone — "Move position here" is the only move verb; Check-in/Check-out
// (item 5) live in the green box.
function renderLocationBox(vm) {
  const box = $('#loc-box');
  const pos = state.position;

  let sel = selectedPoiId ? pubById(selectedPoiId) : null;
  if (sel && pos && haversine(pos, sel) < 0.04) {
    selectedPoiId = null; // inside the auto check-in radius: it's "here"
    sel = null;
  }

  // -- blue: speculating about a selected pub --
  if (sel) {
    const snapPub = pos && pos.manual && state.manualPos && state.manualPos.snapId
      ? pubById(state.manualPos.snapId)
      : null;
    const leg = pos ? legStats(pos, sel, snapPub) : null;
    const meta = leg
      ? `${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode} from you <span class="hint">(${leg.label})</span>`
      : 'Set your location first, then this shows the distance from you.';
    const idx = vm.stops.findIndex((s) => s.pub.id === sel.id);
    const stopNum = idx >= 0 ? vm.stops[idx].num : null;
    box.innerHTML = `
      <div class="loc-sect selected">
        <div class="loc-title blue">Selected location${stopNum ? ` · stop ${stopNum}` : ''}</div>
        <div class="next-name">${starBtn(sel)} ${esc(sel.name || 'Unnamed ' + (sel.amenity || 'pub'))}</div>
        <div class="next-meta">${meta}</div>
        <div class="loc-controls">
          <button class="btn small" type="button" data-action="browse-prev" ${idx > 0 ? '' : 'disabled'} aria-label="Previous stop">‹</button>
          <button class="btn small" type="button" data-action="browse-next" ${vm.stops.length && idx < vm.stops.length - 1 ? '' : 'disabled'} aria-label="Next stop">›</button>
          <button class="btn small" type="button" data-action="snap" data-id="${esc(sel.id)}" title="Move my current location to this pub">Move position here</button>
          ${state.routeIds.includes(sel.id)
            ? `<button class="btn small danger" type="button" data-action="remove-pub" data-id="${esc(sel.id)}" ${isStarred(sel.id) ? 'disabled title="Un-star to remove"' : 'title="Exclude from candidacy and the tour"'}>Exclude</button>`
            : ''}
          <button class="btn small ghost" type="button" data-action="clear-selection">Return to current location</button>
        </div>
      </div>`;
    return;
  }

  // -- green: the current location (GPS, or snapped to a pub) --
  let source;
  if (!pos) {
    source = state.positionError
      ? `Location unavailable: ${esc(state.positionError)}`
      : 'Waiting for your location…';
  } else if (pos.manual) {
    const snap = state.manualPos && state.manualPos.snapId ? pubById(state.manualPos.snapId) : null;
    source = snap ? `Snapped to ${esc(snap.name || 'unnamed pub')}` : 'Set manually';
  } else {
    source = pos.accuracy != null ? `GPS · ±${Math.round(pos.accuracy)} m` : 'GPS';
  }
  const posStatus = pos && pos.manual
    ? 'GPS is off'
    : watchId != null
      ? (state.positionError ? 'GPS not available' : 'Using GPS')
      : pos
        ? 'No GPS watch running'
        : 'Waiting for your location…';
  // The recovery button: only while the position is a snap (a snap stops the
  // GPS watch; this is the only way back — see the use-gps dispatch case).
  const gpsBack = pos && pos.manual
    ? `<button class="btn tiny ghost" type="button" data-action="use-gps">Use GPS</button>`
    : '';

  const c = state.checkIn;
  const cPub = c ? pubById(c.id) : null;
  let timerHtml = '';
  if (c) {
    const since = formatClock((((c.at / 60000) % 1440) + 1440) % 1440);
    const t = stayTimerText(state, Date.now());
    timerHtml = `
      <div class="checkin-now">
        <div class="checkin-at">At ${esc(cPub ? (cPub.name || 'unnamed pub') : 'a stop')} since ${since}</div>
        <div id="checkin-timer" class="checkin-timer${t.alarm ? ' warn' : ''}">${t.alarm ? '🍻 ' : ''}${t.txt}</div>
      </div>`;
  } else {
    // v0.4.9 item 4: the travel-leg timer — runs between check-out and the
    // next check-in (elapsed since leaving + countdown of the planned leg).
    // The 1 s tick updates #travel-timer in place; hidden for legacy saves
    // without the leg time (the late alarm still works off `at` alone).
    const tt = travelTimerText(state, Date.now());
    const hop = vm.nextHop;
    timerHtml = tt
      ? `<div class="checkin-now"><div class="checkin-at">Travelling to ${esc(hop ? (hop.name || 'the next stop') : 'the next stop')}</div><div id="travel-timer" class="checkin-timer${tt.over ? ' warn' : ''}">${tt.txt}</div></div>`
      : '';
  }
  // v0.4.10 item 4: the ONE big button (yellow, full width) in the green box —
  // Start / Arrived / Hit the Road / Finish!, decided by the crawl phase
  // (crawlButton). Terminal phase: a finished note (End crawl / Clear all
  // remain the reset paths). No route at all: a "plan a tour first" hint
  // instead of a dead button. The old Check-in/Check-out buttons are gone —
  // the machine drives them.
  const btn = crawlButton(state, vm);
  let buttonHtml;
  if (state.crawlPhase === 'done') {
    buttonHtml = `<div class="checkin-now"><div class="checkin-at">🍻 Crawl finished${vm.totalCount ? ` — ${vm.visitedCount} of ${vm.totalCount} stops visited` : ''}. End crawl or Clear all to start a new one.</div></div>`;
  } else if (!btn) {
    buttonHtml = `<div class="checkin-now"><span class="hint">Plan a tour first — the crawl needs at least one stop.</span></div>`;
  } else {
    buttonHtml = `<div class="checkin-now"><button class="btn primary crawl-btn" type="button" data-action="${btn.action}">${btn.label}</button></div>`;
  }
  box.innerHTML = `
    <div class="loc-sect current">
      <div class="loc-title">Current location</div>
      <div class="hint">${source} · ${posStatus} ${gpsBack}</div>
      ${timerHtml}
      ${buttonHtml}
    </div>`;
}

// GPS-drift fix: with GPS active, offer nearby pubs (within ~1 km) to snap
// the position onto.
function renderNearby() {
  const card = $('#nearby-card');
  const list = $('#nearby-list');
  let near = [];
  if (watchId != null && state.position && !state.position.manual) {
    near = state.pois
      .map((p) => ({ pub: p, km: haversine(state.position, p) }))
      .filter((x) => x.km < 1)
      .sort((a, b) => a.km - b.km)
      .slice(0, 6);
  }
  card.hidden = near.length === 0;
  if (!near.length) { list.innerHTML = ''; return; }
  list.innerHTML = near.map((x) => `
    <div class="alt-row">
      <span class="alt-name">${esc(x.pub.name || 'Unnamed ' + (x.pub.amenity || 'pub'))}</span>
      <span class="alt-meta">${formatDistance(x.km, state.units)}</span>
      <button class="btn tiny" type="button" data-action="snap" data-id="${esc(x.pub.id)}">Snap</button>
    </div>`).join('');
}

// ---- helpers -------------------------------------------------------------

function formatRadius(m) {
  if (state.units === 'mi') return formatDistance(m / 1000, 'mi');
  return m >= 1000 ? `${(m / 1000).toFixed(m % 1000 ? 1 : 0)} km` : `${m} m`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function flashHint(msg) {
  const el = $('#flash');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 4000);
}