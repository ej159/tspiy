// app.js — wires state, map, routing and the two screens together.
// `routeIds` (store.js) is the single source of truth: the planner edits it,
// the crawl reads it, the map draws it. The ONLY automatic solve is the
// straight-line one that runs when Find pubs returns results.

import {
  state, save, load, clearAll, pubById,
  isStarred, toggleStar, addPubToRoute, removeFromRoute, moveToFront, markRouteStale,
  DINNER_ID, START_ID, DEFAULT_DWELL_START,
  setStartPoint, clearStartPoint, setStartPlan, setDinner, removeDinner,
  isDinnerStopId, isRoleLocked, startPoiId,
} from './store.js';
import { findPubs } from './overpass.js';
import { planRoute, solveCircuit, simulateRoute } from './route.js';
import { getRoadMatrix, cachedMatrixFor, projectedMatrixFor } from './matrix.js';
import {
  haversine, travelMinutes, formatDistance, formatTime, formatClock, parseClock,
  circleToPolygon, watchPosition, stopPosition, pointInPolygon,
} from './geo.js';
import { computeOncrawl, routeOrderFrom, skipPub, unskipPub, markVisited } from './oncrawl.js';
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
let placeMode = false;      // on-crawl: next map tap sets "my position" manually
let pickStart = false;      // planner: next map tap sets the start point
let pickDinner = false;     // planner: next map tap sets a hand-picked dinner point
let dinnerFormOpen = false; // planner: dinner card shows the picker even with no reservation yet
let solving = false;        // a Drive solve is in flight
let matrixHint = null;      // visible "road times unavailable — using crow" hint
let selectedPoiId = null;   // on-crawl: pub picked for the Location card
let crawlStartMinutes = nowMinutes(); // crawl start time (default: now, editable)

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
    } else if (placeMode) {
      setPositionManual(latlng.lat, latlng.lng); // free point, not snapped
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
$('#dwell-stop-slider').addEventListener('input', (e) => {
  if (!state.dinner) return;
  state.dinner.dwellPerStop = Number(e.target.value);
  save();
  renderDinnerCard();
});
$('#dwell-stop-num').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.dwellPerStop = clampDwell(Number(e.target.value));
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

// ---- mode switching ------------------------------------------------------

function setMode(mode) {
  if (mode === state.mode) return;
  disarmClear();
  placeMode = false;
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

// Patch the position by hand (testing/simulation): stops GPS, persists the
// spot so a reload mid-crawl keeps it. snapId records a "snapped to pub" fix.
function setPositionManual(lat, lng, snapId = null) {
  state.position = { lat, lng, accuracy: 0, manual: true };
  state.manualPos = { lat, lng, snapId };
  state.positionError = null;
  placeMode = false;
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
    dwellPerStop: d.dwellPerStop,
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
    dwellPerStop: d.dwellPerStop,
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

// Drop route stops that fall outside the current area (after a redraw or a
// handle drag — "we can't go that far"). Returns how many were dropped.
// A hand-picked dinner point is exempt (the reservation stands anywhere);
// a dinner POI that gets pruned cancels its reservation with the stop.
function pruneRouteToArea() {
  if (!state.area || state.routeIds.length === 0) return 0;
  const ring = state.area.type === 'polygon'
    ? state.area.points
    : circleToPolygon(state.area.center, state.area.radius);
  const outside = state.routeIds.filter((id) => {
    if (id === DINNER_ID) return false;
    const p = pubById(id);
    return p && !pointInPolygon(p.lat, p.lng, ring);
  });
  if (!outside.length) return 0;
  const drop = new Set(outside);
  state.routeIds = state.routeIds.filter((id) => !drop.has(id));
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
    case 'add-pub': addPubToRoute(id); save(); render(); break;
    case 'remove-pub':
      // The dinner point is removable regardless of stars (spec v0.4): removing
      // it cancels the reservation. Other stops keep star protection (which
      // lives in store.removeFromRoute: it refuses starred ids).
      if (isDinnerStopId(id)) removeDinner();
      else if (isStarred(id)) flashHint('Un-star to remove this stop first.');
      else removeFromRoute(id);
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
    case 'place-position': placeMode = !placeMode; render(); break;
    case 'use-gps':
      placeMode = false;
      state.manualPos = null;
      state.position = null;
      state.positionError = null;
      startWatch();
      save();
      render();
      break;
    case 'snap': {
      const pub = pubById(id);
      if (pub) setPositionManual(pub.lat, pub.lng, pub.id);
      break;
    }
    case 'select-pub':
      selectedPoiId = id; // "Route from here" dropdown: make it the selected point
      render();
      break;
    case 'clear-selection': selectedPoiId = null; render(); break;
    case 'move-up': moveRouteItem(id, -1); break;
    case 'move-down': moveRouteItem(id, 1); break;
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
    case 'solve': solveRoute(); break;
    case 'start-crawl': setMode('oncrawl'); break;
    case 'visited': markVisited(state, id); afterCrawlAction(); break;
    case 'skip': skipPub(state, id); afterCrawlAction(); break;
    case 'force-next': moveToFront(id); save(); render(); break; // progression, not an edit
    case 'unskip': unskipPub(state, id); afterCrawlAction(); break;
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

// ---- solving ---------------------------------------------------------------

// The only user-triggered solve. Crow: straight-line NN+2-opt circuit,
// synchronous. Drive: OSRM road times (cached per node-set); ANY failure falls
// back to crow with a visible hint — planning never blocks on the network.
// The depot joins the matrix as an extra coordinate; over the 100-node cap
// getRoadMatrix refuses → crow fallback. v0.4.1: the dinner stop joins the
// optimisation as a FREE node — when a time window is set, solveCircuit
// searches for tours whose dinner arrival lands inside it (preferring
// feasible tours; otherwise it returns the closest and the simulation flags
// INFEASIBLE with a reason). With no resolvable start the route stays an open
// path (degraded mode — the start card says so; no window applies).
async function solveRoute() {
  const nodes = circuitNodes();
  if (nodes.length < 2 || solving) return;
  solving = true;
  matrixHint = null;
  render();
  let basis = state.solveBasis;
  let order = null;
  const hasStart = !!startNode();
  const win = dinnerWindow();
  const windowOpts = win ? { ...win, dinnerIndex: dinnerNodeIndex(nodes) } : undefined;
  const seed = nodes.map((_, i) => i); // the user's current order
  if (basis === 'drive' && hasStart) {
    const res = await getRoadMatrix(nodes);
    if (res.ok) {
      order = solveCircuit(nodes, {
        durationMatrix: res.durations,
        // The window check must use the SAME road times the cycle cost does.
        window: windowOpts ? { ...windowOpts, matrix: res.durations } : undefined,
        seed,
      });
    } else {
      console.info('OSRM fallback:', res.reason);
      basis = 'crow';
      matrixHint = 'road times unavailable — using crow';
    }
  }
  if (!order) {
    order = hasStart
      ? solveCircuit(nodes, { window: windowOpts, seed })
      : planRoute(nodes); // no start: open path (v0.3 behaviour)
  }
  state.routeIds = order.slice(hasStart ? 1 : 0).map((i) => nodes[i].id);
  state.solveBasis = basis;
  state.routeSolved = true;
  solving = false;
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
    // EVERYTHING found goes into the route, then the one automatic solve runs.
    state.starredIds = [];
    state.visitedIds = [];
    state.skippedIds = [];
    state.solveBasis = 'crow';
    state.routeSolved = false;
    matrixHint = null;
    selectedPoiId = null;
    // The dinner reservation survives Find when its stop survives: a POI dinner
    // must still be a known pub, else the reservation is dropped. A hand-picked
    // dinner point is independent of the pub set and joins as an extra node.
    if (state.dinner && state.dinner.poiId && !pois.some((p) => p.id === state.dinner.poiId)) {
      state.dinner = null;
    }
    const nodes = [];
    const s = startNode();
    if (s) nodes.push(s);
    // v0.4.1 pool exclusion: a found pub serving as the start is already the
    // depot node — it must not also join as a regular stop. A dinner POI stays
    // in the node set (the optimiser places it as the free, constrained node).
    const startPub = startPoiId();
    const pubNodes = pois.filter((p) => p.id !== startPub);
    if (state.dinner && !state.dinner.poiId && state.dinner.point) {
      pubNodes.push({ id: DINNER_ID, name: 'Dinner', lat: state.dinner.point.lat, lng: state.dinner.point.lng, synthetic: true });
    }
    nodes.push(...pubNodes);
    const hasStart = !!s;
    let order;
    if (nodes.length >= 2 && hasStart) {
      const win = dinnerWindow();
      order = solveCircuit(nodes, {
        window: win ? { ...win, dinnerIndex: dinnerNodeIndex(nodes) } : undefined,
        seed: nodes.map((_, i) => i),
      });
    } else {
      order = planRoute(nodes); // no start: open path (v0.3 behaviour)
    }
    state.routeIds = order.slice(hasStart ? 1 : 0).map((i) => nodes[i].id);
    state.routeSolved = true;
    loading = false;
    findMessage = pois.length
      ? `${pois.length} pub${pois.length === 1 ? '' : 's'} found — all added to the route.`
      : 'No pubs found in that area. Try a bigger area.';
    if (pois.length) fitPubs(pois);
    save();
  } catch (err) {
    loading = false;
    findMessage = `Lookup failed: ${err.message}. Try again.`;
  }
  render();
}

// ---- crawl lifecycle -----------------------------------------------------

function moveRouteItem(id, dir) {
  const i = state.routeIds.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= state.routeIds.length) return;
  [state.routeIds[i], state.routeIds[j]] = [state.routeIds[j], state.routeIds[i]];
  markRouteStale();
  save();
  render();
}

function endCrawl() {
  state.visitedIds = [];
  state.skippedIds = [];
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
  renderSolveControls();

  // map markers — ALL found POIs; out-of-route stay dimmed
  const routeIds = route.map((p) => p.id);
  const dinnerId = state.dinner ? (state.dinner.poiId || DINNER_ID) : null;
  const key = `planner|${routeIds.join(',')}|${state.starredIds.join(',')}|${state.pois.length}|${dinnerId || ''}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      routeIds,
      starredIds: state.starredIds,
      dinnerId,
      onClick: (pub) => {
        // Marker click toggles route membership; starred stops are protected.
        // The dinner stop is managed from its card — no toggle here.
        if (isDinnerStopId(pub.id)) return;
        if (state.routeIds.includes(pub.id)) {
          if (isStarred(pub.id)) flashHint('Un-star to remove this stop first.');
          else removeFromRoute(pub.id);
        } else if (!addPubToRoute(pub.id)) {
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
  renderRoute(route, { start }); // the circuit line closes back to the depot
  renderSpecial(start, state.dinner && !state.dinner.poiId ? state.dinner.point : null);
  renderSelection(null); // no selection in the planner — clear any leftover ring/lines
}

function pubRow(pub) {
  const inRoute = state.routeIds.includes(pub.id);
  const starred = isStarred(pub.id);
  const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
  const hours = pub.openingHours ? `<span class="hrs">${esc(pub.openingHours)}</span>` : '';
  // Pool exclusion (v0.4.1): a found pub serving as the START leaves the
  // visitable pool — no Add button until the role is removed. (The dinner pub
  // stays in the route as the dinner stop, so it keeps its Remove button.)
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
    ${inRoute
      ? `<button class="btn tiny danger" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Remove from route"'} aria-label="Remove from route">✕ Remove</button>`
      : `<button class="btn tiny" type="button" data-action="add-pub" data-id="${esc(pub.id)}">Add</button>`}
  </div>`;
}

function starBtn(pub) {
  const on = isStarred(pub.id);
  return `<button class="btn tiny star-btn${on ? ' on' : ''}" type="button" data-action="toggle-star" data-id="${esc(pub.id)}" aria-label="${on ? 'Un-star' : 'Star'} — must visit" title="${on ? 'Must visit — un-star to allow removal' : 'Mark as must visit'}">${on ? '★' : '☆'}</button>`;
}

function renderSolveControls() {
  document.querySelectorAll('[data-action="basis"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.solveBasis);
  });
  document.querySelectorAll('[data-action="units"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.units);
  });
  const btn = $('#btn-solve');
  const stale = !state.routeSolved && state.routeIds.length >= 2;
  btn.disabled = solving || state.routeIds.length < 2;
  btn.textContent = solving ? 'Solving…' : 'Solve route';
  btn.classList.toggle('cta', stale); // stale route: Solve is the primary CTA
  const hint = $('#solve-hint');
  if (matrixHint) {
    hint.textContent = matrixHint;
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

function renderRouteSummary(route) {
  const el = $('#route-summary');
  if (route.length === 0) {
    el.innerHTML = '<span class="hint">Add pubs to build a route — dropdown above or tap markers.</span>';
    $('#matrix-attr').hidden = true;
    return;
  }
  if (!state.routeSolved) {
    el.innerHTML = `<strong>${route.length} ${route.length === 1 ? 'stop' : 'stops'}</strong> · <span class="stale-tag">not optimised</span>`;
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
  let prev = null;
  el.innerHTML = route.map((pub, i) => {
    const leg = prev ? formatDistance(haversine(prev, pub), state.units) : '';
    prev = pub;
    const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
    const starred = isStarred(pub.id);
    return `<div class="route-row">
      <span class="route-num">${i + 1}</span>
      ${starBtn(pub)}
      <span class="route-name">${name}</span>
      <span class="route-leg">${leg}</span>
      <span class="route-btns">
        <button class="btn tiny" type="button" data-action="move-up" data-id="${esc(pub.id)}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
        <button class="btn tiny" type="button" data-action="move-down" data-id="${esc(pub.id)}" ${i === route.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
        <button class="btn tiny" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Remove — stays in the dropdown"'} aria-label="Remove from route">✕</button>
      </span>
    </div>`;
  }).join('');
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
  setInput($('#start-dwell-slider'), String(plan.dwell));
  setInput($('#start-dwell-num'), String(plan.dwell));

  // Departure preview: target + dwell (the simulation departs then).
  const hint = $('#start-sim-hint');
  const dep = departureMinutes();
  hint.textContent = plan.targetTime
    ? `Departs at ${formatClock(dep)} (start by ${plan.targetTime}${plan.dwell ? ` + ${formatTime(plan.dwell)} at the start` : ''}).`
    : 'No start time set — the crawl departs "now" (the time you loaded the page).';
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
      ? 'Hard window: dinner must arrive within 30 min of the reservation — earlier or later is INFEASIBLE.'
      : 'Set a reservation time to enable the window (arrival within 30 min of it, never later).');

  setInput($('#dwell-stop-slider'), String(d.dwellPerStop));
  setInput($('#dwell-stop-num'), String(d.dwellPerStop));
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
    <div><span class="hint">Back at start</span><strong>${formatClock(sim.endMin)}</strong></div>
  </div>`;
  if (win && sim.dinnerArrivalMin != null) {
    const arr = sim.dinnerArrivalMin;
    if (arr < win.earliestMin) {
      html += `<div class="sim-bad">INFEASIBLE — projected ${formatTime(win.earliestMin - arr)} EARLY for the window (earliest ${formatClock(win.earliestMin)}). Move dinner later in the route, lengthen the time you spend before it, or widen the window. Starred stops are never dropped automatically.</div>`;
    } else if (arr > win.latestMin) {
      html += `<div class="sim-bad">INFEASIBLE — projected ${formatTime(arr - win.latestMin)} LATE for the window (latest ${formatClock(win.latestMin)}). Move dinner earlier in the route, drop or shorten a stop, or re-book later. Starred stops are never dropped automatically, and the window is never relaxed.</div>`;
    } else if (range) {
      html += `<div class="sim-ok">Feasible — dinner lands at ${formatClock(arr)}, inside your window (${d.rangeStart}–${d.rangeEnd}). Solve to let the optimiser lock this in at minimum route cost.</div>`;
    } else {
      html += `<div class="sim-ok">On time — about ${formatTime(sim.slackMin)} to spare before the reservation.</div>`;
    }
  } else if (!range && !d.targetTime) {
    html += '<div class="hint">No reservation time set — set one to check the window.</div>';
  }
  html += `<div class="hint">Travel ${formatTime(sim.totalTravelMin)} + dwell ${formatTime(sim.totalDwellMin)} = <strong>${formatTime(total)}</strong> total · ${road ? 'OSRM road times' : 'straight-line crow estimates'}${sim.fallbackLegs ? ` · ${sim.fallbackLegs} leg${sim.fallbackLegs === 1 ? '' : 's'} fell back to straight-line` : ''}</div>`;
  out.innerHTML = html;
}

function renderOncrawl() {
  const vm = computeOncrawl(state);

  // Auto-visit: within ~40 m of the next stop counts as "I'm here".
  if (vm.nextHop && state.position) {
    const dKm = haversine(state.position, vm.nextHop);
    if (dKm < 0.04) {
      markVisited(state, vm.nextHop.id);
      save();
      return render(); // recompute with it marked visited
    }
  }

  // Display numbering re-roots at the selected pub (bug A): the selected pub
  // becomes stop 1 ("from here"), later stops count up, and earlier ones wrap
  // to the end (the route is a circuit). DISPLAY ONLY — the journey itself is
  // never reordered by selecting; that's what "Go next" is for.
  const displayRoute = routeOrderFrom(vm.routePubs, selectedPoiId);

  // Route box: progress + remaining distance/time + basis note. Always visible
  // and position-independent (the crawl reads routeIds, not your fix).
  const stopNo = Math.min(vm.visitedCount + 1, vm.totalCount);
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

  renderLocationCards();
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
    body.innerHTML = `
      <div class="hint">Next stop</div>
      <div class="next-name">${starBtn(pub)} ${esc(pub.name || 'Unnamed ' + (pub.amenity || 'pub'))}</div>
      <div class="next-meta">${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode} <span class="hint">(${leg.label})</span></div>
      <div class="row">
        <button class="btn primary" type="button" data-action="visited" data-id="${esc(pub.id)}">I’m here ✓</button>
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
          <button class="sel-name" type="button" data-action="select-pub" data-id="${esc(p.id)}">${esc(p.name || 'unnamed')}${fromHere ? ' <span class="sel-from-tag">· from here</span>' : ''}</button>
          <button class="btn tiny danger" type="button" data-action="remove-pub" data-id="${esc(p.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Remove from route"'} aria-label="Remove from route">✕</button>
        </div>`;
      }).join('')
    : '<div class="hint">—</div>';

  // drop suggestion (position-based crow logic, unchanged)
  const banner = $('#suggestion-banner');
  if (vm.suggestion && state.position) {
    const s = vm.suggestion;
    const saveMin = travelMinutes(s.costKm, 'walking');
    banner.innerHTML = `
      <div>💡 Dropping <strong>${esc(s.pub.name || 'this pub')}</strong> could save about ${formatTime(saveMin)} <span class="hint">(straight-line estimate)</span>.</div>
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
  const key = `oncrawl|${routeIds.join(',')}|${state.visitedIds.join(',')}|${state.starredIds.join(',')}|${vm.nextHop?.id || ''}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      routeIds,
      visitedIds: state.visitedIds,
      starredIds: state.starredIds,
      highlightNextId: vm.nextHop?.id || null,
      dinnerId: state.dinner ? (state.dinner.poiId || DINNER_ID) : null,
      onClick: (pub) => {
        if (placeMode) {
          setPositionManual(pub.lat, pub.lng, pub.id); // snap position to the pub
        } else {
          selectedPoiId = pub.id; // show it in the Location card
          render();
        }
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

// Location cards (on-crawl), both always visible:
//  - green "Current location": source (GPS ±m / manual / snapped to ⟨pub⟩)
//    + the position controls;
//  - blue "Selected location" directly below: the tapped pub (or a slim hint
//    when nothing is selected). A selection inside the ~40 m auto-visit
//    radius IS the current location, so it gets cleared.
function renderLocationCards() {
  const cur = $('#current-loc-card');
  const selCard = $('#selected-loc-card');
  const pos = state.position;

  let sel = selectedPoiId ? pubById(selectedPoiId) : null;
  if (sel && pos && haversine(pos, sel) < 0.04) {
    selectedPoiId = null; // inside the auto-visit radius: it's "here" already
    sel = null;
  }

  // -- current location (green) --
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
  const posStatus = placeMode
    ? 'Tap the map to drop your position here — or tap a pub to snap to it.'
    : pos && pos.manual
      ? 'Position set manually — GPS is off.'
      : watchId != null
        ? (state.positionError ? 'GPS not available.' : 'Using GPS.')
        : pos
          ? 'No GPS watch running.'
          : 'Waiting for your location…';
  cur.className = `card loc-card${pos ? ' current' : ''}`;
  cur.innerHTML = `
    <div class="loc-title">Current location</div>
    <div class="hint">${source}</div>
    <div class="row">
      <button class="btn small${placeMode ? ' primary' : ''}" type="button" data-action="place-position">${placeMode ? 'Cancel' : 'Set on map'}</button>
      <button class="btn small" type="button" data-action="use-gps">Use GPS</button>
    </div>
    <div class="hint">${posStatus}</div>`;

  // -- selected location (blue), directly below --
  selCard.className = 'card loc-card selected';
  if (sel) {
    const snapPub = pos && pos.manual && state.manualPos && state.manualPos.snapId
      ? pubById(state.manualPos.snapId)
      : null;
    const leg = pos ? legStats(pos, sel, snapPub) : null;
    const meta = leg
      ? `${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode} from you <span class="hint">(${leg.label})</span>`
      : 'Set your location first, then this shows the distance from you.';
    const inRoute = state.routeIds.includes(sel.id);
    selCard.innerHTML = `
      <div class="loc-title blue">Selected location</div>
      <div class="next-name">${starBtn(sel)} ${esc(sel.name || 'Unnamed ' + (sel.amenity || 'pub'))}</div>
      <div class="next-meta">${meta}</div>
      <div class="row">
        <button class="btn small" type="button" data-action="snap" data-id="${esc(sel.id)}" title="Move my position to this pub">I’m here</button>
        ${inRoute
          ? `<button class="btn small danger" type="button" data-action="remove-pub" data-id="${esc(sel.id)}" ${isStarred(sel.id) ? 'disabled title="Un-star to remove"' : ''}>Remove from route</button>`
          : ''}
        <button class="btn small ghost" type="button" data-action="clear-selection">Clear selection</button>
      </div>`;
  } else {
    selCard.innerHTML = `
      <div class="loc-title blue">Selected location</div>
      <div class="loc-hint">Tap a pub on the map</div>`;
  }
}

// GPS-drift fix: with GPS active, offer nearby pubs (within ~1 km) to snap
// the position onto.
function renderNearby() {
  const card = $('#nearby-card');
  const list = $('#nearby-list');
  let near = [];
  if (watchId != null && state.position && !state.position.manual && !placeMode) {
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