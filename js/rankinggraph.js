// rankinggraph.js — v0.7.0 item 1: the ranking GRAPH layer. PURE functions
// only (no DOM, no state imports), sitting ON TOP of js/ranking.js — the
// comparison engine (recordComparison / deriveOrder / prefScore) is UNCHANGED
// and stays the data layer; this module derives the BAND visualisation and
// the pair LOCKS from the same `comparisons` records. Node-importable and
// unit-tested, the ranking.js / journey.js pattern.
//
// TWO LAYINGS OF ONE ORDER:
//   - deriveOrder gives ONE total order (best first). A BAND is a consecutive
//     run of that total order that NO locked win edge straddles: the pubs in
//     one band are "about the same rank". Band boundaries come ONLY from
//     comparison evidence — a locked (strongly supported) win crossing the
//     cut — never from arbitrary spacing: weak evidence alone never splits.
//   - A pair is LOCKED when its win margin (wins − losses across EVERY
//     recorded comparison of that pair) reaches LOCK_MARGIN. The locks define
//     the boundaries; the total order still places pubs WITHIN a band.
//
// Pubs with no comparisons at all wait, muted, in a single trailing
// 'unranked' band. Pseudo-stops (@dinner / @start) are ordinary ids here —
// they rank in THIS crawl's order exactly like rankedStops does.

import { deriveOrder, validComparison, pairKey, prefScore } from './ranking.js';

// Wins-minus-losses a pair needs before its result counts as LOCKED (strong
// enough to define a band boundary). 2: a single 1–0 is not "consistently".
export const LOCK_MARGIN = 2;

// One pub's {w, l, t} across the well-formed comparisons that involve it.
export function pubStats(comparisons, id) {
  const s = { w: 0, l: 0, t: 0 };
  if (typeof id !== 'string' || !id) return s;
  for (const c of comparisons || []) {
    if (!validComparison(c)) continue;
    if (c.a === id) {
      if (c.win === 'tie') s.t++;
      else if (c.win === 'a') s.w++;
      else s.l++;
    } else if (c.b === id) {
      if (c.win === 'tie') s.t++;
      else if (c.win === 'b') s.w++;
      else s.l++;
    }
  }
  return s;
}

// A pub's confidence in [-1, 1] — the engine's own prefScore over its record
// (1 = won everything, −1 = lost everything, 0 = neutral / no comparisons).
export function confidence(comparisons, id) {
  return prefScore(pubStats(comparisons, id));
}

// Every compared pair, aggregated: { a, b, winner, w, l, t, locked }.
// a/b are the pair's ids sorted (a < b); w = a's wins and l = b's wins across
// ALL well-formed records of the pair (ties count in t, never in the margin).
// winner: 'a' | 'b' when one side leads, null when level (even, or all ties).
// locked: a real winner whose margin |w − l| ≥ LOCK_MARGIN.
// NOTE: counts, not deriveOrder's last-answer-wins — a lock asks "did A
// CONSISTENTLY beat B"; the total order asks "what was the last word". The
// two can disagree on contradictory histories; deriveOrder stays the arbiter
// of order, locks only propose boundaries (bands() applies the straddle rule).
// Output: first-appearance order of the pair key — deterministic.
export function pairLocks(comparisons) {
  const seen = new Map();
  for (const c of comparisons || []) {
    if (!validComparison(c)) continue;
    const key = pairKey(c.a, c.b);
    let e = seen.get(key);
    if (!e) {
      e = {
        a: c.a < c.b ? c.a : c.b,
        b: c.a < c.b ? c.b : c.a,
        w: 0, l: 0, t: 0, winner: null, locked: false,
      };
      seen.set(key, e);
    }
    if (c.win === 'tie') {
      e.t++;
    } else {
      const winner = c.win === 'a' ? c.a : c.b;
      if (winner === e.a) e.w++;
      else e.l++;
    }
  }
  const out = [];
  for (const e of seen.values()) {
    e.winner = e.w > e.l ? e.a : e.l > e.w ? e.b : null;
    e.locked = !!e.winner && Math.abs(e.w - e.l) >= LOCK_MARGIN;
    out.push(e);
  }
  return out;
}

// The ranking BANDS over `ids` (default: every id named in the comparisons),
// best first: [{ pubs: [ids], unranked }] — each band an ordered list of pubs
// about the same rank. The algorithm:
//   1. universe: `ids` when given (garbage dropped, order kept), else the ids
//      named by the well-formed comparisons.
//   2. comparisons are confined to the universe (both ids known) — a record
//      naming a stranger gives no ordering information here.
//   3. ranked pubs get deriveOrder's TOTAL order; pubs with no comparisons
//      are set aside for the trailing unranked band.
//   4. walking that order, a cut between two consecutive pubs splits ONLY
//      where a locked win straddles it (winner at or above the cut, loser at
//      or below). A lock running "upward" against the total order (contradictory
//      history) straddles nothing — deriveOrder's order stands.
// Deterministic; a clean partition — every universe id appears exactly once.
export function bands(comparisons, ids = null) {
  // 1. universe.
  let universe = [];
  const seen = new Set();
  const push = (id) => {
    if (typeof id === 'string' && id && !seen.has(id)) { seen.add(id); universe.push(id); }
  };
  if (Array.isArray(ids)) {
    for (const id of ids) push(id);
  } else {
    for (const c of comparisons || []) {
      if (!validComparison(c)) continue;
      push(c.a);
      push(c.b);
    }
  }
  if (!universe.length) return [];
  // 2. comparisons confined to the universe.
  const comps = (comparisons || []).filter(
    (c) => validComparison(c) && seen.has(c.a) && seen.has(c.b));
  const compared = new Set();
  for (const c of comps) { compared.add(c.a); compared.add(c.b); }
  const ranked = universe.filter((id) => compared.has(id));
  const unranked = universe.filter((id) => !compared.has(id));
  // 3. the total order of the ranked pubs.
  const order = deriveOrder(ranked, comps);
  const pos = new Map(order.map((id, i) => [id, i]));
  // 4. split where a locked win straddles the cut.
  const locks = pairLocks(comps);
  const out = [];
  let cur = [];
  for (let i = 0; i < order.length; i++) {
    cur.push(order[i]);
    if (i === order.length - 1) break;
    const straddles = locks.some((L) => {
      if (!L.locked) return false;
      const loser = L.winner === L.a ? L.b : L.a;
      return pos.get(L.winner) <= i && pos.get(loser) > i;
    });
    if (straddles) { out.push({ pubs: cur, unranked: false }); cur = []; }
  }
  if (cur.length) out.push({ pubs: cur, unranked: false });
  if (unranked.length) out.push({ pubs: unranked, unranked: true });
  return out;
}

// The CHART's edges (v0.7.0 item 2): compared pairs whose pubs sit in
// ADJACENT bands — the chart joins neighbours only (a long-range line would
// cut across bands it does not explain). Same-band pairs and pairs two or
// more bands apart get no edge. A tie-only pair (no winner — even wins or all
// ties) gets no edge either: it carries no direction to draw. Output entries:
// { a, b, winner, w, l, t, locked, from, to } — a/b as pairLocks sorts them,
// from/to the ascending band indices. Label for the drawing: the winner-first
// record — winner === a ? `${w}–${l}` : `${l}–${w}`. Deterministic.
export function bandEdges(comparisons, ids = null) {
  const bs = bands(comparisons, ids);
  if (bs.length < 2) return [];
  const bandOf = new Map();
  bs.forEach((b, i) => { for (const id of b.pubs) bandOf.set(id, i); });
  const out = [];
  for (const e of pairLocks(comparisons)) {
    const ia = bandOf.get(e.a);
    const ib = bandOf.get(e.b);
    if (ia === undefined || ib === undefined) continue; // stranger to the universe
    if (Math.abs(ia - ib) !== 1) continue;               // neighbours only
    if (!e.winner) continue;                             // tie-only: no direction
    out.push({
      a: e.a, b: e.b, winner: e.winner, w: e.w, l: e.l, t: e.t,
      locked: e.locked, from: Math.min(ia, ib), to: Math.max(ia, ib),
    });
  }
  return out;
}