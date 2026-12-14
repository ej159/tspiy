// store.js — shared app state + localStorage persistence.
// `routeIds` is the single source of truth: the ordered route stops. The
// planner and the crawl both read it; nothing re-solves behind the user's back.

const STORAGE_KEY = 'tspiy.state.v1';

export const state = {
  mode: 'planner',          // 'planner' | 'oncrawl'
  area: null,               // {type:'polygon',points:[[lat,lng],..]} | {type:'circle',center:{lat,lng},radius}
  pois: [],                 // [{id,name,lat,lng,amenity,openingHours}]
  routeIds: [],             // THE route: ordered stop ids. Single source of truth.
  starredIds: [],           // "must visit" pubs — protected from removal while starred
  routeSolved: false,       // routeIds is the result of the last Solve (else: stale)
  solveBasis: 'crow',       // what Solve used: 'crow' (straight-line) | 'drive' (OSRM road times)
  visitedIds: [],           // on-crawl: reached
  skippedIds: [],           // on-crawl: "not now" pool (stay in routeIds, re-addable)
  position: null,           // {lat,lng,accuracy,manual?} (transient)
  positionError: null,      // transient
  manualPos: null,          // on-crawl: position set by tapping the map or snapping to a pub
                            // ({lat,lng,snapId?}); persisted, overrides GPS until "Use GPS"
  units: 'km',              // distance display units: 'km' | 'mi' (minutes are always minutes)
};

export function pubById(id) {
  return state.pois.find((p) => p.id === id) || null;
}

// ---- stars -----------------------------------------------------------------

export function isStarred(id) {
  return state.starredIds.includes(id);
}

// Toggling a star is a planning edit: the solved order may no longer be what
// the user wants, so the route goes stale.
export function toggleStar(id) {
  const i = state.starredIds.indexOf(id);
  if (i >= 0) state.starredIds.splice(i, 1);
  else state.starredIds.push(id);
  markRouteStale();
}

// ---- route mutations ---------------------------------------------------------

export function markRouteStale() {
  state.routeSolved = false;
}

// Add a pub to the end of the route (planner dropdown / map click).
export function addPubToRoute(id) {
  if (state.routeIds.includes(id)) return false;
  state.routeIds.push(id);
  markRouteStale();
  return true;
}

// Remove a pub from the route. It stays in the found-pub dropdown (re-addable).
// Starred pubs are protected: they cannot be removed until un-starred.
export function removeFromRoute(id) {
  if (isStarred(id)) return false;
  const i = state.routeIds.indexOf(id);
  if (i < 0) return false;
  state.routeIds.splice(i, 1);
  markRouteStale();
  return true;
}

// Crawl progression ("Go next"): move a pub to the front of the remaining
// order. This is NOT a planning edit — it does not mark the route stale.
export function moveToFront(id) {
  const i = state.routeIds.indexOf(id);
  if (i <= 0) return false;
  state.routeIds.splice(i, 1);
  state.routeIds.unshift(id);
  return true;
}

// ---- persistence ---------------------------------------------------------------

export function save() {
  try {
    const { position, positionError, ...persist } = state;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persist));
  } catch (e) { /* storage unavailable / full — non-fatal */ }
}

// v0.1 -> v0.2 mapping, applied to whatever was persisted. Pure (testable).
export function migratePersisted(data) {
  if (!Array.isArray(data.routeIds) || data.routeIds.length === 0) {
    // v0.1 kept the selection in selectedIds; carry it over as the route.
    if (Array.isArray(data.selectedIds)) data.routeIds = data.selectedIds;
    else data.routeIds = [];
  }
  // v0.1 auto-optimised on selection change unless the user reordered by hand.
  if (typeof data.routeSolved !== 'boolean') {
    data.routeSolved = !data.routeManual && data.routeIds.length > 0;
  }
  data.solveBasis = data.solveBasis === 'drive' ? 'drive' : 'crow';
  data.units = data.units === 'mi' ? 'mi' : 'km';
  if (!Array.isArray(data.starredIds)) data.starredIds = [];
  for (const dead of ['selectedIds', 'hiddenIds', 'dismissedIds', 'forcedNextId', 'travelMode', 'routeManual']) {
    delete data[dead];
  }
  return data;
}

export function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const data = migratePersisted(JSON.parse(raw));
    Object.assign(state, data);
    state.position = null;
    state.positionError = null;
    return true;
  } catch (e) {
    return false;
  }
}

export function clearAll() {
  Object.assign(state, {
    mode: 'planner',
    area: null,
    pois: [],
    routeIds: [],
    starredIds: [],
    routeSolved: false,
    solveBasis: 'crow',
    visitedIds: [],
    skippedIds: [],
    manualPos: null,
    units: 'km',
  });
  try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
}