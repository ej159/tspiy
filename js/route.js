// route.js — the tour solver (nearest-neighbour + 2-opt) and the dwell-inclusive
// forward simulation. Works on straight-line distances (the Crow basis) or, when
// given a duration matrix (the Drive basis, from js/matrix.js), on OSRM road
// times. v0.4: routes are CLOSED CIRCUITS — solveCircuit optimises the cycle
// depot → stops → … → depot, with the depot pinned first and (optionally) the
// dinner stop pinned at its user-given index. The open-path planRoute stays for
// on-crawl helpers (drop suggestions) and for routes with no resolvable start.

import { haversine, travelMinutes } from './geo.js';

// Unroutable matrix cells become this large finite penalty: the solver avoids
// them when a routable alternative exists, and stays deterministic when it
// can't (no Infinity/NaN comparisons, no crashes).
export const UNROUTABLE = 1e9;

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

// Solve the closed tour over `nodes`, where nodes[0] is the depot (start).
// Returns an order of node indices with order[0] === 0 (depot first; the cycle
// implicitly returns to it after the last node).
// opts.durationMatrix: N×N seconds — when present the solver works on road
//   times instead of straight-line distance (depot legs included).
// opts.pinnedIndex: a node index (≥ 1) that must keep its position (dinner).
export function solveCircuit(nodes, opts = {}) {
  const n = nodes.length;
  if (n <= 1) return nodes.map((_, i) => i);
  const m = opts.durationMatrix ? prepMatrix(opts.durationMatrix) : distanceMatrix(nodes);
  const pinned = opts.pinnedIndex != null && opts.pinnedIndex >= 1 && opts.pinnedIndex < n
    ? opts.pinnedIndex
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
  if (!candidates.length) candidates.push(nodes.map((_, i) => i)); // identity: honours any pin
  let best = null;
  let bestLen = Infinity;
  for (const c of candidates) {
    const order = twoOptCycle(c, m, pinned);
    const len = cycleLength(order, m);
    if (len < bestLen) { bestLen = len; best = order; }
  }
  return best;
}

// ---- dwell-inclusive forward simulation (v0.4) -----------------------------

export const DEFAULT_DWELL_PER_STOP = 20; // minutes per pub ("a drink")
export const DEFAULT_DWELL_DINNER = 90;   // minutes at dinner

/**
 * Forward simulation of a crawl on the ACTIVE basis. Depart `startMinutes`
 * from nodes[order[0]] (the depot); add travel per leg (matrix seconds when
 * `matrix` is given, else straight-line walking), then dwell at each stop
 * (dwellDinner at the dinner node, dwellPerStop elsewhere) before continuing.
 *
 * opts: { matrix (N×N seconds|null), dwellPerStop, dwellDinner,
 *         dinnerIndex (node index of the dinner stop, or -1),
 *         startMinutes (minutes from midnight), targetMinutes (deadline|null) }
 * Returns { arrivalsMin (per stop, minutes from midnight),
 *           dinnerArrivalMin|null, slackMin|null (target − arrival; <0 = late),
 *           feasible, totalTravelMin (incl. the closing leg home),
 *           totalDwellMin, endMin (back at the depot), fallbackLegs }.
 * A target at or before the start is read as the NEXT day (crawls cross
 * midnight). Matrix legs that are null/unroutable fall back to straight-line
 * walking minutes and are counted in `fallbackLegs` so the UI can say so.
 * `feasible` is false only when a target is set and dinner arrives after it —
 * the dinner deadline is hard: it is never relaxed and starred stops are never
 * silently dropped (the caller flags INFEASIBLE and says why).
 */
export function simulateRoute(nodes, order, opts = {}) {
  const dwellPerStop = Number.isFinite(opts.dwellPerStop) ? opts.dwellPerStop : DEFAULT_DWELL_PER_STOP;
  const dwellDinner = Number.isFinite(opts.dwellDinner) ? opts.dwellDinner : DEFAULT_DWELL_DINNER;
  const dinnerIndex = opts.dinnerIndex != null ? opts.dinnerIndex : -1;
  const startMinutes = Number.isFinite(opts.startMinutes) ? opts.startMinutes : 0;
  let target = opts.targetMinutes;
  if (typeof target === 'number' && Number.isFinite(target) && target < startMinutes) target += 1440;
  const m = opts.matrix || null;

  const legMin = (a, b) => {
    if (m) {
      const v = m[a] ? m[a][b] : null;
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { min: v / 60, fellBack: false };
    }
    return { min: travelMinutes(haversine(nodes[a], nodes[b]), 'walking'), fellBack: !!m };
  };

  const arrivalsMin = [];
  let t = startMinutes;
  let travel = 0;
  let dwell = 0;
  let fallbackLegs = 0;
  for (let j = 1; j < order.length; j++) {
    const { min, fellBack } = legMin(order[j - 1], order[j]);
    if (fellBack) fallbackLegs++;
    travel += min;
    t += min;
    arrivalsMin.push(t);
    const stay = order[j] === dinnerIndex ? dwellDinner : dwellPerStop;
    dwell += stay;
    t += stay;
  }
  // The closing leg: the circuit ends back at the depot (no dwell there).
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
  const slackMin = (typeof target === 'number' && Number.isFinite(target) && dinnerArr != null)
    ? target - dinnerArr
    : null;
  return {
    arrivalsMin,
    dinnerArrivalMin: dinnerArr,
    slackMin,
    feasible: slackMin == null ? true : slackMin >= 0,
    totalTravelMin: travel,
    totalDwellMin: dwell,
    endMin,
    fallbackLegs,
  };
}

// On-crawl: best order through `pubs` starting from `pos` (a {lat,lng} that is
// NOT itself a stop). Returns { order (indices into pubs), length (km, incl.
// pos -> first stop) }.
export function planFromPosition(pos, pubs) {
  if (pubs.length === 0) return { order: [], length: 0 };
  if (pubs.length === 1) return { order: [0], length: haversine(pos, pubs[0]) };
  const all = [pos, ...pubs];
  const m = distanceMatrix(all);
  const order = solveTSP(all, { fixedStart: 0 });
  return {
    order: order.slice(1).map((i) => i - 1),
    length: tourLength(order, m),
  };
}

// Suggestion helper: find the pub that costs the most detour — i.e. the one we
// save the most by dropping. For each candidate we re-solve the route without
// it; the difference from the full route is its marginal cost. Returns
// { pub, index, costKm, totalKm } or null when there are < 2 pubs.
export function suggestDrop(pos, pubs) {
  if (pubs.length < 2) return null;
  const full = planFromPosition(pos, pubs);
  let best = null;
  for (let idx = 0; idx < pubs.length; idx++) {
    const rest = pubs.filter((_, i) => i !== idx);
    const wo = planFromPosition(pos, rest);
    const costKm = Math.max(0, full.length - wo.length);
    if (!best || costKm > best.costKm) best = { pub: pubs[idx], index: idx, costKm };
  }
  return { ...best, totalKm: full.length };
}