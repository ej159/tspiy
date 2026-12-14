// store.js — shared app state + localStorage persistence.

const STORAGE_KEY = 'tspiy.state.v1';

export const state = {
  mode: 'planner',          // 'planner' | 'oncrawl'
  travelMode: 'walking',    // 'walking' | 'driving'
  area: null,               // {type:'polygon',points:[[lat,lng],..]} | {type:'circle',center:{lat,lng},radius}
  pois: [],                 // [{id,name,lat,lng,amenity,openingHours}]
  hiddenIds: [],            // POIs the user dismissed from the candidate list
  selectedIds: [],          // pubs included in the crawl
  routeIds: [],             // planner route order (ids)
  routeManual: false,       // user reordered by hand -> stop auto-optimising
  visitedIds: [],           // on-crawl: reached
  skippedIds: [],           // on-crawl: "not now" pool
  dismissedIds: [],         // on-crawl: removed for good
  forcedNextId: null,       // on-crawl: user-chosen next stop (overrides optimiser)
  position: null,           // {lat,lng,accuracy,manual?} (transient)
  positionError: null,      // transient
  manualPos: null,          // on-crawl: position set by tapping the map (persisted;
                            // overrides GPS until the user presses "Use GPS")
};

export function pubById(id) {
  return state.pois.find((p) => p.id === id) || null;
}

export function visiblePois() {
  const hidden = new Set(state.hiddenIds);
  return state.pois.filter((p) => !hidden.has(p.id));
}

export function selectedPubs() {
  const sel = new Set(state.selectedIds);
  return state.pois.filter((p) => sel.has(p.id));
}

// Pubs still to visit on the crawl (not visited / skipped / dismissed).
export function activePubs() {
  const done = new Set([...state.visitedIds, ...state.skippedIds, ...state.dismissedIds]);
  return selectedPubs().filter((p) => !done.has(p.id));
}

export function save() {
  try {
    const { position, positionError, ...persist } = state;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persist));
  } catch (e) { /* storage unavailable / full — non-fatal */ }
}

export function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    Object.assign(state, data);
    state.position = null;
    state.positionError = null;
    return true;
  } catch (e) {
    return false;
  }
}

// Reset crawl progress + selection but keep the found POIs and the area.
export function resetCrawl() {
  state.selectedIds = [];
  state.routeIds = [];
  state.routeManual = false;
  state.visitedIds = [];
  state.skippedIds = [];
  state.dismissedIds = [];
  state.forcedNextId = null;
}

export function clearAll() {
  Object.assign(state, {
    mode: 'planner',
    area: null,
    pois: [],
    hiddenIds: [],
    selectedIds: [],
    routeIds: [],
    routeManual: false,
    visitedIds: [],
    skippedIds: [],
    dismissedIds: [],
    forcedNextId: null,
  });
  try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
}