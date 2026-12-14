// store.js — shared app state + localStorage persistence.
// `routeIds` is the single source of truth: the ordered route stops. The
// planner and the crawl both read it; nothing re-solves behind the user's back.

import { DEFAULT_DWELL_PER_STOP, DEFAULT_DWELL_DINNER } from './route.js';
export { DEFAULT_DWELL_PER_STOP, DEFAULT_DWELL_DINNER };

const STORAGE_KEY = 'tspiy.state.v1';

// Reserved route id for a hand-picked (non-POI) dinner point. A POI dinner is
// routed under its real pub id; state.dinner.poiId says which.
export const DINNER_ID = '@dinner';
export const START_ID = '@start'; // reserved matrix id for the depot node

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
  startPoint: null,         // {lat,lng} explicit start (depot). null → default: current location.
  dinner: null,             // dinner reservation: {poiId:id|null, point:{lat,lng}|null,
                            //   targetTime:'HH:MM'|null, startTime:'HH:MM'|null,
                            //   dwellPerStop, dwellDinner}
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
// Removing the DINNER stop removes the reservation too (v0.4: the dinner point
// is editable/removable, not star-protected — but a starred pub keeps its
// protection like any other until un-starred).
export function removeFromRoute(id) {
  if (isStarred(id)) return false;
  const i = state.routeIds.indexOf(id);
  if (i < 0) return false;
  state.routeIds.splice(i, 1);
  if (isDinnerStopId(id)) state.dinner = null;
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

// ---- start point & dinner reservation (v0.4) --------------------------------

// Is `id` the dinner stop? (hand-picked points route under DINNER_ID; a POI
// dinner routes under its real pub id, recorded in state.dinner.poiId)
export function isDinnerStopId(id) {
  if (!state.dinner) return false;
  return id === DINNER_ID || (!!state.dinner.poiId && id === state.dinner.poiId);
}

// Set the explicit start point (depot). null → the default follows current
// location; an explicit point never moves with the user.
export function setStartPoint(lat, lng) {
  state.startPoint = { lat, lng };
  markRouteStale();
}

export function clearStartPoint() {
  if (!state.startPoint) return false;
  state.startPoint = null;
  markRouteStale();
  return true;
}

// Place the dinner reservation. poiId: a found pub, or null for a hand-picked
// map point (kept in `point`, routed under DINNER_ID). Time/dwell settings
// survive re-placing; a hand-picked dinner keeps its route slot when re-tapped
// elsewhere, a POI dinner keeps its slot when already in the route.
export function setDinner(poiId, point) {
  const prev = state.dinner;
  const newId = poiId || DINNER_ID;
  const oldId = prev ? (prev.poiId || DINNER_ID) : null;
  if (oldId && oldId !== newId) {
    const i = state.routeIds.indexOf(oldId);
    if (i >= 0) state.routeIds.splice(i, 1);
  }
  state.dinner = {
    poiId: poiId || null,
    point: poiId ? null : (point || (prev && prev.point) || null),
    targetTime: prev ? prev.targetTime : null,
    startTime: prev ? (prev.startTime || null) : null, // null → default: now
    dwellPerStop: prev && Number.isFinite(prev.dwellPerStop) ? prev.dwellPerStop : DEFAULT_DWELL_PER_STOP,
    dwellDinner: prev && Number.isFinite(prev.dwellDinner) ? prev.dwellDinner : DEFAULT_DWELL_DINNER,
  };
  if (!state.routeIds.includes(newId)) state.routeIds.push(newId);
  markRouteStale();
}

// Cancel the reservation and take the dinner stop out of the route. The dinner
// point is NOT star-protected (spec v0.4), so this works even on a starred pub.
export function removeDinner() {
  if (!state.dinner) return false;
  const id = state.dinner.poiId || DINNER_ID;
  state.dinner = null;
  const i = state.routeIds.indexOf(id);
  if (i >= 0) state.routeIds.splice(i, 1);
  markRouteStale();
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
  migrateV04(data);
  return data;
}

// v0.4: start point + dinner reservation. Garbage or missing → null/defaults,
// never a crash. A POI dinner whose pub is no longer known is dropped; a
// surviving reservation is re-attached to the route if the stop went missing.
function migrateV04(data) {
  data.startPoint = validPoint(data.startPoint) ? point(data.startPoint) : null;
  const d = data.dinner;
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    const poiId = typeof d.poiId === 'string' && d.poiId ? d.poiId : null;
    // NOTE: don't name this `point` — it would shadow the point() helper below.
    const pt = validPoint(d.point) ? point(d.point) : null;
    const known = !poiId || (Array.isArray(data.pois) && data.pois.some((p) => p && p.id === poiId));
    if ((poiId || pt) && known) {
      data.dinner = {
        poiId,
        point: pt,
        targetTime: typeof d.targetTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.targetTime)
          ? d.targetTime
          : null,
        startTime: typeof d.startTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.startTime)
          ? d.startTime
          : null,
        dwellPerStop: dwell(d.dwellPerStop, DEFAULT_DWELL_PER_STOP),
        dwellDinner: dwell(d.dwellDinner, DEFAULT_DWELL_DINNER),
      };
      const id = poiId || DINNER_ID;
      if (!Array.isArray(data.routeIds)) data.routeIds = [];
      if (!data.routeIds.includes(id)) data.routeIds.push(id);
    } else {
      data.dinner = null;
    }
  } else {
    data.dinner = null;
  }
}

function validPoint(p) {
  return !!p && typeof p === 'object' && Number.isFinite(p.lat) && Number.isFinite(p.lng)
    && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}

function point(p) {
  return { lat: p.lat, lng: p.lng };
}

function dwell(v, def) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 600 ? Math.round(n) : def;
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
    startPoint: null,
    dinner: null,
  });
  try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
}
