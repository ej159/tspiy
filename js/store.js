// store.js — shared app state + localStorage persistence.
// `routeIds` is the single source of truth for THE TOUR. v0.4.2 (the OP
// planner): routeIds is the PLAN'S OUTPUT — "Plan tour" selects the
// max-count subset of the candidate pool (found pubs − exclusions −
// role-locked) within the start→finish-by budget and writes the tour here.
// The planner and the crawl both read it; nothing re-solves behind the
// user's back.

import { DEFAULT_DWELL_PER_STOP, DEFAULT_DWELL_DINNER, DEFAULT_DWELL_START } from './route.js';
export { DEFAULT_DWELL_PER_STOP, DEFAULT_DWELL_DINNER, DEFAULT_DWELL_START };

const STORAGE_KEY = 'tspiy.state.v1';

// Reserved route id for a hand-picked (non-POI) dinner point. A POI dinner is
// routed under its real pub id; state.dinner.poiId says which.
export const DINNER_ID = '@dinner';
export const START_ID = '@start'; // reserved matrix id for the depot node

export const state = {
  mode: 'planner',          // 'planner' | 'oncrawl'
  area: null,               // {type:'polygon',points:[[lat,lng],..]} | {type:'circle',center:{lat,lng},radius}
  pois: [],                 // [{id,name,lat,lng,amenity,openingHours}]
  routeIds: [],             // THE tour: the planned order of stop ids — the Plan
                            // tour's output (v0.4.2). Before the first plan it may
                            // be empty or hold pre-plan candidates (v0.4.1 saves).
  excludedIds: [],          // v0.4.2: pubs the user ✕'d out of candidacy (the
                            // candidate pool = found − these − role-locked). Add
                            // re-includes them.
  starredIds: [],           // "must visit" pubs — mandatory in every planned tour
  pinnedIds: [],            // v0.4.12: "undropped" pubs — ONE-SHOT pins from the
                            // dropped list: forced into the mandatory tier of the
                            // NEXT Plan tour, then spent (doPlanTour clears them;
                            // Find and Clear all clear them too).
  routeSolved: false,       // routeIds is the result of the last Plan tour (else: stale)
  solveBasis: 'drive',      // v0.4.10: DRIVE is the default kind of distance — 'drive' (OSRM road
                            // times, crow fallback when unavailable) | 'crow' (straight-line)
  solver: 'tsp',            // v0.4.11: 'tsp' (visit ALL pool points; default) | 'op'
                            // (orienteering: max-count subset that fits the budget)
  visitedIds: [],           // on-crawl: reached
  skippedIds: [],           // on-crawl: "not now" pool (stay in routeIds, re-addable)
  units: 'mi',              // v0.4.10: miles are the default — 'km' | 'mi' (minutes are always minutes)
  startPoint: null,         // explicit start (depot): {lat,lng,poiId:id|null}. null → no
                            // explicit start (degraded open-path mode: the route's first
                            // stop serves as stop 1). poiId: a found pub serving as the
                            // start — it leaves the visitable pool (v0.4.1) until the role is removed.
  startPlan: null,          // start time constraint + dwell (v0.4.1):
                            // {targetTime:'HH:MM'|null, dwell:minutes} — the start's target
                            // time absorbs the old crawl-start-time input; the simulation
                            // departs at targetTime + dwell.
  dwellPerStop: DEFAULT_DWELL_PER_STOP, // v0.4.9: THE per-stop dwell — the start
                            // card's "Per stop" input. ONE source for the plan's
                            // budget dwell AND the check-in countdown (the old
                            // crawlSettings.dwellMin is gone — no second dwell).
  endTime: null,            // v0.4.2: the "finish by" bound, 'HH:MM' or null (= midnight
                            // default). You must be able to DEPART the last pub by then (the
                            // walk home is untimed); a bound behind the start reads across midnight.
  dinner: null,             // dinner reservation: {poiId:id|null, point:{lat,lng}|null,
                            //   timeMode:'fixed'|'range', targetTime:'HH:MM'|null,
                            //   rangeStart/rangeEnd:'HH:MM'|null, dwellPerStop, dwellDinner}
  // v0.4.8: check-in/check-out stays. checkIn = the open stay {id, at(ms)};
  // visitLog = finished stays [{id, in, out}] (out−in = the logged duration);
  // travelDue = {toId, at(ms)} — the planned arrival deadline for the next
  // stop (set on check-out from the leg time; alarms when it passes unmet).
  checkIn: null,
  visitLog: [],
  travelDue: null,
  // v0.5 item b: when the crawl BEGAN (ms epoch, set by crawlStart) — the
  // whole-crawl elapsed timer reads THIS (persisted, reload-safe), never a
  // running in-memory counter. Null before Start / after End crawl; migrated
  // from the first stay evidence on old saves (migrateV050).
  crawlStartedAt: null,
  // v0.6 item 1 / v0.7.0: the pairwise-ranking record. comparisons = THIS
  // crawl's answered comparisons [{a, b, win, at}] (per-crawl: End crawl /
  // Clear all wipe them). The v0.6 alarm prompt's rankSession is RETIRED in
  // v0.7.0 (migrateV070 cleans it from old saves) — comparisons happen on the
  // Rank tab now. The cross-crawl preference memory (pubPrefs, item 4) folds
  // in as comparisons are recorded (js/ranking.js recordComparison).
  comparisons: [],
  // v0.6 item 4: the CROSS-CRAWL preference memory — pub id → {w, l, t}
  // (wins/losses/ties from every comparison ever answered). Folded in by
  // js/ranking.js recordComparison; survives End crawl AND Clear all (it is a
  // preference, like crawlSettings); feeds the OP solver's drop choice as a
  // tie-break only (route.js planTour opts.prefScores).
  pubPrefs: {},
  // v0.7.0: the Rank tab's Visited-only toggle (persisted, default off) — narrows
  // the ranking universe (matrix + list + graph) to the visited stops. A UI
  // preference, so it survives End crawl / Clear all like crawlSettings; old
  // saves have no key → the default (off) applies via Object.assign in load().
  rankVisitedOnly: false,
  // v0.8.0: the Cloudflare Worker URL for the Google-ratings lookup (Plan pane →
  // "Google ratings ▾"). '' = the feature is FULLY OFF — no fetches, no badges,
  // no attribution anywhere. A setup preference like units/crawlSettings: it is
  // NOT in clearAll's reset list, so it survives End crawl and Clear all.
  ratingsWorkerUrl: '',
  // v0.9.0 item 3: the off-route map visibility — 'show' (every found pub, the
  // default) | 'dim' (fade the found pubs that are NOT on the tour) | 'hide'
  // (drop them from the map). A map preference like rankVisitedOnly: NOT in
  // clearAll's reset list, so it survives End crawl and Clear all; old saves
  // have no key → the default applies via Object.assign in load().
  offRouteView: 'show',
  // v0.4.10 item 4, v0.4.11 item 3: the four-state crawl machine. ONE big
  // button (in the green Current-location box) moves the crawl: 'start'
  // --Start--> 'drinking' AT STOP 1 (the start pub; no travel leg)
  // --Hit the Road--> 'travelling' --Arrived--> 'drinking'@2 … --Finish!
  // (last stop)--> 'done' (terminal). The stays are still
  // checkInStop/checkOutStop; the phase is the machine's position in the
  // cycle. Persisted (a mid-crawl reload restores it); derived from the
  // v0.4.8/9 fields on old saves.
  crawlPhase: 'start',
  crawlSettings: {          // v0.4.8: minimal crawl settings (no framework)
    stayAlarmMin: 5,        // alarm when the dwell countdown has this long left
    // v0.4.9: dwellMin is GONE — the check-in countdown reads state.dwellPerStop
    // (the start card's "Per stop" input, the plan's budget dwell). One source.
    // v0.4.11: autoCheckin is GONE — GPS is gone with it.
    // v0.7.0: rankQuestions is GONE — comparisons happen on the Rank tab now.
  },
};

export function pubById(id) {
  return state.pois.find((p) => p.id === id) || null;
}

// ---- stars -----------------------------------------------------------------

export function isStarred(id) {
  return state.starredIds.includes(id);
}

// Toggling a star is a planning edit: the solved order may no longer be what
// the user wants, so the route goes stale. Starring ALSO un-excludes: a star
// is a must-visit, and an old ✕ must never keep it out of the planned tour
// (starred beats exclusion — v0.4.8).
export function toggleStar(id) {
  const i = state.starredIds.indexOf(id);
  if (i >= 0) {
    state.starredIds.splice(i, 1);
  } else {
    state.starredIds.push(id);
    const j = state.excludedIds.indexOf(id);
    if (j >= 0) state.excludedIds.splice(j, 1);
  }
  markRouteStale();
}

// v0.9.0 item 3 (the Find-chain audit): Find replaces the pool wholesale, but
// two things belong to the PUB, not the search — the star (the must-visit
// intent; the solver's mandatory tier) and the Google placeId (the ratings
// identity — Overpass never returns one, the v0.8.0 wrinkle). Both ride along
// by id when the pub is found again; a pub the new pool does not carry loses
// them (a different area keeps no stars). Pure — unit-tested against the real
// import → star → find → plan chain.
export function refindPool(newPois, oldPois, oldStarredIds) {
  const byId = new Map();
  for (const p of oldPois || []) if (p && p.id) byId.set(p.id, p);
  const pois = (newPois || []).map((p) => {
    if (!p || !p.id) return p;
    if (typeof p.placeId === 'string' && p.placeId) return p; // already carries one
    const old = byId.get(p.id);
    return old && typeof old.placeId === 'string' && old.placeId
      ? { ...p, placeId: old.placeId }
      : p;
  });
  const found = new Set(pois.map((p) => p && p.id));
  const starredIds = (oldStarredIds || []).filter((id) => found.has(id));
  return { pois, starredIds };
}

// ---- pins: "undrop" a pub the last plan dropped (v0.4.12) -------------------

// A dropped pub is NOT excluded — it stays a candidate the solver left out for
// budget reasons (there is no exclusion list to clear). So "undrop" means:
// FORCE this pub into the NEXT plan — it joins the mandatory tier (starred +
// dinner + pinned are never dropped; if they cannot fit the plan says
// INFEASIBLE instead of silently dropping them). Pins are ONE-SHOT: doPlanTour
// spends them after the plan runs. Pinning un-excludes (a pin, like a star,
// beats an old ✕).
export function isPinned(id) {
  return state.pinnedIds.includes(id);
}

export function togglePin(id) {
  const i = state.pinnedIds.indexOf(id);
  if (i >= 0) {
    state.pinnedIds.splice(i, 1);
  } else {
    state.pinnedIds.push(id);
    const j = state.excludedIds.indexOf(id);
    if (j >= 0) state.excludedIds.splice(j, 1);
  }
  markRouteStale();
}

// ---- role-locked pubs: pool exclusion (v0.4.1) -------------------------------

// A found pub serving as the dinner spot or the start LEAVES THE VISITABLE
// POOL: it only serves that role and is not also visited as a regular stop.
// Removing the role returns it to the pool (available to add back). A starred
// pub keeps its star through a role change — the star still protects it as a
// regular stop once it's back in the pool; the roles themselves are never
// star-protected (removeDinner/clearStart work on starred pubs).
export function dinnerSpotId() {
  return state.dinner ? (state.dinner.poiId || DINNER_ID) : null;
}

export function startPoiId() {
  return state.startPoint && state.startPoint.poiId ? state.startPoint.poiId : null;
}

// Is `id` locked into the dinner/start role (and therefore out of the pool)?
export function isRoleLocked(id) {
  return id === dinnerSpotId() || id === startPoiId();
}

// ---- route mutations ---------------------------------------------------------

export function markRouteStale() {
  state.routeSolved = false;
}

// ---- candidate pool (v0.4.2 OP planner) --------------------------------------

// The candidate pool is found pubs − exclusions − role-locked pubs (see
// isRoleLocked). routeIds is the PLAN'S OUTPUT, so these verbs edit CANDIDACY,
// not the tour — with one exception: excluding a pub also pulls it out of the
// CURRENT tour, so the live view reflects it at once (the next Plan tour
// re-plans without it).

// Re-include a pub as a candidate (the Add verb). Refused for role-locked
// pubs (pool exclusion): the start pub serves its role only. Already a
// candidate → true, no-op.
export function includePub(id) {
  if (isRoleLocked(id)) return false;
  const i = state.excludedIds.indexOf(id);
  if (i < 0) return true;
  state.excludedIds.splice(i, 1);
  markRouteStale();
  return true;
}

// Exclude a pub from candidacy (the ✕ Remove verb). Starred pubs are
// protected (mandatory): refusal until un-starred. The dinner stop is handled
// by the caller (removeDinner cancels the reservation). Also leaves the
// current tour so the live view drops it immediately.
export function excludePub(id) {
  if (isStarred(id)) return false;
  if (isRoleLocked(id)) return false;
  if (!state.excludedIds.includes(id)) state.excludedIds.push(id);
  // v0.4.12: exclusion beats a pending undrop pin — the last action wins.
  const p = state.pinnedIds.indexOf(id);
  if (p >= 0) state.pinnedIds.splice(p, 1);
  const i = state.routeIds.indexOf(id);
  if (i >= 0) state.routeIds.splice(i, 1);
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

// ---- start point & dinner reservation (v0.4, constrained in v0.4.1) ---------

// Is `id` the dinner stop? (hand-picked points route under DINNER_ID; a POI
// dinner routes under its real pub id, recorded in state.dinner.poiId)
export function isDinnerStopId(id) {
  if (!state.dinner) return false;
  return id === DINNER_ID || (!!state.dinner.poiId && id === state.dinner.poiId);
}

// Set the explicit start point (depot). poiId: a found pub serving as the
// start (it leaves the visitable pool AND the route — one pub, one role);
// null for a map point / the GPS default. An explicit start never moves with
// the user. Refused when the pub already serves as dinner (one pub, one
// role) — the caller flashes why.
export function setStartPoint(lat, lng, poiId = null) {
  if (poiId && state.dinner && state.dinner.poiId === poiId) return false;
  state.startPoint = { lat, lng, poiId: poiId || null };
  if (poiId) {
    // Pool exclusion: the pub is not also visited as a regular stop. A star
    // does not block the role change — it stays on the pub for its future
    // route membership (spec: a starred pub chosen as start counts via the role).
    const i = state.routeIds.indexOf(poiId);
    if (i >= 0) state.routeIds.splice(i, 1);
  }
  markRouteStale();
  return true;
}

export function clearStartPoint() {
  if (!state.startPoint) return false;
  state.startPoint = null; // the pub (if any) returns to the pool
  markRouteStale();
  return true;
}

// Start time constraint + dwell (v0.4.1). targetTime: 'HH:MM' or null (the
// crawl-start anchor — the simulation departs at targetTime + dwell). Like
// v0.4's time edits, these do NOT mark the route stale: the simulation reports
// feasibility, and Solve re-optimises against the window when asked.
export function setStartPlan(patch) {
  if (!state.startPlan) state.startPlan = { targetTime: null, dwell: DEFAULT_DWELL_START };
  if (patch.targetTime !== undefined) state.startPlan.targetTime = patch.targetTime;
  if (patch.dwell !== undefined) state.startPlan.dwell = patch.dwell;
}

// The "finish by" bound (v0.4.2): 'HH:MM' or null (= the midnight default).
// Like the other time inputs it does NOT mark the route stale — the simulation
// reports feasibility, and Plan tour re-plans against the budget when asked.
export function setEndTime(v) {
  state.endTime = timeStr(v) || null;
}

// Place the dinner reservation. poiId: a found pub (it leaves the visitable
// pool — v0.4.1), or null for a hand-picked map point (kept in `point`,
// routed under DINNER_ID). Time/dwell settings survive re-placing; a hand-
// picked dinner keeps its route slot when re-tapped elsewhere, a POI dinner
// keeps its slot when already in the route. Refused when the pub already
// serves as the start (one pub, one role).
export function setDinner(poiId, point) {
  if (poiId && state.startPoint && state.startPoint.poiId === poiId) return false;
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
    timeMode: prev && prev.timeMode === 'range' ? 'range' : 'fixed',
    targetTime: prev ? prev.targetTime : null,
    rangeStart: prev ? (prev.rangeStart || null) : null,
    rangeEnd: prev ? (prev.rangeEnd || null) : null,
    dwellDinner: prev && Number.isFinite(prev.dwellDinner) ? prev.dwellDinner : DEFAULT_DWELL_DINNER,
  };
  if (!state.routeIds.includes(newId)) state.routeIds.push(newId);
  markRouteStale();
  return true;
}

// Cancel the reservation and take the dinner stop out of the route. The dinner
// point is NOT star-protected (spec v0.4), so this works even on a starred pub;
// the pub returns to the visitable pool (v0.4.1), star and all.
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
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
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
  // v0.4.10: Drive and miles are the DEFAULTS — a saved 'crow'/'km' is a user
  // choice and is kept; missing/garbage falls to the new default.
  data.solveBasis = data.solveBasis === 'crow' ? 'crow' : 'drive';
  data.units = data.units === 'km' ? 'km' : 'mi';
  if (!Array.isArray(data.starredIds)) data.starredIds = [];
  if (!Array.isArray(data.pinnedIds)) data.pinnedIds = []; // v0.4.12
  for (const dead of ['selectedIds', 'hiddenIds', 'dismissedIds', 'forcedNextId', 'travelMode', 'routeManual']) {
    delete data[dead];
  }
  migrateV041(data);
  migrateV042(data);
  migrateV048(data);
  migrateV049(data);
  migrateV0410(data);
  migrateV0411(data);
  migrateV050(data);
  migrateV060(data);
  migrateV070(data);
  migrateV080(data);
  migrateV090(data);
  return data;
}

// 'HH:MM' or null.
function timeStr(v) {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null;
}

// v0.4.1: dinner joins the optimisation as a constrained free point; the start
// gains a time constraint + dwell and can be a found pub. Garbage or missing →
// null/defaults, never a crash. A POI dinner/start whose pub is no longer known
// loses the role but keeps any point; a surviving reservation is re-attached to
// the route if the stop went missing. The old crawl-start-time input
// (dinner.startTime) is absorbed into startPlan.targetTime.
function migrateV041(data) {
  // -- start point (now with an optional poiId) --
  const sp = data.startPoint;
  let startPoi = null;
  if (validPoint(sp)) {
    startPoi = typeof sp.poiId === 'string' && sp.poiId ? sp.poiId : null;
    const known = !startPoi || (Array.isArray(data.pois) && data.pois.some((p) => p && p.id === startPoi));
    if (!known) startPoi = null;
  }
  // -- dinner (validated first: the legacy start time lives on it) --
  const d = data.dinner;
  let legacyStart = null;
  let dinnerPoi = null;
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    dinnerPoi = typeof d.poiId === 'string' && d.poiId ? d.poiId : null;
    // NOTE: don't name this `point` — it would shadow the point() helper below.
    const pt = validPoint(d.point) ? point(d.point) : null;
    const known = !dinnerPoi || (Array.isArray(data.pois) && data.pois.some((p) => p && p.id === dinnerPoi));
    legacyStart = timeStr(d.startTime);
    if ((dinnerPoi || pt) && known) {
      data.dinner = {
        poiId: dinnerPoi,
        point: pt,
        timeMode: d.timeMode === 'range' ? 'range' : 'fixed',
        targetTime: timeStr(d.targetTime),
        rangeStart: timeStr(d.rangeStart),
        rangeEnd: timeStr(d.rangeEnd),
        dwellPerStop: dwell(d.dwellPerStop, DEFAULT_DWELL_PER_STOP),
        dwellDinner: dwell(d.dwellDinner, DEFAULT_DWELL_DINNER),
      };
      const id = dinnerPoi || DINNER_ID;
      if (!Array.isArray(data.routeIds)) data.routeIds = [];
      if (!data.routeIds.includes(id)) data.routeIds.push(id);
    } else {
      data.dinner = null;
      dinnerPoi = null;
    }
  } else {
    data.dinner = null;
  }
  // -- start plan: target time + dwell; legacy crawl-start time absorbed --
  const sp2 = data.startPlan;
  data.startPlan = {
    targetTime: timeStr(sp2 && sp2.targetTime) || legacyStart,
    dwell: dwell(sp2 && sp2.dwell, DEFAULT_DWELL_START),
  };
  // one pub, one role: if a stale save had the same pub as start AND dinner,
  // the start keeps its point but loses the pub role.
  if (startPoi && startPoi === dinnerPoi) startPoi = null;
  data.startPoint = validPoint(sp) ? { lat: sp.lat, lng: sp.lng, poiId: startPoi } : null;
}

// v0.4.2: the OP planner adds the candidate-pool exclusions and the
// "finish by" bound. routeIds keeps whatever it held — under v0.4.1 it was
// the user's curated route, now it is the planned tour's output; either way
// it stays usable (the planner reads it, the first Plan tour overwrites it).
// Garbage or missing → defaults, never a crash.
function migrateV042(data) {
  data.excludedIds = Array.isArray(data.excludedIds)
    ? data.excludedIds.filter((x) => typeof x === 'string' && x)
    : [];
  data.endTime = timeStr(data.endTime); // missing/garbage → null (midnight default)
}

// v0.4.8: check-in/check-out stays. Old saves have none of it → defaults.
// visitLog keeps only well-formed entries; crawlSettings falls back to the
// defaults (auto check-in ON, 5 min alarm threshold, 45 min dwell).
function migrateV048(data) {
  data.visitLog = Array.isArray(data.visitLog)
    ? data.visitLog.filter((e) => e && typeof e === 'object'
        && typeof e.id === 'string' && e.id
        && Number.isFinite(e.in) && Number.isFinite(e.out))
    : [];
  const c = data.checkIn;
  if (c && typeof c === 'object' && typeof c.id === 'string' && c.id
      && Number.isFinite(c.at)) {
    data.checkIn = { id: c.id, at: c.at };
    // v0.5 item c: the "give me more time" extension rides on the open stay —
    // preserve it across a reload (validated: 1..240 min; garbage drops it).
    if (Number.isFinite(c.extraMin) && c.extraMin > 0) {
      data.checkIn.extraMin = Math.min(240, Math.round(c.extraMin));
    }
  } else {
    data.checkIn = null;
  }
  const t = data.travelDue;
  data.travelDue = t && typeof t === 'object' && typeof t.toId === 'string' && t.toId
    && Number.isFinite(t.at) ? { toId: t.toId, at: t.at } : null;
  const cs = data.crawlSettings && typeof data.crawlSettings === 'object' ? data.crawlSettings : {};
  data.crawlSettings = {
    // Carry forward-compatible fields through — the known fields below are
    // normalized exactly as before (retired fields go with migrateV070).
    ...cs,
    autoCheckin: cs.autoCheckin !== false, // default ON
    stayAlarmMin: cs.stayAlarmMin != null ? dwell(cs.stayAlarmMin, 5) : 5,
    dwellMin: cs.dwellMin != null ? dwell(cs.dwellMin, 45) : 45,
  };
}

// v0.4.9: ONE per-stop dwell — state.dwellPerStop (the start card's "Per
// stop" input; the plan's budget dwell AND the check-in countdown). Old saves
// kept the value on the dinner reservation (only when a dinner was set) or
// nowhere; the countdown's crawlSettings.dwellMin is gone. Promote the old
// value (validated), then retire both old homes. travelDue keeps its v0.4.8
// {toId, at} shape — the v0.4.9 leg-time fields (leftAt/min) are additive and
// simply absent on old saves (the late alarm works on `at`; the travel timer
// hides until the next check-out).
function migrateV049(data) {
  const d = data.dinner;
  // `dwell(null, def)` returns 0 (Number(null) is a valid in-range number), so
  // "missing" must be `undefined`, not `null`, to reach the default.
  const raw = data.dwellPerStop != null ? data.dwellPerStop : (d ? d.dwellPerStop : undefined);
  data.dwellPerStop = dwell(raw, DEFAULT_DWELL_PER_STOP);
  if (d) delete d.dwellPerStop;
  if (data.crawlSettings && typeof data.crawlSettings === 'object') {
    delete data.crawlSettings.dwellMin;
  }
}

// v0.4.10 item 4: the four-state crawl machine. Old saves predate crawlPhase —
// derive it from the v0.4.8/9 stay state so a mid-crawl reload lands in the
// right phase: an open stay is Drinking; a travel deadline (or any visited stop
// with neither an open stay nor a deadline — between stops, leg time unknown)
// is Travelling; otherwise the crawl has not begun. A save that already carries
// a valid phase (re-saved by v0.4.10+) is left untouched.
function migrateV0410(data) {
  const p = data.crawlPhase;
  if (p === 'start' || p === 'travelling' || p === 'drinking' || p === 'done') return;
  data.crawlPhase = data.checkIn
    ? 'drinking'
    : data.travelDue
      ? 'travelling'
      : (Array.isArray(data.visitedIds) && data.visitedIds.length) ? 'travelling'
        : 'start';
}

// v0.4.11 item 1: GPS/position is GONE — strip the dead fields so old saves
// load clean, and item 2: the solver toggle defaults to 'tsp' (a saved 'op'
// is kept). autoCheckin dies with GPS; stayAlarmMin survives (travel timer).
function migrateV0411(data) {
  delete data.position;
  delete data.positionError;
  delete data.manualPos;
  if (data.crawlSettings && typeof data.crawlSettings === 'object') {
    delete data.crawlSettings.autoCheckin;
  }
  data.solver = data.solver === 'op' ? 'op' : 'tsp';
}

// v0.5 item b: crawlStartedAt — the whole-crawl elapsed timer's source. Old
// saves predate the field: DERIVE it from the earliest stay evidence so a
// mid-crawl reload keeps counting from the real start (an open stay's check-in
// IS the first check-in — crawlStart checks in at stop 1 immediately; else the
// first logged stay's `in`). A save with no crawl evidence yet gets null (the
// elapsed line hides until Start). Garbage values are replaced, never kept.
function migrateV050(data) {
  const t = data.crawlStartedAt;
  if (Number.isFinite(t) && t > 0) return; // a valid saved value stands
  const c = data.checkIn;
  const log = Array.isArray(data.visitLog) ? data.visitLog : [];
  const derived = c && Number.isFinite(c.at) ? c.at
    : log.length && Number.isFinite(log[0].in) ? log[0].in
      : null;
  data.crawlStartedAt = derived;
}

// v0.6 item 1 / v0.7.0: the ranking record. Old saves have none → defaults.
// comparisons: this crawl's answered pairwise comparisons — garbage entries
// dropped, the rest kept (js/ranking.js validates again at use). The v0.6
// alarm prompt's rankSession and crawlSettings.rankQuestions are RETIRED in
// v0.7.0 (migrateV070 cleans them) — they are NOT validated here any more.
function migrateV060(data) {
  data.comparisons = Array.isArray(data.comparisons)
    ? data.comparisons.filter((c) => c && typeof c === 'object'
        && typeof c.a === 'string' && c.a
        && typeof c.b === 'string' && c.b && c.a !== c.b
        && (c.win === 'a' || c.win === 'b' || c.win === 'tie'))
    : [];
  // pubPrefs: id → {w,l,t}. Garbage records drop; '@' pseudo-stop keys never
  // belong here (the engine excludes them — they are not future candidates).
  // All-zero records carry no signal and are dropped too.
  const pp = data.pubPrefs;
  data.pubPrefs = {};
  if (pp && typeof pp === 'object' && !Array.isArray(pp)) {
    for (const [id, rec] of Object.entries(pp)) {
      if (!id || id.startsWith('@') || !rec || typeof rec !== 'object') continue;
      const w = Math.max(0, Math.floor(Number(rec.w) || 0));
      const l = Math.max(0, Math.floor(Number(rec.l) || 0));
      const t = Math.max(0, Math.floor(Number(rec.t) || 0));
      if (w + l + t > 0) data.pubPrefs[id] = { w, l, t };
    }
  }
}

// v0.7.0 item 3: retire the v0.6 alarm-prompt machinery. rankSession (the live
// prompt state) and crawlSettings.rankQuestions (the per-alarm question budget)
// are gone — comparisons happen on the Rank tab now (js/rankinggraph.js bands +
// chart). Clean both from saved state. NEVER touch comparisons/pubPrefs: the
// ranking record and the cross-crawl preference memory survive the retirement.
function migrateV070(data) {
  delete data.rankSession;
  const cs = data.crawlSettings;
  if (cs && typeof cs === 'object' && !Array.isArray(cs)) delete cs.rankQuestions;
}

// v0.8.0 item 1: the Google-ratings Worker URL. Old saves have no key → ''
// (feature fully off). Garbage → '' too; a saved string is trimmed (the input
// trims on save as well — this keeps a hand-edited save honest).
function migrateV080(data) {
  data.ratingsWorkerUrl = typeof data.ratingsWorkerUrl === 'string'
    ? data.ratingsWorkerUrl.trim()
    : '';
}

// v0.9.0 item 3: the off-route map visibility. Missing or garbage → 'show'
// (the default — every found pub stays visible, the pre-v0.9.0 behaviour).
function migrateV090(data) {
  data.offRouteView = data.offRouteView === 'dim' || data.offRouteView === 'hide'
    ? data.offRouteView
    : 'show';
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
    excludedIds: [],
    starredIds: [],
    pinnedIds: [], // v0.4.12: undrop pins go with the wipe
    routeSolved: false,
    solveBasis: 'drive', // v0.4.10: drive is the default kind of distance
    solver: 'tsp', // v0.4.11: the full-tour planner is the default
    visitedIds: [],
    skippedIds: [],
    units: 'mi', // v0.4.10: miles are the default
    startPoint: null,
    startPlan: null,
    dwellPerStop: DEFAULT_DWELL_PER_STOP, // v0.4.9: the start card's input resets with the wipe
    endTime: null,
    dinner: null,
    // v0.4.8: crawl progress goes with the wipe (check-ins, stay log, travel
    // deadline). crawlSettings are preferences — they survive, like units.
    checkIn: null,
    visitLog: [],
    travelDue: null,
    crawlStartedAt: null, // v0.5 item b: the elapsed timer resets with the wipe
    crawlPhase: 'start', // v0.4.10: the crawl machine resets with the wipe
    comparisons: [], // v0.6: this crawl's ranking comparisons go with the wipe
  });
  try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
}

// v0.4.9 item 1: the "Find pubs" status line — ONE source for the message,
// re-queried after EVERY plan attempt (doFindPubs' auto-plan AND doPlanTour),
// so a stale verdict can never survive a new attempt: success (a route was
// generated) → "tour planned"; a failed attempt → points at the tour card
// (the INFEASIBLE verdict itself lives ONLY at the top of the Tour card, v0.4.10);
// no pubs → the lookup hint. Pure — testable.
export function planFindMessage(poiCount, routeCount, lastPlan) {
  if (!poiCount) return 'No pubs found in that area. Try a bigger area.';
  const n = `${poiCount} pub${poiCount === 1 ? '' : 's'} found`;
  return lastPlan && !lastPlan.feasible
    ? `${n} — the latest plan needs attention, see the tour card.`
    : `${n} — tour planned (${routeCount} stop${routeCount === 1 ? '' : 's'}).`;
}
