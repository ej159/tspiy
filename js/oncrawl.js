// oncrawl.js — the flexible-path logic for "on the crawl" mode.
// Computes the live view model (next hop, alternatives, suggestion) and the
// state mutations behind dismiss / skip / visit / choose-instead.

import { planFromPosition, suggestDrop } from './route.js';
import { haversine, travelMinutes } from './geo.js';

const BUCKETS = ['visitedIds', 'skippedIds', 'dismissedIds'];

// Put `id` in exactly one bucket (or none when bucket is null).
function placeIn(state, id, bucket) {
  for (const b of BUCKETS) state[b] = state[b].filter((x) => x !== id);
  if (bucket) state[bucket].push(id);
  if (state.forcedNextId === id) state.forcedNextId = null;
}

export function dismissPub(state, id) { placeIn(state, id, 'dismissedIds'); }
export function skipPub(state, id) { placeIn(state, id, 'skippedIds'); }
export function unskipPub(state, id) { placeIn(state, id, null); }
export function markVisited(state, id) { placeIn(state, id, 'visitedIds'); }
export function setForcedNext(state, id) { state.forcedNextId = id; }

// Route that visits `forcedId` first, then optimises the rest from there.
function routeWithForced(pos, pubs, forcedId) {
  const forced = pubs.find((p) => p.id === forcedId);
  const rest = pubs.filter((p) => p.id !== forcedId);
  const firstKm = haversine(pos, forced);
  if (rest.length === 0) return { routePubs: [forced], length: firstKm };
  const sub = planFromPosition(forced, rest);
  const subPubs = sub.order.map((i) => rest[i]);
  return { routePubs: [forced, ...subPubs], length: firstKm + sub.length };
}

// Build the view model for the on-crawl screen.
export function computeOncrawl(state) {
  const byId = new Map(state.pois.map((p) => [p.id, p]));
  const get = (id) => byId.get(id);
  const selected = state.selectedIds.map(get).filter(Boolean);
  const visited = new Set(state.visitedIds);
  const skipped = new Set(state.skippedIds);
  const dismissed = new Set(state.dismissedIds);
  const active = selected.filter(
    (p) => !visited.has(p.id) && !skipped.has(p.id) && !dismissed.has(p.id)
  );

  const base = {
    selected,
    active,
    visitedCount: state.visitedIds.length,
    // dismissed pubs are gone for good — don't count them in the denominator
    totalCount: selected.filter((p) => !dismissed.has(p.id)).length,
    nextHop: null,
    routePubs: [],
    alternatives: [],
    suggestion: null,
    remainingKm: 0,
    remainingMin: 0,
    done: active.length === 0,
    skippedPubs: state.skippedIds.map(get).filter(Boolean),
  };
  if (!state.position || active.length === 0) return base;

  const pos = state.position;
  let routePubs;
  let length;
  if (state.forcedNextId && active.some((p) => p.id === state.forcedNextId)) {
    ({ routePubs, length } = routeWithForced(pos, active, state.forcedNextId));
  } else {
    const solved = planFromPosition(pos, active);
    routePubs = solved.order.map((i) => active[i]);
    length = solved.length;
  }
  const nextHop = routePubs[0] || null;

  const alternatives = active
    .filter((p) => !nextHop || p.id !== nextHop.id)
    .map((p) => {
      const km = haversine(pos, p);
      return { pub: p, km, min: travelMinutes(km, state.travelMode) };
    })
    .sort((a, b) => a.km - b.km)
    .slice(0, 6);

  const raw = suggestDrop(pos, active);
  // Only surface a suggestion when dropping it would genuinely help.
  const suggestion =
    raw && raw.costKm > Math.max(0.4, raw.totalKm * 0.12) ? raw : null;

  return {
    ...base,
    nextHop,
    routePubs,
    alternatives,
    suggestion,
    remainingKm: length,
    remainingMin: travelMinutes(length, state.travelMode),
  };
}