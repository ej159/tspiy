// tourfile.js — tour plan EXPORT/IMPORT as JSON (v0.4.15 item 7).
//
// The tour PLAN (routeIds + stars/exclusions + start & dinner roles + dwell
// settings + solver/basis/units choices) serialises to a versioned JSON file
// with the pubs it references EMBEDDED — so a tour exported on one device
// re-imports whole on another (a fresh session has no found pubs to lean on).
//
// Import semantics (decided, reported): REPLACE. The file's tour replaces the
// current one; its pubs merge into the found pool by id (imported entries win
// on collision); crawl progress resets with the old tour (visited ids would
// dangle against a new routeIds). PENDING UNDROP PINS (pinnedIds) are NOT
// exported — they are one-shot planning state spent by the next Plan tour,
// not part of the plan.
//
// Validation at this TRUST BOUNDARY is strict and total: parseTourImport
// validates EVERY field and every pub reference BEFORE anything is applied —
// a bad or mismatched file yields {ok:false, error} and the caller must not
// touch state (never partial corruption). Pure — no DOM, Node-testable.

import {
  DINNER_ID,
  DEFAULT_DWELL_PER_STOP, DEFAULT_DWELL_DINNER, DEFAULT_DWELL_START,
} from './store.js';

export const TOUR_SCHEMA = 1;

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const isTimeOrNull = (v) => v === null || (typeof v === 'string' && TIME_RE.test(v));
const isDwell = (v) => Number.isFinite(v) && v >= 0 && v <= 600;
const isCoord = (p) => !!p && typeof p === 'object' && !Array.isArray(p)
  && Number.isFinite(p.lat) && Number.isFinite(p.lng)
  && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const isStrArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);

// ---- export ------------------------------------------------------------------

/**
 * The current tour plan as a versioned JSON object. `pubs`: every pub the
 * tour, the stars/exclusions or the start/dinner roles reference — so the
 * file is self-contained. Dwell fields fall back to the app defaults when a
 * legacy state lacks them, so an export always passes its own validation.
 */
export function buildTourExport(state) {
  const referenced = new Set(state.routeIds);
  if (state.startPoint && state.startPoint.poiId) referenced.add(state.startPoint.poiId);
  if (state.dinner && state.dinner.poiId) referenced.add(state.dinner.poiId);
  for (const id of state.starredIds || []) referenced.add(id);
  for (const id of state.excludedIds || []) referenced.add(id);
  const pubs = (state.pois || [])
    .filter((p) => p && referenced.has(p.id))
    .map((p) => {
      const out = { id: p.id, name: p.name || '', lat: p.lat, lng: p.lng };
      if (typeof p.amenity === 'string') out.amenity = p.amenity;
      if (typeof p.openingHours === 'string') out.openingHours = p.openingHours;
      // v0.8.0: the Google place ID (the TOS-exempt keeper) round-trips so an
      // imported tour keeps its ratings identity. Ratings, Google names and
      // addresses are session-only and NEVER ride in the file. Optional field —
      // no schema bump: the validator tolerates extras, so old builds import
      // v0.8.0 files fine (dropping the placeId) and vice versa.
      if (typeof p.placeId === 'string' && p.placeId) out.placeId = p.placeId;
      return out;
    });
  const d = state.dinner;
  return {
    app: 'tspiy',
    kind: 'tour',
    schema: TOUR_SCHEMA,
    exportedAt: new Date().toISOString(),
    tour: {
      routeIds: [...state.routeIds],
      starredIds: [...(state.starredIds || [])],
      excludedIds: [...(state.excludedIds || [])],
      startPoint: state.startPoint
        ? { lat: state.startPoint.lat, lng: state.startPoint.lng, poiId: state.startPoint.poiId || null }
        : null,
      startPlan: state.startPlan
        ? {
            targetTime: isTimeOrNull(state.startPlan.targetTime) ? state.startPlan.targetTime : null,
            dwell: isDwell(state.startPlan.dwell) ? state.startPlan.dwell : DEFAULT_DWELL_START,
          }
        : null,
      dwellPerStop: isDwell(state.dwellPerStop) ? state.dwellPerStop : DEFAULT_DWELL_PER_STOP,
      endTime: isTimeOrNull(state.endTime) ? state.endTime : null,
      dinner: d ? {
        poiId: d.poiId || null,
        point: isCoord(d.point) ? { lat: d.point.lat, lng: d.point.lng } : null,
        timeMode: d.timeMode === 'range' ? 'range' : 'fixed',
        targetTime: isTimeOrNull(d.targetTime) ? d.targetTime : null,
        rangeStart: isTimeOrNull(d.rangeStart) ? d.rangeStart : null,
        rangeEnd: isTimeOrNull(d.rangeEnd) ? d.rangeEnd : null,
        dwellDinner: isDwell(d.dwellDinner) ? d.dwellDinner : DEFAULT_DWELL_DINNER,
      } : null,
      solveBasis: state.solveBasis === 'crow' ? 'crow' : 'drive',
      solver: state.solver === 'op' ? 'op' : 'tsp',
      units: state.units === 'km' ? 'km' : 'mi',
      routeSolved: !!state.routeSolved,
    },
    pubs,
  };
}

// ---- import: parse + validate (nothing is applied here) ----------------------

/**
 * Parse and FULLY validate a tour file. `knownPois`: the importer's current
 * found pubs — a referenced id resolves when it is in the file's pubs OR
 * already known locally (DINNER_ID always resolves; it is the hand-picked
 * point, not a pub). Returns {ok:true, tour, pubs} only when EVERY field and
 * every reference checks out; otherwise {ok:false, error} — a single
 * human-readable reason. The caller applies only the ok result, so a bad file
 * can never corrupt state halfway.
 */
export function parseTourImport(text, knownPois = []) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: 'that file is not valid JSON' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'not a TSPIY tour file' };
  }
  if (data.app !== 'tspiy' || data.kind !== 'tour') {
    return { ok: false, error: 'not a TSPIY tour export (wrong app or kind)' };
  }
  if (data.schema !== TOUR_SCHEMA) {
    return {
      ok: false,
      error: `unsupported file version (schema ${JSON.stringify(data.schema)} — this build reads schema ${TOUR_SCHEMA})`,
    };
  }
  const t = data.tour;
  if (!t || typeof t !== 'object' || Array.isArray(t)) {
    return { ok: false, error: 'the file has no tour object' };
  }

  const errs = [];
  if (!isStrArray(t.routeIds)) errs.push('routeIds must be an array of pub ids');
  if (!isStrArray(t.starredIds)) errs.push('starredIds must be an array of pub ids');
  if (!isStrArray(t.excludedIds)) errs.push('excludedIds must be an array of pub ids');
  if (!isDwell(t.dwellPerStop)) errs.push('dwellPerStop must be a number 0–600');
  if (!isTimeOrNull(t.endTime)) errs.push('endTime must be "HH:MM" or null');
  if (t.solveBasis !== 'drive' && t.solveBasis !== 'crow') errs.push('solveBasis must be "drive" or "crow"');
  if (t.solver !== 'tsp' && t.solver !== 'op') errs.push('solver must be "tsp" or "op"');
  if (t.units !== 'mi' && t.units !== 'km') errs.push('units must be "mi" or "km"');
  if (typeof t.routeSolved !== 'boolean') errs.push('routeSolved must be a boolean');
  if (t.startPoint !== null) {
    const sp = t.startPoint;
    if (!isCoord(sp)) errs.push('startPoint must be null or {lat,lng}');
    else if (sp.poiId !== null && typeof sp.poiId !== 'string') errs.push('startPoint.poiId must be an id or null');
  }
  if (t.startPlan !== null) {
    const p = t.startPlan;
    if (!p || typeof p !== 'object' || Array.isArray(p)) errs.push('startPlan must be null or {targetTime,dwell}');
    else {
      if (!isTimeOrNull(p.targetTime)) errs.push('startPlan.targetTime must be "HH:MM" or null');
      if (!isDwell(p.dwell)) errs.push('startPlan.dwell must be a number 0–600');
    }
  }
  if (t.dinner !== null) {
    const d = t.dinner;
    if (!d || typeof d !== 'object' || Array.isArray(d)) errs.push('dinner must be null or an object');
    else {
      if (d.poiId !== null && typeof d.poiId !== 'string') errs.push('dinner.poiId must be an id or null');
      if (d.point !== null && !isCoord(d.point)) errs.push('dinner.point must be null or {lat,lng}');
      if (d.timeMode !== 'fixed' && d.timeMode !== 'range') errs.push('dinner.timeMode must be "fixed" or "range"');
      if (!isTimeOrNull(d.targetTime)) errs.push('dinner.targetTime must be "HH:MM" or null');
      if (!isTimeOrNull(d.rangeStart)) errs.push('dinner.rangeStart must be "HH:MM" or null');
      if (!isTimeOrNull(d.rangeEnd)) errs.push('dinner.rangeEnd must be "HH:MM" or null');
      if (!isDwell(d.dwellDinner)) errs.push('dinner.dwellDinner must be a number 0–600');
    }
  }

  const pubs = [];
  if (!Array.isArray(data.pubs)) {
    errs.push('pubs must be an array');
  } else {
    for (const p of data.pubs) {
      if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'string' || !p.id) {
        errs.push('a pub entry is malformed (needs an id)');
        continue;
      }
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)
          || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) {
        errs.push(`pub "${p.id}" has out-of-range coordinates`);
        continue;
      }
      const clean = { id: p.id, name: typeof p.name === 'string' ? p.name : '', lat: p.lat, lng: p.lng };
      if (typeof p.amenity === 'string') clean.amenity = p.amenity;
      if (typeof p.openingHours === 'string') clean.openingHours = p.openingHours;
      // v0.8.0: placeId round-trips; a garbage value is dropped (house idiom —
      // like amenity), never rejected: the tour itself is still valid.
      if (typeof p.placeId === 'string' && p.placeId) clean.placeId = p.placeId;
      pubs.push(clean);
    }
  }
  if (errs.length) return { ok: false, error: errs.join('; ') };

  // Referential integrity — every id the tour/roles point at must resolve in
  // the file's pubs or the importer's known pool, or the tour would draw
  // dangling stops.
  const fileIds = new Set(pubs.map((p) => p.id));
  const knownIds = new Set((knownPois || []).map((p) => p && p.id));
  const resolves = (id) => id === DINNER_ID || fileIds.has(id) || knownIds.has(id);
  for (const id of t.routeIds) {
    if (!resolves(id)) {
      return { ok: false, error: `the tour references unknown pub "${id}" — it is in neither the file nor your found pubs` };
    }
  }
  if (t.startPoint && t.startPoint.poiId && !resolves(t.startPoint.poiId)) {
    return { ok: false, error: `the start point references unknown pub "${t.startPoint.poiId}"` };
  }
  if (t.dinner && t.dinner.poiId && !resolves(t.dinner.poiId)) {
    return { ok: false, error: `the dinner reservation references unknown pub "${t.dinner.poiId}"` };
  }

  return { ok: true, tour: t, pubs };
}

// ---- import: apply (only ever called with a parseTourImport ok result) -------

/**
 * Apply a validated import: the tour REPLACES the current one, the file's
 * pubs merge into the found pool by id (imported entries win on collision),
 * and crawl progress resets — the visited/skipped/log belong to the OLD tour
 * and would dangle against a new routeIds. (Export the journey first, if you
 * want to keep it: the Finish! screen's JSON/GPX buttons.)
 */
export function applyTourImport(state, imported) {
  const { tour, pubs } = imported;
  for (const p of pubs) {
    const i = state.pois.findIndex((x) => x && x.id === p.id);
    if (i >= 0) state.pois[i] = p;
    else state.pois.push(p);
  }
  state.routeIds = [...tour.routeIds];
  state.starredIds = [...tour.starredIds];
  state.excludedIds = [...tour.excludedIds];
  state.startPoint = tour.startPoint
    ? { lat: tour.startPoint.lat, lng: tour.startPoint.lng, poiId: tour.startPoint.poiId }
    : null;
  state.startPlan = tour.startPlan ? { targetTime: tour.startPlan.targetTime, dwell: tour.startPlan.dwell } : null;
  state.dwellPerStop = tour.dwellPerStop;
  state.endTime = tour.endTime;
  state.dinner = tour.dinner ? {
    poiId: tour.dinner.poiId,
    point: tour.dinner.point ? { lat: tour.dinner.point.lat, lng: tour.dinner.point.lng } : null,
    timeMode: tour.dinner.timeMode,
    targetTime: tour.dinner.targetTime,
    rangeStart: tour.dinner.rangeStart,
    rangeEnd: tour.dinner.rangeEnd,
    dwellDinner: tour.dinner.dwellDinner,
  } : null;
  state.solveBasis = tour.solveBasis;
  state.solver = tour.solver;
  state.units = tour.units;
  state.routeSolved = tour.routeSolved;
  // Crawl progress goes with the replaced tour.
  state.visitedIds = [];
  state.skippedIds = [];
  state.visitLog = [];
  state.checkIn = null;
  state.travelDue = null;
  state.crawlPhase = 'start';
}