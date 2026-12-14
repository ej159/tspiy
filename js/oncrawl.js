// oncrawl.js — the live view model for "on the crawl" mode.
// The crawl NEVER re-solves: the remaining route is `routeIds` order minus
// visited/skipped, and the next hop is simply the head. "Go next" moves a pub
// to the front (store.moveToFront); "Remove" is plain route-removal
// (store.removeFromRoute — re-addable from the dropdown).

import { suggestDrop } from './route.js';
import { haversine, travelMinutes } from './geo.js';

const BUCKETS = ['visitedIds', 'skippedIds'];

// Put `id` in exactly one bucket (or none when bucket is null).
function placeIn(state, id, bucket) {
  for (const b of BUCKETS) state[b] = state[b].filter((x) => x !== id);
  if (bucket) state[bucket].push(id);
}

export function skipPub(state, id) { placeIn(state, id, 'skippedIds'); }
export function unskipPub(state, id) { placeIn(state, id, null); }
export function markVisited(state, id) { placeIn(state, id, 'visitedIds'); }

// Build the view model for the on-crawl screen.
export function computeOncrawl(state) {
  const byId = new Map(state.pois.map((p) => [p.id, p]));
  const get = (id) => byId.get(id);
  const routePubsAll = state.routeIds.map(get).filter(Boolean);
  const visited = new Set(state.visitedIds);
  const skipped = new Set(state.skippedIds);
  const remaining = routePubsAll.filter(
    (p) => !visited.has(p.id) && !skipped.has(p.id)
  );

  const inRoute = new Set(state.routeIds);
  const base = {
    routePubsAll,
    routePubs: remaining,
    // Only visited ids still in the route count — removing a visited pub from
    // the route leaves its id in visitedIds, and "Stop X of N" must not drift.
    visitedCount: state.visitedIds.filter((id) => inRoute.has(id)).length,
    totalCount: routePubsAll.length,
    nextHop: remaining[0] || null,
    alternatives: [],
    suggestion: null,
    done: remaining.length === 0,
    skippedPubs: state.skippedIds.map(get).filter(Boolean),
  };
  if (!state.position || remaining.length === 0) return base;

  const pos = state.position;
  const nextHop = base.nextHop;

  // Everything within reach that isn't the next hop, nearest first.
  const alternatives = remaining
    .filter((p) => p.id !== nextHop.id)
    .map((p) => {
      const km = haversine(pos, p);
      return { pub: p, km, min: travelMinutes(km, 'walking') };
    })
    .sort((a, b) => a.km - b.km)
    .slice(0, 6);

  // Drop suggestion keeps its position-based (crow) logic: the pub whose
  // removal saves the most detour from where you are.
  const raw = suggestDrop(pos, remaining);
  const suggestion =
    raw && raw.costKm > Math.max(0.4, raw.totalKm * 0.12) ? raw : null;

  return { ...base, alternatives, suggestion };
}