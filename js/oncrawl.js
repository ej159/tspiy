// oncrawl.js — the live view model for "on the crawl" mode.
// The crawl NEVER re-solves: the remaining route is `routeIds` order minus
// visited/skipped, and the next hop is simply the head. "Go next" moves a pub
// to the front (store.moveToFront); "Remove" excludes the pub from candidacy
// and the current tour (store.excludePub — re-addable from the dropdown).

import { suggestDrop } from './route.js';
import { DINNER_ID } from './store.js';
import { haversine } from './geo.js';

const BUCKETS = ['visitedIds', 'skippedIds'];

// Put `id` in exactly one bucket (or none when bucket is null).
function placeIn(state, id, bucket) {
  for (const b of BUCKETS) state[b] = state[b].filter((x) => x !== id);
  if (bucket) state[bucket].push(id);
}

export function skipPub(state, id) { placeIn(state, id, 'skippedIds'); }
export function unskipPub(state, id) { placeIn(state, id, null); }
export function markVisited(state, id) { placeIn(state, id, 'visitedIds'); }

// v0.4.8: check-in/check-out stays (pure state mutations — app.js wires the
// rendering and the travel-deadline clock). One open stay at a time:
//  - checkInStop(state, id, now): checking in at a DIFFERENT stop closes the
//    open stay first (you left it when you arrived here — its `out` is this
//    arrival), marks the stop visited (route progression, v0.4.6 numbering)
//    and opens the new stay. Checking in at the already-open stop: no-op.
//  - checkOutStop(state, now): closes the open stay into visitLog
//    ({id, in, out} — out−in is the logged duration) and clears it.
//    Returns the closed entry, or null when there was no open stay.
export function checkInStop(state, id, now) {
  if (state.checkIn && state.checkIn.id === id) return null;
  let closed = null;
  if (state.checkIn) {
    closed = { id: state.checkIn.id, in: state.checkIn.at, out: now };
    state.visitLog.push(closed);
  }
  markVisited(state, id);
  state.checkIn = { id, at: now };
  // Arriving clears the deadline for THIS stop (it is met).
  if (state.travelDue && state.travelDue.toId === id) state.travelDue = null;
  return closed;
}

export function checkOutStop(state, now) {
  if (!state.checkIn) return null;
  const entry = { id: state.checkIn.id, in: state.checkIn.at, out: now };
  state.visitLog.push(entry);
  state.checkIn = null;
  return entry;
}

// v0.4.8 item 7: un-visit — mistake correction. The stop leaves visitedIds
// (back in the route as not visited), its stay-log entries go with it, and an
// open stay there is discarded (it was never finished).
export function unvisit(state, id) {
  state.visitedIds = state.visitedIds.filter((x) => x !== id);
  state.visitLog = state.visitLog.filter((e) => e.id !== id);
  if (state.checkIn && state.checkIn.id === id) state.checkIn = null;
}

// GPS auto check-in (v0.4.8, setting default ON): within ~40 m of the NEXT
// stop checks you in (the timer starts). Off → manual Check-in only. False
// when already checked in at that stop. Pure — testable without a DOM.
export function shouldAutoCheckin(state, vm) {
  if (!state.crawlSettings.autoCheckin) return false;
  const hop = vm && vm.nextHop;
  const pos = state.position;
  if (!hop || !pos) return false;
  if (state.checkIn && state.checkIn.id === hop.id) return false;
  return haversine(pos, hop) < 0.04;
}

// Late alarm (v0.4.8): the planned travel time to the next stop has passed
// and you haven't checked in there. Only fires when a plan with travel times
// exists (travelDue is set on check-out from the leg time) and the deadline
// still names the CURRENT next stop. Pure — testable.
export function travelAlarm(state, vm, now) {
  const due = state.travelDue;
  const hop = vm && vm.nextHop;
  if (!due || !hop || due.toId !== hop.id) return false;
  if (state.checkIn && state.checkIn.id === hop.id) return false;
  return now > due.at;
}

// v0.4.2: classify an estimated dinner arrival against the reservation
// window. late = past the latest bound; early = before the earliest bound;
// on = inside, with `minutes` of slack until the latest bound. The bounds are
// the app's dinner window (mode 1: [T−30, T]; mode 2: the range, or the
// optimiser's picked time as the latest bound when known).
export function dinnerSlack(etaMin, earliestMin, latestMin) {
  if (etaMin > latestMin) return { status: 'late', minutes: etaMin - latestMin };
  if (etaMin < earliestMin) return { status: 'early', minutes: earliestMin - etaMin };
  return { status: 'on', minutes: latestMin - etaMin };
}

// Display-only re-rooting (v0.4 bug A): when a remaining pub is selected via
// "Route from here", the route NUMBERING counts from it — the selected pub is
// stop 1 ("you are here"), later stops count up 2, 3, …, and any remaining
// stops that came before it follow at the end (the route is a circuit). The
// journey itself is NOT reordered (that's "Go next"); only the display order.
// Returns `remaining` unchanged when nothing valid is selected.
export function routeOrderFrom(remaining, selectedId) {
  if (!selectedId) return remaining;
  const i = remaining.findIndex((p) => p.id === selectedId);
  if (i <= 0) return remaining; // already the head, or not in the remaining route
  return [...remaining.slice(i), ...remaining.slice(0, i)];
}

// Build the view model for the on-crawl screen.
export function computeOncrawl(state) {
  const byId = new Map(state.pois.map((p) => [p.id, p]));
  const get = (id) => byId.get(id);
  // A hand-picked (non-POI) dinner point is a route member too: it rides
  // routeIds under DINNER_ID and shows up as a pseudo-stop here.
  const dp = state.dinner && state.dinner.point;
  const dinnerStop = dp && Number.isFinite(dp.lat) && Number.isFinite(dp.lng)
    ? { id: DINNER_ID, name: 'Dinner (map point)', lat: dp.lat, lng: dp.lng, amenity: 'restaurant' }
    : null;
  const routePubsAll = state.routeIds
    .map((id) => (id === DINNER_ID ? dinnerStop : get(id)))
    .filter(Boolean);
  const visited = new Set(state.visitedIds);
  const skipped = new Set(state.skippedIds);
  const remaining = routePubsAll.filter(
    (p) => !visited.has(p.id) && !skipped.has(p.id)
  );

  const inRoute = new Set(state.routeIds);
  const nextId = remaining.length ? remaining[0].id : null;
  const base = {
    routePubsAll,
    routePubs: remaining,
    // v0.4.6: crawl-order numbering for the route card's stop list. One entry
    // per route member, in the order the crawl progresses (routeIds order), so
    // the next stop's number is the "Stop x of n" the header quotes. done =
    // visited; skipped = parked in "not now" (it keeps its number); dinner =
    // the hand-picked dinner pseudo-stop. Pure — re-derived on every render,
    // so numbers update whenever the route changes.
    stops: routePubsAll.map((p, i) => ({
      num: i + 1,
      pub: p,
      done: visited.has(p.id),
      skipped: skipped.has(p.id),
      next: p.id === nextId,
      dinner: p.id === DINNER_ID,
    })),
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

  // Everything within reach that isn't the next hop, nearest first. Times are
  // NOT computed here: the basis (crow walk vs OSRM driving) belongs to the
  // caller — app.js fills each alternative's leg in via legStats().
  const alternatives = remaining
    .filter((p) => p.id !== nextHop.id)
    .map((p) => ({ pub: p, km: haversine(pos, p) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, 6);

  // Drop suggestion keeps its position-based (crow) logic: the pub whose
  // removal saves the most detour from where you are.
  const raw = suggestDrop(pos, remaining);
  const suggestion =
    raw && raw.costKm > Math.max(0.4, raw.totalKm * 0.12) ? raw : null;

  return { ...base, alternatives, suggestion };
}