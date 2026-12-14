// app.js — wires state, map, routing and the two screens together.
// `routeIds` (store.js) is the single source of truth: the planner edits it,
// the crawl reads it, the map draws it. The ONLY automatic solve is the
// straight-line one that runs when Find pubs returns results.

import {
  state, save, load, clearAll, pubById,
  isStarred, toggleStar, addPubToRoute, removeFromRoute, moveToFront, markRouteStale,
} from './store.js';
import { findPubs } from './overpass.js';
import { planRoute } from './route.js';
import { getRoadMatrix, cachedMatrixFor, projectedMatrixFor } from './matrix.js';
import {
  haversine, travelMinutes, formatDistance, formatTime,
  circleToPolygon, watchPosition, stopPosition, pointInPolygon,
} from './geo.js';
import { computeOncrawl, skipPub, unskipPub, markVisited } from './oncrawl.js';
import {
  initMap, setDraft, clearDraft, showArea, renderPois, renderRoute,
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
let solving = false;        // a Drive solve is in flight
let matrixHint = null;      // visible "road times unavailable — using crow" hint
let selectedPoiId = null;   // on-crawl: pub picked for the Location card

// ---- boot ---------------------------------------------------------------

load();

initMap($('#map'), {
  onMapClick: (latlng) => {
    if (placeMode) {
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

if (state.mode === 'oncrawl') {
  if (state.manualPos) {
    state.position = { ...state.manualPos, accuracy: 0, manual: true };
    ensureLocate();
  } else {
    startWatch();
  }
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
    stopWatch();
    state.position = null;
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

// The route as pub objects, in routeIds order.
function routePubsArr() {
  return state.routeIds.map(pubById).filter(Boolean);
}

// Pubs matching the current search filter (what the dropdown shows).
function filteredPubs() {
  const q = pubFilter.trim().toLowerCase();
  return q
    ? state.pois.filter((p) => (p.name || '').toLowerCase().includes(q) || (p.amenity || '') === q)
    : state.pois;
}

// Length + time of a pub path on the solved basis: road times from the cached
// OSRM matrix when solved with Drive, else straight-line (crow). Returns
// { km, min, label, road }.
function routeStats(pubs) {
  if (state.solveBasis === 'drive' && state.routeSolved && pubs.length > 1) {
    // Prefer the solved route's cached matrix (it still covers the remaining
    // route after visits/skips shrink it); fall back to an exact-set cache.
    const full = routePubsArr();
    const m = projectedMatrixFor(full, pubs) || cachedMatrixFor(pubs);
    if (m && m.durations && m.distances) {
      let sec = 0;
      let meters = 0;
      let ok = true;
      for (let i = 0; i < pubs.length - 1 && ok; i++) {
        const d = m.durations[i][i + 1];
        const dist = m.distances[i][i + 1];
        if (typeof d !== 'number' || !Number.isFinite(d) ||
            typeof dist !== 'number' || !Number.isFinite(dist)) ok = false;
        else { sec += d; meters += dist; }
      }
      if (ok) return { km: meters / 1000, min: sec / 60, label: 'OSRM driving times', road: true };
    }
  }
  let km = 0;
  for (let i = 0; i < pubs.length - 1; i++) km += haversine(pubs[i], pubs[i + 1]);
  return { km, min: travelMinutes(km, 'walking'), label: 'straight-line crow estimates', road: false };
}

// Distance/time for ONE leg (your position → a pub, or pub → pub).
// Drive basis: road times from the cached solved matrix when BOTH ends are
// POIs (position snapped to a pub, or any two route pubs). From a free
// GPS/manual point that one leg stays straight-line, computed at driving
// speed, and labelled as such. Crow basis: straight-line walking, as before.
// Returns { km, min, label, mode }.
function legStats(from, to, fromPub = null) {
  if (state.solveBasis === 'drive' && state.routeSolved) {
    if (fromPub && to && to.id) {
      const m = projectedMatrixFor(routePubsArr(), [fromPub, to]) ||
        cachedMatrixFor([fromPub, to]);
      const sec = m && m.durations && m.durations[0] ? m.durations[0][1] : null;
      const meters = m && m.distances && m.distances[0] ? m.distances[0][1] : null;
      if (typeof sec === 'number' && Number.isFinite(sec) &&
          typeof meters === 'number' && Number.isFinite(meters)) {
        return { km: meters / 1000, min: sec / 60, label: 'OSRM driving times', mode: 'drive' };
      }
    }
    const km = haversine(from, to);
    return { km, min: travelMinutes(km, 'driving'), label: 'straight-line · driving speed', mode: 'drive' };
  }
  const km = haversine(from, to);
  return { km, min: travelMinutes(km, 'walking'), label: 'straight-line crow estimates', mode: 'walk' };
}

// Drop route stops that fall outside the current area (after a redraw or a
// handle drag — "we can't go that far"). Returns how many were dropped.
function pruneRouteToArea() {
  if (!state.area || state.routeIds.length === 0) return 0;
  const ring = state.area.type === 'polygon'
    ? state.area.points
    : circleToPolygon(state.area.center, state.area.radius);
  const outside = state.routeIds.filter((id) => {
    const p = pubById(id);
    return p && !pointInPolygon(p.lat, p.lng, ring);
  });
  if (!outside.length) return 0;
  const drop = new Set(outside);
  state.routeIds = state.routeIds.filter((id) => !drop.has(id));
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
      // Star protection lives in store.removeFromRoute: it refuses starred ids.
      if (isStarred(id)) flashHint('Un-star to remove this stop first.');
      else removeFromRoute(id);
      save();
      render();
      break;
    case 'toggle-star': toggleStar(id); save(); render(); break;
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

// The only user-triggered solve. Crow: straight-line NN+2-opt, synchronous.
// Drive: OSRM road times (cached per pub-set); ANY failure falls back to crow
// with a visible hint — planning never blocks on the network.
async function solveRoute() {
  const pubs = routePubsArr();
  if (pubs.length < 2 || solving) return;
  solving = true;
  matrixHint = null;
  render();
  let basis = state.solveBasis;
  let order = null;
  if (basis === 'drive') {
    const res = await getRoadMatrix(pubs);
    if (res.ok) {
      order = planRoute(pubs, { durationMatrix: res.durations });
    } else {
      console.info('OSRM fallback:', res.reason);
      basis = 'crow';
      matrixHint = 'road times unavailable — using crow';
    }
  }
  if (!order) order = planRoute(pubs);
  state.routeIds = order.map((i) => pubs[i].id);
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
    state.routeIds = pois.map((p) => p.id);
    state.starredIds = [];
    state.visitedIds = [];
    state.skippedIds = [];
    state.solveBasis = 'crow';
    state.routeSolved = false;
    matrixHint = null;
    selectedPoiId = null;
    const order = planRoute(state.pois);
    state.routeIds = order.map((i) => state.pois[i].id);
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

  // route card
  const route = routePubsArr();
  $('#btn-start-crawl').disabled = route.length === 0;
  renderRouteSummary(route);
  renderRouteList(route);
  renderSolveControls();

  // map markers — ALL found POIs; out-of-route stay dimmed
  const routeIds = route.map((p) => p.id);
  const key = `planner|${routeIds.join(',')}|${state.starredIds.join(',')}|${state.pois.length}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      routeIds,
      starredIds: state.starredIds,
      onClick: (pub) => {
        // Marker click toggles route membership; starred stops are protected.
        if (state.routeIds.includes(pub.id)) {
          if (isStarred(pub.id)) flashHint('Un-star to remove this stop first.');
          else removeFromRoute(pub.id);
        } else {
          addPubToRoute(pub.id);
        }
        save();
        render();
      },
    });
    markerKey = key;
  }
  renderRoute(route); // the line follows routeIds live, solved or not
  renderSelection(null); // no selection in the planner — clear any leftover ring/lines
}

function pubRow(pub) {
  const inRoute = state.routeIds.includes(pub.id);
  const starred = isStarred(pub.id);
  const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
  const hours = pub.openingHours ? `<span class="hrs">${esc(pub.openingHours)}</span>` : '';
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
    // Follows the solved basis: road times from cache when solved with Drive.
    const s = routeStats(vm.routePubs);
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

  // alternatives — inside the next-stop box
  const altWrap = $('#alt-wrap');
  if (vm.alternatives.length === 0) {
    altWrap.hidden = true;
  } else {
    altWrap.hidden = false;
    $('#alt-list').innerHTML = vm.alternatives.map((a) => `
      <div class="alt-row">
        ${starBtn(a.pub)}
        <span class="alt-name">${esc(a.pub.name || 'Unnamed pub')}</span>
        <span class="alt-meta">${formatDistance(a.km, state.units)} · ${formatTime(a.min)} walk</span>
        <button class="btn tiny" type="button" data-action="force-next" data-id="${esc(a.pub.id)}">Go next</button>
      </div>`).join('');
  }

  // "Route from here" dropdown: tap a name to make that pub the selected
  // point (blue card + blue ring on the map); each row's red ✕ removes the
  // pub from the route (starred protected).
  $('#route-from-list').innerHTML = vm.routePubs.length
    ? vm.routePubs.map((p) => {
        const starred = isStarred(p.id);
        return `<div class="sel-row">
          <button class="sel-name" type="button" data-action="select-pub" data-id="${esc(p.id)}">${esc(p.name || 'unnamed')}</button>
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
      <div>💡 Dropping <strong>${esc(s.pub.name || 'this pub')}</strong> could save about ${formatTime(saveMin)}.</div>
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

  // map — ALL found POIs in both modes; out-of-route dimmed, nothing hidden
  const routeIds = vm.routePubs.map((p) => p.id);
  const key = `oncrawl|${routeIds.join(',')}|${state.visitedIds.join(',')}|${state.starredIds.join(',')}|${vm.nextHop?.id || ''}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      routeIds,
      visitedIds: state.visitedIds,
      starredIds: state.starredIds,
      highlightNextId: vm.nextHop?.id || null,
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
  // Blue selection ring + straight blue lines: selected point → next stop and
  // all alternatives. Cleared on deselect (sel null) or mode switch.
  const sel = selectedPoiId ? pubById(selectedPoiId) : null;
  const selTargets = sel
    ? [vm.nextHop, ...vm.alternatives.map((a) => a.pub)].filter((p) => p && p.id !== sel.id)
    : [];
  renderSelection(sel, selTargets);
  // The dashed "to next stop" leg is an on-crawl-only extra, always straight-line.
  renderRoute(vm.routePubs, { from: state.position });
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