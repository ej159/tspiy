// app.js — wires state, map, routing and the two screens together.

import { state, save, load, clearAll, pubById } from './store.js';
import { findPubs } from './overpass.js';
import { planRoute } from './route.js';
import {
  haversine, travelMinutes, formatDistance, formatTime,
  circleToPolygon, watchPosition, stopPosition, pointInPolygon,
} from './geo.js';
import {
  computeOncrawl, dismissPub, skipPub, unskipPub, markVisited, setForcedNext,
} from './oncrawl.js';
import {
  initMap, setDraft, clearDraft, showArea, renderPois, renderRoute,
  renderPosition, addLocateControl, removeLocateControl,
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
let lastOptKey = null;      // selection key the current route was optimised for
let markerKey = '';         // skip marker re-render when nothing changed
let pubFilter = '';         // search-bar filter for the pub checklist (transient)
let clearArmed = false;     // "clear all": first click arms, second click confirms
let clearArmTimer = null;
let placeMode = false;      // on-crawl: next map tap sets "my position" manually

// ---- boot ---------------------------------------------------------------

load();
syncOptKey();

initMap($('#map'), {
  onMapClick: (latlng) => {
    if (placeMode) {
      setPositionManual(latlng.lat, latlng.lng);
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
$('#panel').addEventListener('change', onPanelChange);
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
  if (mode === 'oncrawl' && state.selectedIds.length === 0) {
    findMessage = '';
    render();
    flashHint('Select at least one pub before starting the crawl.');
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
// spot so a reload mid-crawl keeps it.
function setPositionManual(lat, lng) {
  state.position = { lat, lng, accuracy: 0, manual: true };
  state.manualPos = { lat, lng };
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

function syncOptKey() {
  const sel = state.selectedIds.map(pubById).filter(Boolean);
  lastOptKey = sel.length ? sel.map((p) => p.id).sort().join(',') : null;
}

// Best open-path order through the selected pubs. Re-optimises automatically
// when the selection changes, unless the user reordered by hand.
function plannerRoutePubs() {
  const sel = selectedPubs();
  if (sel.length === 0) return [];
  const key = sel.map((p) => p.id).sort().join(',');
  const routeKey = [...state.routeIds].sort().join(',');
  if (key !== lastOptKey || routeKey !== key) {
    const order = planRoute(sel);
    state.routeIds = order.map((i) => sel[i].id);
    state.routeManual = false;
    lastOptKey = key;
  }
  return state.routeIds.map(pubById).filter(Boolean);
}

function selectedPubs() {
  const sel = new Set(state.selectedIds);
  return state.pois.filter((p) => sel.has(p.id));
}

function visiblePois() {
  const hidden = new Set(state.hiddenIds);
  return state.pois.filter((p) => !hidden.has(p.id));
}

// Pubs matching the current search filter (what the checklist shows).
function filteredPubs() {
  const pois = visiblePois();
  const q = pubFilter.trim().toLowerCase();
  return q
    ? pois.filter((p) => (p.name || '').toLowerCase().includes(q) || (p.amenity || '') === q)
    : pois;
}

// "Select all" toggles the whole filtered set: select what's shown, or drop
// it from the selection when everything shown is already in.
function toggleSelectAll() {
  const shown = filteredPubs();
  if (!shown.length) return;
  const allIn = shown.every((p) => state.selectedIds.includes(p.id));
  if (allIn) {
    const ids = new Set(shown.map((p) => p.id));
    state.selectedIds = state.selectedIds.filter((id) => !ids.has(id));
    state.routeIds = state.routeIds.filter((id) => !ids.has(id));
  } else {
    for (const p of shown) {
      if (!state.selectedIds.includes(p.id)) state.selectedIds.push(p.id);
    }
  }
  save();
  render();
}

// Drop selected stops that fall outside the current area (after a redraw or a
// handle drag — "we can't go that far"). Returns how many were dropped.
function pruneRouteToArea() {
  if (!state.area || state.selectedIds.length === 0) return 0;
  const ring = state.area.type === 'polygon'
    ? state.area.points
    : circleToPolygon(state.area.center, state.area.radius);
  const outside = state.selectedIds.filter((id) => {
    const p = pubById(id);
    return p && !pointInPolygon(p.lat, p.lng, ring);
  });
  if (!outside.length) return 0;
  const drop = new Set(outside);
  state.selectedIds = state.selectedIds.filter((id) => !drop.has(id));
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
    case 'select-all': toggleSelectAll(); break;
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
    case 'move-up': moveRouteItem(id, -1); break;
    case 'move-down': moveRouteItem(id, 1); break;
    case 'reoptimize': lastOptKey = null; save(); render(); break;
    case 'start-crawl': setMode('oncrawl'); break;
    case 'travel': state.travelMode = mode; save(); render(); break;
    case 'visited': markVisited(state, id); afterCrawlAction(); break;
    case 'skip': skipPub(state, id); afterCrawlAction(); break;
    case 'dismiss': dismissPub(state, id); afterCrawlAction(); break;
    case 'force-next': setForcedNext(state, id); afterCrawlAction(); break;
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

function onPanelChange(e) {
  const el = e.target.closest('[data-action="toggle-pub"]');
  if (!el) return;
  const id = el.dataset.id;
  if (el.checked) {
    if (!state.selectedIds.includes(id)) state.selectedIds.push(id);
  } else {
    state.selectedIds = state.selectedIds.filter((x) => x !== id);
    state.routeIds = state.routeIds.filter((x) => x !== id);
  }
  save();
  render();
}

function afterCrawlAction() {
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
    state.hiddenIds = [];
    state.selectedIds = [];
    state.routeIds = [];
    state.routeManual = false;
    state.visitedIds = [];
    state.skippedIds = [];
    state.dismissedIds = [];
    state.forcedNextId = null;
    lastOptKey = null;
    loading = false;
    findMessage = pois.length
      ? `${pois.length} pub${pois.length === 1 ? '' : 's'} found — tick the ones you want.`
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
  state.routeManual = true;
  save();
  render();
}

function endCrawl() {
  state.visitedIds = [];
  state.skippedIds = [];
  state.dismissedIds = [];
  state.forcedNextId = null;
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

// Wipe everything — area, pub list, selection, route, crawl progress — and start over.
function doClearAll() {
  clearAll(); // store: reset state + drop the persisted copy
  drawMode = null;
  draftPoints = [];
  draftCenter = null;
  pubFilter = '';
  $('#pub-search').value = '';
  findMessage = '';
  loading = false;
  lastOptKey = null;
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
  const areaCard = $('#area-card');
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

  // pub list — the search bar filters the checklist; the map keeps showing everything
  const pois = visiblePois();
  const shown = filteredPubs();
  const q = pubFilter.trim();
  $('#pub-search').hidden = loading || !pois.length;
  $('#select-row').hidden = loading || !pois.length;
  const allShownIn = shown.length > 0 && shown.every((p) => state.selectedIds.includes(p.id));
  $('#btn-select-all').textContent = allShownIn
    ? `Deselect all (${shown.length})`
    : `Select all (${shown.length})`;
  const list = $('#pub-list');
  if (loading) {
    list.innerHTML = '<div class="hint">Searching Overpass…</div>';
  } else if (!pois.length) {
    list.innerHTML = findMessage ? `<div class="hint">${esc(findMessage)}</div>` : '';
  } else {
    const head = q
      ? `<div class="hint">${shown.length
          ? `Showing ${shown.length} of ${pois.length}`
          : `No pubs match &ldquo;${esc(pubFilter.trim())}&rdquo;`}</div>`
      : '';
    list.innerHTML = head + shown.map(pubRow).join('');
  }
  $('#pub-count').textContent = state.selectedIds.length
    ? `${state.selectedIds.length} selected`
    : '';

  // clear-all button: two-step arm/confirm
  const clearBtn = $('#btn-clear-all');
  clearBtn.disabled = loading || (!clearArmed && !state.area && !state.pois.length);
  clearBtn.textContent = clearArmed ? 'Tap again to clear everything' : 'Clear all';
  clearBtn.classList.toggle('armed', clearArmed);

  // route card
  const route = plannerRoutePubs();
  $('#btn-start-crawl').disabled = route.length === 0;
  renderRouteSummary(route);
  renderRouteList(route);
  renderTravelToggle();

  // map markers
  const routeIds = route.map((p) => p.id);
  const key = `planner|${state.selectedIds.join(',')}|${routeIds.join(',')}|${pois.length}`;
  if (key !== markerKey) {
    renderPois(pois, {
      selectedIds: state.selectedIds,
      routeIds,
      onClick: (pub) => {
        const i = state.selectedIds.indexOf(pub.id);
        if (i >= 0) {
          state.selectedIds.splice(i, 1);
          state.routeIds = state.routeIds.filter((x) => x !== pub.id);
        } else {
          state.selectedIds.push(pub.id);
        }
        save();
        render();
      },
    });
    markerKey = key;
  }
  renderRoute(route);
}

function pubRow(pub) {
  const checked = state.selectedIds.includes(pub.id);
  const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
  const hours = pub.openingHours ? `<span class="hrs">${esc(pub.openingHours)}</span>` : '';
  return `<label class="pub-row">
    <input type="checkbox" data-action="toggle-pub" data-id="${esc(pub.id)}" ${checked ? 'checked' : ''}>
    <span class="pub-name">${name}</span>
    <span class="badge">${pub.amenity === 'bar' ? 'bar' : 'pub'}</span>
    ${hours}
  </label>`;
}

function renderTravelToggle() {
  document.querySelectorAll('[data-action="travel"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.travelMode);
  });
}

function renderRouteSummary(route) {
  const el = $('#route-summary');
  if (route.length === 0) {
    el.innerHTML = '<span class="hint">Select pubs to build a route.</span>';
    return;
  }
  let km = 0;
  for (let i = 0; i < route.length - 1; i++) km += haversine(route[i], route[i + 1]);
  const min = travelMinutes(km, state.travelMode);
  el.innerHTML = `<strong>${route.length} ${route.length === 1 ? 'stop' : 'stops'}</strong> · ${formatDistance(km)} · ${formatTime(min)}
    <span class="hint">straight-line estimate</span>`;
}

function renderRouteList(route) {
  const el = $('#route-list');
  if (route.length === 0) { el.innerHTML = ''; return; }
  let prev = null;
  el.innerHTML = route.map((pub, i) => {
    const leg = prev ? formatDistance(haversine(prev, pub)) : '';
    prev = pub;
    const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
    return `<div class="route-row">
      <span class="route-num">${i + 1}</span>
      <span class="route-name">${name}</span>
      <span class="route-leg">${leg}</span>
      <span class="route-btns">
        <button class="btn tiny" data-action="move-up" data-id="${esc(pub.id)}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
        <button class="btn tiny" data-action="move-down" data-id="${esc(pub.id)}" ${i === route.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
      </span>
    </div>`;
  }).join('');
}

function renderOncrawl() {
  const vm = computeOncrawl(state);

  // Auto-visit: within ~40 m of the canonical next stop counts as "I'm here".
  if (vm.nextHop && state.position) {
    const dKm = haversine(state.position, vm.nextHop);
    if (dKm < 0.04) {
      markVisited(state, vm.nextHop.id);
      save();
      return render(); // recompute with it marked visited
    }
  }

  // progress + stats
  $('#crawl-progress').textContent =
    `${vm.visitedCount} of ${vm.totalCount} visited`;

  // location source: GPS watch vs a hand-placed position
  $('#btn-place-pos').textContent = placeMode ? 'Cancel' : 'Set on map';
  $('#btn-place-pos').classList.toggle('primary', placeMode);
  $('#pos-status').textContent = placeMode
    ? 'Tap the map to drop your position here.'
    : state.position && state.position.manual
      ? 'Position set manually — GPS is off.'
      : watchId != null
        ? (state.positionError ? 'GPS not available.' : 'Using GPS.')
        : 'No position yet.';

  const stats = $('#crawl-stats');
  if (!state.position) {
    stats.innerHTML = state.positionError
      ? `<span class="hint error">Location unavailable: ${esc(state.positionError)}</span>`
      : '<span class="hint">Waiting for your location…</span>';
  } else if (vm.done) {
    stats.innerHTML = '<span class="hint">That’s the last one — crawl complete! 🍻</span>';
  } else {
    stats.innerHTML = `<strong>${formatDistance(vm.remainingKm)}</strong> to go · ${formatTime(vm.remainingMin)} ${state.travelMode}`;
  }

  // next hop card
  const card = $('#next-hop-card');
  if (!state.position) {
    card.innerHTML = '<div class="hint">Next stop appears once we know where you are.</div>';
  } else if (vm.done) {
    card.innerHTML = '<div class="hint">No pubs left to visit.</div>';
  } else {
    const pub = vm.nextHop;
    const km = haversine(state.position, pub);
    const min = travelMinutes(km, state.travelMode);
    card.innerHTML = `
      <div class="hint">Next stop</div>
      <div class="next-name">${esc(pub.name || 'Unnamed ' + (pub.amenity || 'pub'))}</div>
      <div class="next-meta">${formatDistance(km)} · ${formatTime(min)} ${state.travelMode}</div>
      <div class="row">
        <button class="btn primary" data-action="visited" data-id="${esc(pub.id)}">I’m here ✓</button>
        <button class="btn" data-action="skip" data-id="${esc(pub.id)}">Skip for now</button>
        <button class="btn danger" data-action="dismiss" data-id="${esc(pub.id)}">Remove</button>
      </div>`;
  }

  // drop suggestion
  const banner = $('#suggestion-banner');
  if (vm.suggestion && state.position) {
    const s = vm.suggestion;
    const saveMin = travelMinutes(s.costKm, state.travelMode);
    banner.innerHTML = `
      <div>💡 Dropping <strong>${esc(s.pub.name || 'this pub')}</strong> could save about ${formatTime(saveMin)}.</div>
      <div class="row">
        <button class="btn small" data-action="dismiss" data-id="${esc(s.pub.id)}">Drop it</button>
      </div>`;
    banner.hidden = false;
  } else {
    banner.hidden = true;
    banner.innerHTML = '';
  }

  // alternatives
  const altEl = $('#alt-list');
  if (vm.alternatives.length === 0) {
    $('#alt-card').hidden = true;
  } else {
    $('#alt-card').hidden = false;
    altEl.innerHTML = vm.alternatives.map((a) => `
      <div class="alt-row">
        <span class="alt-name">${esc(a.pub.name || 'Unnamed pub')}</span>
        <span class="alt-meta">${formatDistance(a.km)} · ${formatTime(a.min)}</span>
        <button class="btn tiny" data-action="force-next" data-id="${esc(a.pub.id)}">Go next</button>
      </div>`).join('');
  }

  // remaining route order
  const orderEl = $('#route-order');
  orderEl.innerHTML = vm.routePubs.length
    ? vm.routePubs.map((p, i) => `<span class="order-chip">${i + 1}. ${esc(p.name || 'unnamed')}</span>`).join('')
    : '<span class="hint">—</span>';

  // skipped pool
  const skipEl = $('#skipped-list');
  $('#skip-card').hidden = vm.skippedPubs.length === 0;
  skipEl.innerHTML = vm.skippedPubs.map((p) =>
    `<button class="chip" data-action="unskip" data-id="${esc(p.id)}">↩ ${esc(p.name || 'unnamed')}</button>`
  ).join('');

  // map — dismissed pubs are gone from the crawl, don't show them
  const visibleOnCrawl = vm.selected.filter((p) => !state.dismissedIds.includes(p.id));
  const routeIds = vm.routePubs.map((p) => p.id);
  const key = `oncrawl|${routeIds.join(',')}|${vm.nextHop?.id || ''}|${visibleOnCrawl.map((p) => p.id).join(',')}`;
  if (key !== markerKey) {
    renderPois(visibleOnCrawl, {
      selectedIds: routeIds,
      routeIds,
      visitedIds: state.visitedIds,
      highlightNextId: vm.nextHop?.id || null,
    });
    markerKey = key;
  }
  renderRoute(vm.routePubs, { from: state.position });
  renderPosition(state.position);
}

// ---- helpers -------------------------------------------------------------

function formatRadius(m) {
  return m >= 1000 ? `${(m / 1000).toFixed(m % 1000 ? 1 : 0)} km` : `${m} m`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function flashHint(msg) {
  const el = $('#pub-count');
  el.textContent = msg;
  setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 4000);
}