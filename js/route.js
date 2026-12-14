// route.js — the open-path TSP solver (nearest-neighbour + 2-opt). Works on
// straight-line distances (the Crow basis) or, when given a duration matrix
// (the Drive basis, from js/matrix.js), on OSRM road times. No fixed
// return-to-start: a bar crawl ends at the last pub, so this optimises a
// Hamiltonian *path*, not a cycle.

import { haversine } from './geo.js';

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
// Returns indices into `pubs`.
export function planRoute(pubs, opts = {}) {
  return solveTSP(pubs, opts);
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