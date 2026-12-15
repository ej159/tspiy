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

// v0.4.10 item 4: the four-state crawl machine — ONE big button (rendered in
// the green Current-location box) moves the crawl through Start → Travelling →
// Drinking → (Travelling … Drinking) → Done. The stays themselves are still
// checkInStop/checkOutStop (the v0.4.8/9 timers are unchanged); the machine
// adds the phase and arms the travel leg. Pure state mutations — app.js
// supplies the next-hop id and the planned leg time (legStats), so the whole
// cycle is testable without a DOM.

// What the one big button says for the current phase, or null when the box
// shows no button: 'done' (terminal), or a phase with no next stop to move to
// (an empty route, or everything left skipped). A Drinking crawl with no next
// hop is AT its last stop → "Finish!"; a Travelling crawl with nowhere to go
// (the last stop got skipped en route) also offers "Finish!" rather than a dead
// "Arrived".
export function crawlButton(state, vm) {
  switch (state.crawlPhase) {
    case 'start':
      return vm && vm.nextHop ? { label: 'Start', action: 'crawl-start' } : null;
    case 'travelling':
      return vm && vm.nextHop
        ? { label: 'Arrived', action: 'crawl-arrive' }
        : { label: 'Finish!', action: 'crawl-finish' };
    case 'drinking':
      if (!vm) return null;
      return vm.nextHop
        ? { label: 'Hit the Road', action: 'crawl-hitroad' }
        : { label: 'Finish!', action: 'crawl-finish' };
    default:
      return null; // 'done' — terminal
  }
}

// Start → Travelling: begin the crawl toward the first stop. legMin = the
// first leg's planned time — arms the travel timer + late alarm when finite and
// > 0; a null/0 leg means no timer (Start still works without a position).
export function crawlStart(state, hopId, legMin, now) {
  if (state.crawlPhase !== 'start' || !hopId) return false;
  state.crawlPhase = 'travelling';
  state.travelDue = legMin > 0
    ? { toId: hopId, at: now + legMin * 60000, leftAt: now, min: legMin }
    : null;
  return true;
}

// Travelling → Drinking: arriving IS the check-in — the stay opens, the stop is
// marked visited, the stay timer starts (checkInStop clears travelDue when it
// names this stop, so the late alarm stands down).
export function crawlArrive(state, hopId, now) {
  if (state.crawlPhase !== 'travelling' || !hopId) return false;
  checkInStop(state, hopId, now);
  state.crawlPhase = 'drinking';
  return true;
}

// Drinking → Travelling: leaving IS the check-out — the stay closes and is
// logged with its duration, the travel timer arms for the next leg. legMin =
// the next leg's planned time (null/0 → no timer, no alarm until one is known).
export function crawlHitRoad(state, hopId, legMin, now) {
  if (state.crawlPhase !== 'drinking') return false;
  const closed = checkOutStop(state, now);
  if (!closed) return false;
  state.crawlPhase = 'travelling';
  state.travelDue = hopId && legMin > 0
    ? { toId: hopId, at: now + legMin * 60000, leftAt: now, min: legMin }
    : null;
  return true;
}

// → Done (terminal): "Finish!" — ONE press, no arm (the paused v0.5(f) two-step
// arm stays unbuilt). Closes an open stay (Drinking at the last stop) so its
// duration is logged; from the Travelling-with-nowhere-to-go edge there is no
// open stay, so it just ends the crawl. End crawl / Clear all start a new one.
export function crawlFinish(state, now) {
  if (state.crawlPhase !== 'drinking' && state.crawlPhase !== 'travelling') return false;
  checkOutStop(state, now); // no-op when there is no open stay
  // The crawl is over — no deadline may keep alarming (the Travelling-with-
  // nowhere-to-go edge can still carry a travelDue from the last leg).
  state.travelDue = null;
  state.crawlPhase = 'done';
  return true;
}

// GPS auto check-in (v0.4.8, setting default ON): within ~40 m of the NEXT
// stop checks you in (the timer starts). Off → manual only. v0.4.10: the auto
// press IS "Arrived", a Travelling→Drinking move — so it only fires while the
// crawl is Travelling (never before Start, never while Drinking/Done). False
// when already checked in at that stop. Pure — testable without a DOM.
export function shouldAutoCheckin(state, vm) {
  if (!state.crawlSettings.autoCheckin) return false;
  if (state.crawlPhase !== 'travelling') return false; // only "Arrived" auto-presses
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

// v0.4.9 item 2: the live dwell text — elapsed since check-in plus a countdown
// of the planned dwell, with the "drink up" alarm once the countdown has
// stayAlarmMin minutes left (or is over). ONE dwell source: state.dwellPerStop
// — the start card's "Per stop" input, which is also the plan's budget dwell
// (crawlSettings.dwellMin is gone: no second, conflicting dwell). A 0 (or
// missing) dwell means "no planned dwell": elapsed only, no countdown alarm.
// Pure (reads state) so render and the 1 s tick share one source of truth.
export function stayTimerText(state, now) {
  const c = state.checkIn;
  if (!c) return { txt: '', alarm: false };
  const elapsedMs = Math.max(0, now - c.at);
  const dwellMin = Number.isFinite(state.dwellPerStop) ? state.dwellPerStop : 0;
  if (dwellMin <= 0) return { txt: `In ${fmtDur(elapsedMs)}`, alarm: false };
  const leftMs = dwellMin * 60000 - elapsedMs;
  const over = leftMs < 0;
  const txt = `In ${fmtDur(elapsedMs)} · ${over
    ? `${fmtDur(-leftMs)} over — time to leave`
    : `${fmtDur(leftMs)} left of ${dwellMin} min`}`;
  const alarmMin = state.crawlSettings && Number.isFinite(state.crawlSettings.stayAlarmMin)
    ? state.crawlSettings.stayAlarmMin : 5;
  return { txt, alarm: over || leftMs <= alarmMin * 60000 };
}

// v0.4.9 item 4: the travel-leg timer — the stay-timer pattern extended to the
// leg: it runs from check-out at a stop to check-in at the next, showing
// elapsed since leaving + a countdown of the PLANNED leg time. The countdown
// reads travelDue.at — the SAME source the late alarm (travelAlarm) reads, so
// the countdown hitting zero IS the alarm (one clock, no drift). Null when
// there is no travel phase: an open stay (you are AT a stop), no check-out
// yet, or a legacy travelDue without the leg time (the alarm still works on
// `at` alone — only the timer hides).
export function travelTimerText(state, now) {
  const td = state.travelDue;
  if (!td || state.checkIn) return null;
  if (!Number.isFinite(td.leftAt) || !Number.isFinite(td.min) || td.min <= 0) return null;
  const elapsedMs = Math.max(0, now - td.leftAt);
  const leftMs = td.at - now;
  const over = leftMs < 0;
  const txt = `In ${fmtDur(elapsedMs)} · ${over
    ? `${fmtDur(-leftMs)} over — check in when you arrive`
    : `${fmtDur(leftMs)} left of ${Math.round(td.min)} min`}`;
  return { txt, over };
}

// v0.4.9 item 4: the MEASURED travel time between two logged stops — check-in
// at `toId` minus check-out at `fromId` (the last log entry for each id). Null
// when either timestamp is missing (an open stay, a v0.4.7-era visit, an
// un-visit gap) or the pair runs backwards — the previous-stops list shows no
// time rather than guessing. Pure — testable.
export function travelBetweenLog(state, fromId, toId) {
  const last = (id) => {
    for (let i = state.visitLog.length - 1; i >= 0; i--) {
      if (state.visitLog[i].id === id) return state.visitLog[i];
    }
    return null;
  };
  const from = last(fromId);
  const to = last(toId);
  if (!from || !to || !Number.isFinite(from.out) || !Number.isFinite(to.in)) return null;
  const min = (to.in - from.out) / 60000;
  return min >= 0 ? min : null;
}

export function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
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

// Build the view model for the on-crawl screen. `opts` (all optional):
// durationsFor(remainingPubs) → a pubs×pubs seconds matrix aligned to
// `remainingPubs`, or null — when provided (and non-null) the drop suggestion
// is solved on ROAD TIME instead of crow (v0.4.9 item 3); the caller (app.js)
// owns the cache lookup, this stays pure.
export function computeOncrawl(state, opts = {}) {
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

  // Drop suggestion: the pub whose removal saves the most detour from where
  // you are. Crow by default; when the caller hands a drive matrix for the
  // remaining stops, the saving is solved on ROAD TIME instead (v0.4.9 item 3)
  // — `unit` tells the banner which estimate it is quoting.
  const durM = opts.durationsFor ? opts.durationsFor(remaining) : null;
  const raw = suggestDrop(pos, remaining, durM);
  const floor = raw && raw.unit === 'min' ? 1 : 0.4;
  const suggestion =
    raw && raw.cost > Math.max(floor, raw.total * 0.12) ? raw : null;

  return { ...base, alternatives, suggestion };
}