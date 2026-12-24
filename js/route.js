// route.js — the tour solver (nearest-neighbour + 2-opt) and the dwell-inclusive
// forward simulation. Works on straight-line distances (the Crow basis) or, when
// given a duration matrix (the Drive basis, from js/matrix.js), on OSRM road
// times. v0.4: routes are CLOSED CIRCUITS — solveCircuit optimises the cycle
// depot → stops → … → depot, with the depot pinned first. v0.4.1: the dinner
// stop joins the optimisation as a FREE node with an arrival-time window —
// solveCircuit opts.window makes it search for tours whose dinner arrival
// falls inside [earliest, latest], preferring feasible tours, minimising
// cycle cost among them; when none is found it returns the closest-to-
// feasible tour so the caller can flag INFEASIBLE and say why. v0.4.2: the
// ORIENTEERING planner (planTour) sits on top of this machinery — it SELECTS
// the max-count subset of candidates that fits the [departure, finish-by]
// budget (mandatory nodes always in) and delegates the ordering to the same
// windowed 2-opt/repair passes. The open-path planRoute stays for on-crawl
// helpers (drop suggestions) and for routes with no resolvable start.

import { haversine, travelMinutes } from './geo.js';

// Unroutable matrix cells become this large finite penalty: the solver avoids
// them when a routable alternative exists, and stays deterministic when it
// can't (no Infinity/NaN comparisons, no crashes).
export const UNROUTABLE = 1e9;

// v0.4.14: HARD CAP on the pubs per PLAN attempt (user report 2026-12-21:
// thousands of pubs froze the tab). The 2-opt passes cost O(n²) moves per
// pass × O(n) true-reversal gain = O(n³), and the pass count grows with n:
// measured 47 s at 2 000 nodes, >2 min at 3 000 — synchronous on the main
// thread, so the app is dead until it finishes. A realistic night crawl fits
// ~20–30 pubs; 50 is ~2.5× headroom. The cap gates the PLAN attempt ONLY —
// finding/starring/excluding pubs is unlimited and nothing is silently
// dropped: an oversized pool is REFUSED with reason 'too-many-pubs' before
// any solve work. The OP planner (planTour) is NOT capped: it is budget-
// bounded (verified to 10 000 candidates — no hang; its only pool-scaled
// cost is the n² distance matrix), and selecting the best tour from a big
// pool is what OP is FOR.
export const MAX_PLAN_PUBS = 50;

// Coerce a road-time matrix (seconds) for solving: diagonal forced to 0,
// null/undefined/non-finite cells -> UNROUTABLE. Asymmetric cells (one-way
// streets) are kept as-is; twoOpt's true reversal gain handles them exactly.
export function prepMatrix(m) {
  const n = m.length;
  const out = Array.from({ length: n }, () => new Array(n).fill(UNROUTABLE));
  for (let i = 0; i < n; i++) {
    out[i][i] = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const v = m[i] ? m[i][j] : null;
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[i][j] = v;
    }
  }
  return out;
}

// Symmetric distance matrix (km) for an array of {lat,lng} points.
export function distanceMatrix(points) {
  const n = points.length;
  const m = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = haversine(points[i], points[j]);
      m[i][j] = d;
      m[j][i] = d;
    }
  }
  return m;
}

export function tourLength(order, m) {
  let len = 0;
  for (let i = 0; i < order.length - 1; i++) len += m[order[i]][order[i + 1]];
  return len;
}

// Greedy nearest-neighbour tour starting at `start` (index).
function nearestNeighbor(m, start) {
  const n = m.length;
  const used = new Array(n).fill(false);
  const order = [start];
  used[start] = true;
  let cur = start;
  for (let k = 1; k < n; k++) {
    let best = -1;
    let bd = Infinity;
    for (let j = 0; j < n; j++) {
      if (!used[j] && m[cur][j] < bd) { bd = m[cur][j]; best = j; }
    }
    order.push(best);
    used[best] = true;
    cur = best;
  }
  return order;
}

// 2-opt improvement for an open path. If `fixedStart` >= 0 the node at index
// 0 of `order` is pinned (we never reverse a segment containing it).
//
// The reversal gain is the TRUE change in path length (reversalGain below),
// not the classic boundary-only delta. The boundary delta assumes a symmetric
// matrix; OSRM road times are asymmetric (one-way streets), where it can label
// a lengthening move "improving" and 2-opt then oscillates forever. With the
// true gain every accepted move strictly shortens the path, so this terminates.
// For symmetric matrices the internal terms cancel and it equals the classic
// delta, so the crow basis is unaffected.
function twoOpt(order, m, fixedStart) {
  const best = order.slice();
  const n = best.length;
  const lo = fixedStart >= 0 ? 1 : 0;
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = lo; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        if (reversalGain(best, m, i, k) < -1e-9) {
          const seg = best.slice(i, k + 1).reverse();
          best.splice(i, seg.length, ...seg);
          improved = true;
        }
      }
    }
  }
  return best;
}

// True change in open-path length from reversing best[i..k] (inclusive):
// the two boundary edges plus every internal edge, which flips direction.
// a = node before the segment (-1 at the start), d = node after (-1 at the end).
function reversalGain(best, m, i, k) {
  const a = i > 0 ? best[i - 1] : -1;
  const d = k < best.length - 1 ? best[k + 1] : -1;
  let gain = 0;
  if (a >= 0) gain += m[a][best[k]] - m[a][best[i]];
  if (d >= 0) gain += m[best[i]][d] - m[best[k]][d];
  for (let t = i; t < k; t++) {
    gain += m[best[t + 1]][best[t]] - m[best[t]][best[t + 1]];
  }
  return gain;
}

// Solve the open TSP over `nodes` ({lat,lng}).
// opts.durationMatrix: an N×N road-time matrix (seconds) — when present the
// solver works on road times instead of straight-line distance.
// opts.fixedStart: an index in `nodes` that must come first (or omit for a free start).
// Returns an array of indices (a visiting order).
export function solveTSP(nodes, opts = {}) {
  const n = nodes.length;
  if (n <= 1) return nodes.map((_, i) => i);
  const m = opts.durationMatrix ? prepMatrix(opts.durationMatrix) : distanceMatrix(nodes);
  const fixedStart = opts.fixedStart ?? -1;
  const starts = fixedStart >= 0 ? [fixedStart] : nodes.map((_, i) => i);
  let best = null;
  let bestLen = Infinity;
  for (const s of starts) {
    const order = twoOpt(nearestNeighbor(m, s), m, fixedStart);
    const len = tourLength(order, m);
    if (len < bestLen) { bestLen = len; best = order; }
  }
  return best;
}

// Planner: best open-path order through `pubs` (free start & end).
// Returns indices into `pubs`. Kept for the no-start fallback and the
// on-crawl helpers; the planner itself solves circuits (solveCircuit).
export function planRoute(pubs, opts = {}) {
  return solveTSP(pubs, opts);
}

// ---- closed circuits (v0.4) ------------------------------------------------

// Length of the CLOSED cycle order[0]→order[1]→…→order[n-1]→order[0].
export function cycleLength(order, m) {
  let len = 0;
  for (let i = 0; i < order.length; i++) {
    len += m[order[i]][order[(i + 1) % order.length]];
  }
  return len;
}

// True change in CYCLE length from reversing order[i..k] (1 ≤ i < k ≤ n-1, so
// the depot at index 0 is never inside the segment and stays put). Same
// true-reversal-gain argument as the open path: boundary edges (the right one
// wraps to the depot) plus every internal edge, which flips direction — exact
// on asymmetric matrices, so accepted moves strictly shorten and it terminates.
function cycleGain(order, m, i, k) {
  const a = order[i - 1];
  const d = k < order.length - 1 ? order[k + 1] : order[0];
  let gain = m[a][order[k]] - m[a][order[i]];
  gain += m[order[i]][d] - m[order[k]][d];
  for (let t = i; t < k; t++) {
    gain += m[order[t + 1]][order[t]] - m[order[t]][order[t + 1]];
  }
  return gain;
}

// 2-opt for a cycle with the depot pinned at index 0. `pinned` (a node index
// ≥ 1, e.g. the dinner) must KEEP its position in the order: no segment may
// contain it (that would move it), so moves live entirely in the prefix or the
// suffix. The initial order is the caller's (e.g. the user's own stop order),
// which already has the pinned node where they put it.
function twoOptCycle(order, m, pinned) {
  const best = order.slice();
  const n = best.length;
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        if (pinned != null && pinned >= 1 && i <= pinned && pinned <= k) continue;
        if (cycleGain(best, m, i, k) < -1e-9) {
          const seg = best.slice(i, k + 1).reverse();
          best.splice(i, seg.length, ...seg);
          improved = true;
        }
      }
    }
  }
  return best;
}

// ---- time-window machinery (v0.4.1) -----------------------------------------

// Effective minutes for one leg: matrix seconds when the cell is routable,
// else straight-line walking minutes (counted as a fallback by the caller).
// Shared by the simulation and the solver's window checks so solve-time and
// display-time agree on every leg.
function legMinutes(nodes, matrixSeconds, a, b) {
  if (matrixSeconds) {
    const v = matrixSeconds[a] ? matrixSeconds[a][b] : null;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v / 60;
  }
  return travelMinutes(haversine(nodes[a], nodes[b]), 'walking');
}

/**
 * Dinner arrival (minutes from midnight) for `order` under a window's timing
 * model: depart the depot at `departureMin`, add leg times, dwell
 * `dwellPerStop` at every stop BEFORE dinner (dinner's own dwell comes after
 * the arrival we measure). `win`: { dinnerIndex, departureMin, dwellPerStop,
 * matrix (raw N×N seconds or null) }. Returns null only if dinner is absent.
 */
function dinnerArrival(nodes, order, win) {
  let t = win.departureMin;
  const dwell = Number.isFinite(win.dwellPerStop) ? win.dwellPerStop : DEFAULT_DWELL_PER_STOP;
  for (let i = 1; i < order.length; i++) {
    t += legMinutes(nodes, win.matrix, order[i - 1], order[i]);
    if (order[i] === win.dinnerIndex) return t;
    t += dwell;
  }
  return null;
}

// How far (in minutes) an arrival falls outside [earliest, latest]: 0 when
// inside, earliest − arrival when too early, arrival − latest when too late.
function windowViolation(arrival, win) {
  if (arrival == null) return Infinity;
  if (arrival < win.earliestMin) return win.earliestMin - arrival;
  if (arrival > win.latestMin) return arrival - win.latestMin;
  return 0;
}

// NN tour over `pool` (node indices) starting at `first`.
function nnOver(m, pool, first) {
  const used = new Set([first]);
  const order = [first];
  let cur = first;
  while (order.length < pool.length) {
    let best = -1;
    let bd = Infinity;
    for (const j of pool) {
      if (!used.has(j) && m[cur][j] < bd) { bd = m[cur][j]; best = j; }
    }
    order.push(best);
    used.add(best);
    cur = best;
  }
  return order;
}

// Re-seat node `x` in `order`: right after the depot (index 1), or last.
function seatAfterDepot(order, x) {
  const o = order.filter((i) => i !== x);
  o.splice(1, 0, x);
  return o;
}
function seatLast(order, x) {
  const o = order.filter((i) => i !== x);
  o.push(x);
  return o;
}

// Window-targeted seed: NN over the non-dinner stops from the depot, then
// dinner inserted into the slot whose arrival lands inside the window (or
// closest to it when no slot does). Gives the repair/constrain passes a
// construction that aims at the window from the start.
function dinnerSlotSeed(nodes, m, win) {
  const d = win.dinnerIndex;
  const pool = [];
  for (let i = 0; i < nodes.length; i++) if (i !== d) pool.push(i);
  const path = nnOver(m, pool, 0); // depot first, NN over the rest
  let best = null;
  let bestDist = Infinity;
  for (let s = 1; s <= path.length; s++) { // slots: after the depot, anywhere along
    const tour = [...path.slice(0, s), d, ...path.slice(s)];
    const arr = dinnerArrival(nodes, tour, win);
    const v = windowViolation(arr, win);
    if (v < bestDist) { bestDist = v; best = tour; }
    if (v === 0) break; // inside the window: good enough
  }
  return best;
}

// 2-opt for a cycle that must KEEP dinner inside the window: only strict
// shortening moves that leave the arrival feasible are accepted. Termination
// is the usual strict-shortening argument; feasibility holds by construction.
// Moves with i ≤ dinner-position touch (or move) the depot→dinner prefix and
// are re-checked; suffix moves leave the arrival untouched.
function twoOptCycleWindowed(order, m, win, nodes) {
  const best = order.slice();
  const n = best.length;
  let dp = best.indexOf(win.dinnerIndex);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        if (cycleGain(best, m, i, k) >= -1e-9) continue;
        const touched = i <= dp;
        const seg = best.slice(i, k + 1).reverse();
        best.splice(i, seg.length, ...seg);
        if (touched) {
          if (windowViolation(dinnerArrival(nodes, best, win), win) !== 0) {
            const back = best.slice(i, i + seg.length); back.reverse();
            best.splice(i, back.length, ...back);
            continue;
          }
          dp = best.indexOf(win.dinnerIndex);
        }
        improved = true;
      }
    }
  }
  return best;
}

// Repair pass for an INFEASIBLE tour: walk toward the window, accepting only
// moves that lexicographically improve (violation, cycle length). Strict
// lexicographic decrease over a finite set of orders ⇒ termination. The
// result is the solver's best shot at the window; the caller flags
// INFEASIBLE (with this tour's arrival) when violation is still > 0.
function repairTour(order, m, win, nodes) {
  const best = order.slice();
  const n = best.length;
  let curV = windowViolation(dinnerArrival(nodes, best, win), win);
  let curL = cycleLength(best, m);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        const seg = best.slice(i, k + 1).reverse();
        best.splice(i, seg.length, ...seg);
        const v = windowViolation(dinnerArrival(nodes, best, win), win);
        const l = cycleLength(best, m);
        const better = v < curV - 1e-9 ||
          (Math.abs(v - curV) <= 1e-9 && l < curL - 1e-9);
        if (!better) {
          const back = best.slice(i, i + seg.length); back.reverse();
          best.splice(i, back.length, ...back);
          continue;
        }
        curV = v;
        curL = l;
        improved = true;
      }
    }
  }
  return best;
}

// Solve the closed tour over `nodes`, where nodes[0] is the depot (start).
// Returns an order of node indices with order[0] === 0 (depot first; the cycle
// implicitly returns to it after the last node).
// opts.durationMatrix: N×N seconds — when present the solver works on road
//   times instead of straight-line distance (depot legs included).
// opts.pinnedIndex: a node index (≥ 1) that must keep its position (legacy —
//   v0.4 pinned dinner here; v0.4.1 lets dinner float via opts.window).
// opts.window: { dinnerIndex, earliestMin, latestMin, departureMin,
//   dwellPerStop?, matrix? } — dinner becomes a FREE node whose arrival must
//   fall in [earliestMin, latestMin] (absolute minutes). Feasible tours win;
//   among infeasible ones the closest-to-feasible is returned (smallest
//   violation, then shortest cycle) so the caller can explain WHY.
export function solveCircuit(nodes, opts = {}) {
  const n = nodes.length;
  if (n <= 1) return nodes.map((_, i) => i);
  const m = opts.durationMatrix ? prepMatrix(opts.durationMatrix) : distanceMatrix(nodes);
  const pinned = opts.pinnedIndex != null && opts.pinnedIndex >= 1 && opts.pinnedIndex < n
    ? opts.pinnedIndex
    : null;
  const win = opts.window && opts.window.dinnerIndex >= 1 && opts.window.dinnerIndex < n
    ? opts.window
    : null;
  // Start from the caller's order (depot first, pins respected), refine with
  // 2-opt; also try a nearest-neighbour seed and keep whichever is shorter —
  // the user's order may be stale or badly ordered. A seed only counts when it
  // already honours the pin (2-opt can never move the pinned node back).
  const seed = opts.seed && opts.seed.length === n ? opts.seed.slice() : null;
  const candidates = [];
  const honours = (o) => pinned == null || o[pinned] === pinned;
  if (seed && honours(seed)) candidates.push(seed);
  const nn = nearestNeighbor(m, 0);
  if (honours(nn)) candidates.push(nn);
  if (win) {
    const d = win.dinnerIndex;
    candidates.push(seatAfterDepot(nn, d)); // dinner as early as the tour allows
    candidates.push(seatLast(nn, d));       // dinner as late as the tour allows
    candidates.push(dinnerSlotSeed(nodes, m, win));
  }
  if (!candidates.length) candidates.push(nodes.map((_, i) => i)); // identity: honours any pin
  const better = (a, b) => {
    // feasible first; then the smaller violation; then the shorter cycle.
    const af = a.v === 0;
    const bf = b.v === 0;
    if (af !== bf) return af;
    if (!af && Math.abs(a.v - b.v) > 1e-9) return a.v < b.v;
    return a.len < b.len - 1e-9;
  };
  let best = null;
  for (const c of candidates) {
    let order = twoOptCycle(c, m, pinned);
    let v = 0;
    if (win) {
      v = windowViolation(dinnerArrival(nodes, order, win), win);
      if (v > 0) {
        order = repairTour(order, m, win, nodes);
        v = windowViolation(dinnerArrival(nodes, order, win), win);
      }
      if (v === 0) order = twoOptCycleWindowed(order, m, win, nodes);
    }
    const rec = { order, v, len: cycleLength(order, m) };
    if (!best || better(rec, best)) best = rec;
  }
  return best.order;
}

// ---- orienteering tour planner (v0.4.2) --------------------------------------

/**
 * OP planner: SELECT the largest-count subset of `candidates` that fits the
 * time budget, keeping every `mandatory` node in the tour, and order it as a
 * closed circuit leaving the depot (nodes[0]). Greedy insertion — each round
 * inserts the candidate whose cheapest slot costs the least EXTRA TIME (every
 * insertion adds exactly one pub, so least time per pub = most pubs that fit)
 * — then windowed 2-opt local search. TIE-BREAK: equal counts are broken by
 * least total travel time, the same criterion the 2-opt passes minimise
 * (documented per spec; cycle length is the solver's cost throughout).
 *
 * The dinner window machinery is REUSED from v0.4.1 (dinnerArrival,
 * windowViolation, repairTour, twoOptCycleWindowed) — this layer only picks
 * the subset; solveCircuit's passes still order it.
 *
 * opts:
 *   mandatory: node indices (≥1) that must be in the tour (starred pubs; the
 *     dinner node is forced in automatically when `window` or `dinnerIndex`
 *     names it).
 *   candidates: node indices (≥1) eligible for selection.
 *   dinnerIndex: node index of the reserved dinner (omit when there is none) —
 *     forced into the tour and charged dwellDinner even with NO window, so the
 *     budget check never under-counts a reservation's dwell.
 *   budget: { departureMin, endMin } — ABSOLUTE minutes from the same epoch
 *     the window uses (midnight wrap is the caller's job — see the app's
 *     endByMinutes). The budget ends at the LAST PUB: departure from the last
 *     stop (its arrival + its dwell) must be ≤ endMin; the closing leg home
 *     is untimed but still minimised (2-opt cycle cost). endMin ≤
 *     departureMin ⇒ INFEASIBLE 'no-time'.
 *   dwellPerStop / dwellDinner: minutes per stop / at dinner (simulateRoute
 *     semantics: the dwell counts AFTER arriving, before moving on).
 *   window: { dinnerIndex, earliestMin, latestMin, departureMin, dwellPerStop,
 *     matrix } — the v0.4.1 shape; departureMin should equal budget.
 *     departureMin. The tour's dinner arrival must land inside
 *     [earliestMin, latestMin]; insertions may never worsen the violation.
 *   durationMatrix: N×N seconds (Drive basis) — else straight-line crow.
 *
 * Returns { order, included, dropped, feasible, violation, reason }:
 *   order    node indices, depot (0) first — the planned tour;
 *   included every index in `order` (depot + mandatory + selected candidates);
 *   dropped  candidate indices that did NOT fit (the caller shows why);
 *   feasible true when the budget fits AND (with a window) the dinner arrival
 *     is inside it;
 *   violation minutes the best tour's dinner arrival is outside the window
 *     (0 when feasible or no window);
 *   reason   null | 'no-time' (end ≤ start) | 'mandatory-overflow' (the
 *     starred + dinner core alone exceeds the budget) | 'window' (no tour of
 *     mandatory + candidates lands dinner inside the window). Infeasible
 *     results still carry the best/closest tour so the caller can explain.
 *
 * Heuristic by design ("a good tour", not provably optimal): greedy insertion
 * + 2-opt at the ≤100-pub scale. With no window the selection is plain budget
 * knapsack-by-time; unroutable matrix legs fall back to crow walking minutes
 * (simulateRoute semantics) so the budget check agrees with the display.
 */
export function planTour(nodes, opts = {}) {
  const n = nodes.length;
  const none = { order: [], included: [], dropped: [], feasible: true, violation: 0, reason: null };
  if (n === 0) return none;
  const budget = opts.budget || {};
  const dep = Number.isFinite(budget.departureMin) ? budget.departureMin : 0;
  const end = Number.isFinite(budget.endMin) ? budget.endMin : Infinity;
  if (end <= dep) {
    return { order: [], included: [], dropped: [], feasible: false, violation: 0, reason: 'no-time' };
  }
  const dwellPerStop = Number.isFinite(opts.dwellPerStop) ? opts.dwellPerStop : DEFAULT_DWELL_PER_STOP;
  const dwellDinner = Number.isFinite(opts.dwellDinner) ? opts.dwellDinner : DEFAULT_DWELL_DINNER;
  const m = opts.durationMatrix ? prepMatrix(opts.durationMatrix) : distanceMatrix(nodes);
  const win = opts.window && opts.window.dinnerIndex >= 1 && opts.window.dinnerIndex < n
    ? opts.window
    : null;
  // v0.4.2: opts.dinnerIndex names the reserved dinner when NO window is set —
  // a reservation is never optional: forced into the tour, charged dwellDinner.
  const dinnerIndex = win ? win.dinnerIndex
    : (Number.isInteger(opts.dinnerIndex) && opts.dinnerIndex >= 1 && opts.dinnerIndex < n
      ? opts.dinnerIndex
      : -1);

  const mandatory = new Set([0]);
  for (const i of opts.mandatory || []) {
    if (Number.isInteger(i) && i >= 1 && i < n) mandatory.add(i);
  }
  if (dinnerIndex >= 0) mandatory.add(dinnerIndex); // dinner is always in the tour
  const candidates = (opts.candidates || []).filter(
    (i) => Number.isInteger(i) && i >= 1 && i < n && !mandatory.has(i)
  );

  // v0.6 item 4: the cross-crawl preference memory, as a number per node
  // (app.js folds state.pubPrefs through prefScore). It is a TIE-BREAK only —
  // the objective (most pubs / least time, window repair first) never moves:
  // equal-cost insertions go to the better-liked pub, and the drop list is
  // sorted best-first so the most-liked pub that didn't fit is one decision
  // away. No prefScores (or garbage) → every score 0 → the old behaviour.
  const pref = (i) => {
    const v = opts.prefScores ? opts.prefScores[i] : 0;
    return Number.isFinite(v) ? v : 0;
  };
  const byPref = (arr) => arr.sort((a, b) => pref(b) - pref(a)); // stable

  // simulateRoute's timing model: matrix legs when routable, else crow walking
  // minutes; dwell AFTER arriving (dinner's dwell counts too). The BUDGET
  // check stops at the LAST PUB: departure from the last stop (arrival + its
  // dwell) must beat `end` — the closing leg home is untimed ("it doesn't
  // matter how long it takes me to get home") but stays in the cycle cost the
  // 2-opt passes minimise.
  const tourEnd = (order) => {
    let t = dep;
    for (let i = 1; i < order.length; i++) {
      t += legMinutes(nodes, opts.durationMatrix || null, order[i - 1], order[i]);
      t += order[i] === dinnerIndex ? dwellDinner : dwellPerStop;
    }
    return t;
  };
  const violationOf = (order) => (win ? windowViolation(dinnerArrival(nodes, order, win), win) : 0);
  // Shortening-only local search (true reversal gain — exact on asymmetric
  // matrices), window-aware when a window is set: accepted moves leave the
  // dinner arrival feasible, and a shorter cycle can only help the budget.
  const reorder = (order, v) => {
    if (!win) return twoOptCycle(order, m, null);
    return v > 0 ? repairTour(order, m, win, nodes) : twoOptCycleWindowed(order, m, win, nodes);
  };

  // 1. Order the mandatory core (depot + starred + dinner) first.
  let order = nnOver(m, [...mandatory], 0);
  let curV = violationOf(order);
  if (win && curV > 0) order = repairTour(order, m, win, nodes);
  else order = reorder(order, curV);
  curV = violationOf(order);
  let curEnd = tourEnd(order);
  if (curEnd > end + 1e-9) {
    // The core alone overruns the budget: nothing fits, but show the attempt.
    return {
      order, included: order, dropped: byPref(candidates),
      feasible: false, violation: curV, reason: 'mandatory-overflow',
    };
  }

  // 2. Greedy insertion. FEASIBLE core (or no window): insert the candidate
  //    whose cheapest slot costs the least EXTRA TIME — every insertion adds
  //    exactly one pub, so least time per pub = most pubs that fit (and the
  //    tie-break: equal counts are broken by least travel time). WINDOW-
  //    INFEASIBLE core (e.g. dinner lands too early): insertions must STRICTLY
  //    reduce the violation — pick the biggest repair, ties by least cost —
  //    so candidates can still rescue the window instead of the budget being
  //    burned on neutral after-dinner stops.
  const remaining = new Set(candidates);
  let progress = true;
  while (progress) {
    progress = false;
    let best = null; // { c, s, end, v, cost }
    for (const c of remaining) {
      for (let s = 1; s <= order.length; s++) {
        const cand = [...order.slice(0, s), c, ...order.slice(s)];
        const e = tourEnd(cand);
        if (e > end + 1e-9) continue; // over budget
        const v2 = violationOf(cand);
        if (win) {
          if (curV === 0) { if (v2 > 1e-9) continue; } // keep the window feasible
          else if (v2 >= curV - 1e-9) continue; // infeasible: repair only
        }
        const cost = e - curEnd;
        const wins = !best || (curV > 0
          ? (v2 < best.v - 1e-9 || (Math.abs(v2 - best.v) <= 1e-9 && cost < best.cost - 1e-9))
          : cost < best.cost - 1e-9
            // v0.6 item 4: equal extra time → the better-liked pub wins the
            // slot (the objective — count, then time — is untouched).
            || (Math.abs(cost - best.cost) <= 1e-9 && pref(c) > pref(best.c)));
        if (wins) best = { c, s, end: e, v: v2, cost };
      }
    }
    if (best) {
      const prevOrder = order;
      const prevEnd = curEnd;
      order = [...order.slice(0, best.s), best.c, ...order.slice(best.s)];
      remaining.delete(best.c);
      curV = best.v;
      // v0.4.13: reorder is NOT shortening-only here — with the window still
      // infeasible, repairTour accepts LENGTHENING moves that reduce the
      // violation. Re-check the budget and UNDO the insertion when the repair
      // pushed the tour over: the budget is hard, the window is soft, and the
      // candidate goes back to `dropped` (the pre-insertion state was
      // budget-checked, so the undone tour always fits).
      order = reorder(order, curV);
      curV = violationOf(order);
      curEnd = tourEnd(order);
      if (curEnd > end + 1e-9) {
        order = prevOrder;
        curEnd = prevEnd;
        curV = violationOf(order);
      }
      progress = true; // remaining shrank either way — keep trying the rest
    }
  }

  // v0.6 item 4: best-first — the drop list leads with the pub the crawler
  // likes most that didn't fit.
  const dropped = byPref(candidates.filter((i) => !order.includes(i)));
  if (win && curV > 0) {
    return { order, included: order, dropped, feasible: false, violation: curV, reason: 'window' };
  }
  return { order, included: order, dropped, feasible: true, violation: 0, reason: null };
}

// ---- full-tour planner (v0.4.11, the TSP mode) -------------------------------

/**
 * TSP planner: visit ALL nodes as a closed circuit leaving the depot
 * (nodes[0]), then check the [departure, finish-by] budget with planTour's
 * EXACT tourEnd semantics (legs + dwells, dinner charged dwellDinner, the
 * bound is the LAST-PUB DEPARTURE — the walk home is untimed).
 *
 * Ordering reuses solveCircuit's machinery: nearest-neighbour seed over ALL
 * nodes + 2-opt; with a window set, the repair/windowed-2-opt passes minimise
 * the dinner violation (dinner is SOFT here: it stays in the tour, and the
 * violation is reported so the caller can warn "dinner lands N min off").
 *
 * opts: same shape as planTour (budget, window, dinnerIndex, dwellPerStop,
 *   dwellDinner, durationMatrix). mandatory/candidates are IGNORED — every
 *   node is in the tour by definition.
 *
 * Returns planTour-shaped { order, included, dropped: [], feasible,
 *   violation, reason }: feasible true when the budget fits (the window NEVER
 *   fails the tour — violation > 0 means "keep dinner, warn"); reason
 *   null | 'no-time' (end ≤ start) | 'budget' (the all-points tour overruns)
 *   | 'too-many-pubs' (v0.4.14: the pool exceeds MAX_PLAN_PUBS — refused
 *   before any solving, nothing dropped, order empty).
 *
 * Heuristic by design, same as planTour: NN + 2-opt at the ≤100-pub scale.
 */
export function planFullTour(nodes, opts = {}) {
  const n = nodes.length;
  if (n === 0) return { order: [], included: [], dropped: [], feasible: true, violation: 0, reason: null };
  // v0.4.14: the hard cap — refuse an oversized pool BEFORE any solve work
  // (nodes[0] is the depot by contract, so pubs = nodes.length - 1). The
  // caller (app.js) records the refusal in lastPlan; the INFEASIBLE home
  // at the top of the 5 · Tour pane says why.
  if (n - 1 > MAX_PLAN_PUBS) {
    return { order: [], included: [], dropped: [], feasible: false, violation: 0, reason: 'too-many-pubs' };
  }
  const budget = opts.budget || {};
  const dep = Number.isFinite(budget.departureMin) ? budget.departureMin : 0;
  const end = Number.isFinite(budget.endMin) ? budget.endMin : Infinity;
  if (end <= dep) {
    return { order: [], included: [], dropped: [], feasible: false, violation: 0, reason: 'no-time' };
  }
  const dwellPerStop = Number.isFinite(opts.dwellPerStop) ? opts.dwellPerStop : DEFAULT_DWELL_PER_STOP;
  const dwellDinner = Number.isFinite(opts.dwellDinner) ? opts.dwellDinner : DEFAULT_DWELL_DINNER;
  const win = opts.window && opts.window.dinnerIndex >= 1 && opts.window.dinnerIndex < n
    ? opts.window
    : null;
  const dinnerIndex = win ? win.dinnerIndex
    : (Number.isInteger(opts.dinnerIndex) && opts.dinnerIndex >= 1 && opts.dinnerIndex < n
      ? opts.dinnerIndex : -1);

  // The all-points cycle: solveCircuit with no seed and no pin — its NN seed
  // runs over every node, and the windowed passes minimise the soft violation.
  const order = solveCircuit(nodes, { durationMatrix: opts.durationMatrix || null, window: win || null });
  const violation = win ? windowViolation(dinnerArrival(nodes, order, win), win) : 0;

  // planTour's budget check, verbatim: depart `dep`, add each leg + dwell,
  // dinner charged dwellDinner; the bound is the LAST-PUB departure.
  const tourEnd = (o) => {
    let t = dep;
    for (let i = 1; i < o.length; i++) {
      t += legMinutes(nodes, opts.durationMatrix || null, o[i - 1], o[i]);
      t += o[i] === dinnerIndex ? dwellDinner : dwellPerStop;
    }
    return t;
  };
  const feasible = tourEnd(order) <= end + 1e-9;
  return {
    order,
    included: order,
    dropped: [],
    feasible,
    violation,
    reason: feasible ? null : 'budget',
  };
}

// ---- solver dispatch with the TSP→OP hand-off (v0.10.5) ----------------------

/**
 * The Plan-tour dispatch (was inline in app.js's runSelectedSolver — app.js
 * isn't Node-importable, so the logic lives HERE where unit tests pin it).
 *
 * 'tsp' (the default): planFullTour — every pool point, depot pinned. A
 *   feasible result, or ANY refusal other than the two hand-off triggers, is
 *   returned as-is ('no-time' and friends mean "nothing is planned either
 *   way"). A 'budget' overrun OR a 'too-many-pubs' refusal (the v0.4.14 cap)
 *   hands off to planTour: the OP planner is deliberately UNCAPPED (v0.4.14)
 *   and selection-from-a-big-pool is its purpose — so an oversized pool gets
 *   the best tour that fits + the dropped list instead of dead-ending
 *   INFEASIBLE ("press Plan, get the best tour", pools of 20 or 200).
 * 'op' (anything else): planTour as-is, no hand-off.
 *
 * Returns { result, fellBack }: result is always planTour-shaped; fellBack is
 * false, or the reason the hand-off fired ('budget' | 'too-many-pubs') — the
 * caller's notice reads it to say WHICH failure sent the plan to OP.
 */
export function solveWithFallback(nodes, opts, solver) {
  if (solver === 'tsp') {
    const full = planFullTour(nodes, opts);
    if (full.feasible || (full.reason !== 'budget' && full.reason !== 'too-many-pubs')) {
      return { result: full, fellBack: false };
    }
    return { result: planTour(nodes, opts), fellBack: full.reason };
  }
  return { result: planTour(nodes, opts), fellBack: false };
}

// ---- dwell-inclusive forward simulation (v0.4, windowed in v0.4.1) ---------

export const DEFAULT_DWELL_PER_STOP = 20; // minutes per pub ("a drink")
export const DEFAULT_DWELL_DINNER = 90;   // minutes at dinner
export const DEFAULT_DWELL_START = 0;     // minutes at the start before departure

/**
 * Forward simulation of a crawl on the ACTIVE basis. Assemble at
 * `startMinutes` at nodes[order[0]] (the depot), spend `dwellStart` there,
 * DEPART at startMinutes + dwellStart; add travel per leg (matrix seconds when
 * `matrix` is given, else straight-line walking), then dwell at each stop
 * (dwellDinner at the dinner node, dwellPerStop elsewhere) before continuing.
 * No dwell on the return leg — the circuit ends back at the depot.
 *
 * opts: { matrix (N×N seconds|null), dwellPerStop, dwellDinner, dwellStart,
 *         dinnerIndex (node index of the dinner stop, or -1),
 *         startMinutes (minutes from midnight),
 *         dwellExtra ({ index, min }|null — v0.5 item c: extra dwell on ONE
 *           node (the open stay's "give me more time"); arrivals at later
 *           stops shift by min, the order never changes),
 *         window ({ earliestMin, latestMin }|null — the dinner arrival must
 *           fall inside it; a latest bound behind startMinutes is read across
 *           midnight, as in v0.4) }
 * Returns { arrivalsMin (per stop, minutes from midnight),
 *           dinnerArrivalMin|null, slackMin|null (latest − arrival; <0 = late),
 *           feasible (arrival inside the window, or no window set),
 *           totalTravelMin (incl. the closing leg home),
 *           totalDwellMin (incl. the start dwell),
 *           lastDepartMin (departure from the LAST stop — the v0.4.2 budget
 *             bound: the finish-by applies here, the walk home is untimed),
 *           endMin (back at the depot, incl. the closing leg),
 *           fallbackLegs }.
 * A window bound at or before the start is read as the NEXT day (crawls cross
 * midnight). Matrix legs that are null/unroutable fall back to straight-line
 * walking minutes and are counted in `fallbackLegs` so the UI can say so.
 * `feasible` is false when a window is set and dinner arrives outside it —
 * the window is hard: it is never relaxed and starred stops are never
 * silently dropped (the caller flags INFEASIBLE and says why).
 */
export function simulateRoute(nodes, order, opts = {}) {
  const dwellPerStop = Number.isFinite(opts.dwellPerStop) ? opts.dwellPerStop : DEFAULT_DWELL_PER_STOP;
  const dwellDinner = Number.isFinite(opts.dwellDinner) ? opts.dwellDinner : DEFAULT_DWELL_DINNER;
  const dwellStart = Number.isFinite(opts.dwellStart) ? opts.dwellStart : DEFAULT_DWELL_START;
  const dinnerIndex = opts.dinnerIndex != null ? opts.dinnerIndex : -1;
  const startMinutes = Number.isFinite(opts.startMinutes) ? opts.startMinutes : 0;
  // v0.5 item c: "Give me more time" — extra dwell on ONE stop (the open
  // stay's extension). Arrivals at every LATER stop shift by its minutes; the
  // order never changes (the solver is NOT re-run). Validated: a usable
  // { index, min } — anything else is ignored.
  const dwellExtra = opts.dwellExtra
    && Number.isInteger(opts.dwellExtra.index) && opts.dwellExtra.index >= 0
    && Number.isFinite(opts.dwellExtra.min) && opts.dwellExtra.min > 0
    ? { index: opts.dwellExtra.index, min: opts.dwellExtra.min }
    : null;
  let win = null;
  if (opts.window && Number.isFinite(opts.window.earliestMin) && Number.isFinite(opts.window.latestMin)) {
    // A LATEST bound behind the start is read across midnight (v0.4 rule —
    // crawls run late). The earliest bound is passed through as given: callers
    // derive it from an already-wrapped target (fixed mode) or a raw range,
    // and an arrival can never precede the departure anyway.
    win = {
      earliestMin: opts.window.earliestMin,
      latestMin: opts.window.latestMin < startMinutes ? opts.window.latestMin + 1440 : opts.window.latestMin,
    };
  }
  const m = opts.matrix || null;

  const legMin = (a, b) => {
    if (m) {
      const v = m[a] ? m[a][b] : null;
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { min: v / 60, fellBack: false };
    }
    return { min: travelMinutes(haversine(nodes[a], nodes[b]), 'walking'), fellBack: !!m };
  };

  const arrivalsMin = [];
  let t = startMinutes + dwellStart; // depart the start at its target + dwell
  let travel = 0;
  let dwell = dwellStart;
  let fallbackLegs = 0;
  for (let j = 1; j < order.length; j++) {
    const { min, fellBack } = legMin(order[j - 1], order[j]);
    if (fellBack) fallbackLegs++;
    travel += min;
    t += min;
    arrivalsMin.push(t);
    const stay = (order[j] === dinnerIndex ? dwellDinner : dwellPerStop)
      + (dwellExtra && order[j] === dwellExtra.index ? dwellExtra.min : 0);
    dwell += stay;
    t += stay;
  }
  // The closing leg: the circuit ends back at the depot (no dwell there).
  // lastDepartMin = departure from the LAST stop (arrival + its dwell) — the
  // v0.4.2 budget bound: the finish-by applies to leaving the last pub, the
  // walk home is untimed. endMin keeps the full return for the display.
  const lastDepartMin = t; // departure from the last stop (arrival + its dwell)
  let endMin = t;
  if (order.length >= 2) {
    const { min, fellBack } = legMin(order[order.length - 1], order[0]);
    if (fellBack) fallbackLegs++;
    travel += min;
    endMin = t + min;
  }
  // dinnerArrival = the arrival at the leg that ENTERS the dinner node.
  let dinnerArr = null;
  if (dinnerIndex >= 0) {
    for (let j = 1; j < order.length; j++) {
      if (order[j] === dinnerIndex) { dinnerArr = arrivalsMin[j - 1]; break; }
    }
  }
  const slackMin = (win && dinnerArr != null) ? win.latestMin - dinnerArr : null;
  const feasible = (win && dinnerArr != null)
    ? (dinnerArr >= win.earliestMin && dinnerArr <= win.latestMin)
    : true;
  return {
    arrivalsMin,
    dinnerArrivalMin: dinnerArr,
    slackMin,
    feasible,
    totalTravelMin: travel,
    totalDwellMin: dwell,
    lastDepartMin,
    endMin,
    fallbackLegs,
  };
}

// On-crawl: best order through `pubs` starting from `pos` (a {lat,lng} that is
// NOT itself a stop). Returns { order (indices into pubs), length, unit }:
// length is km (unit 'km') or road MINUTES (unit 'min') when `durations` — a
// pubs×pubs seconds matrix aligned to `pubs` — is given. v0.4.9: the road-time
// path fills pub→pub legs from the matrix (a null/garbage cell falls back to
// the crow estimate at driving speed — the legStats fallback); `pos`'s own
// legs stay the crow estimate at driving speed (the position is not in the
// matrix, same as legStats' free-point leg).
export function planFromPosition(pos, pubs, durations) {
  if (pubs.length === 0) return { order: [], length: 0, unit: 'km' };
  if (pubs.length === 1) return { order: [0], length: haversine(pos, pubs[0]), unit: 'km' };
  const all = [pos, ...pubs];
  const n = pubs.length;
  const dur = Array.isArray(durations) && durations.length === n ? durations : null;
  let m;
  if (dur) {
    m = Array.from({ length: n + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const sec = dur[i] ? dur[i][j] : null;
        m[1 + i][1 + j] = (typeof sec === 'number' && Number.isFinite(sec) && sec > 0)
          ? sec / 60
          : travelMinutes(haversine(pubs[i], pubs[j]), 'driving');
      }
    }
    for (let j = 0; j < n; j++) {
      const min = travelMinutes(haversine(pos, pubs[j]), 'driving');
      m[0][1 + j] = min;
      m[1 + j][0] = min;
    }
  } else {
    m = distanceMatrix(all);
  }
  const order = solveTSP(all, dur ? { fixedStart: 0, durationMatrix: m } : { fixedStart: 0 });
  return {
    order: order.slice(1).map((i) => i - 1),
    length: tourLength(order, m),
    unit: dur ? 'min' : 'km',
  };
}

// Suggestion helper: find the pub that costs the most detour — i.e. the one we
// save the most by dropping. For each candidate we re-solve the route without
// it; the difference from the full route is its marginal cost. Returns
// { pub, index, cost, total, unit } or null when there are < 2 pubs: cost/total
// are km (unit 'km') or road minutes (unit 'min') when `durations` is given.
export function suggestDrop(pos, pubs, durations) {
  if (pubs.length < 2) return null;
  const durOk = Array.isArray(durations) && durations.length === pubs.length;
  const full = planFromPosition(pos, pubs, durOk ? durations : null);
  let best = null;
  for (let idx = 0; idx < pubs.length; idx++) {
    const keepIdx = [];
    for (let i = 0; i < pubs.length; i++) if (i !== idx) keepIdx.push(i);
    const rest = keepIdx.map((i) => pubs[i]);
    // The dropped pub's row/column must leave the matrix with the pub.
    const subM = durOk
      ? keepIdx.map((a) => keepIdx.map((b) => (durations[a] ? durations[a][b] : null)))
      : null;
    const wo = planFromPosition(pos, rest, subM);
    const cost = Math.max(0, full.length - wo.length);
    if (!best || cost > best.cost) {
      best = { pub: pubs[idx], index: idx, cost, total: full.length, unit: full.unit };
    }
  }
  return best;
}