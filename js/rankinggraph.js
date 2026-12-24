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

import { deriveOrder, validComparison, pairKey } from './ranking.js';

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

// The CHART's arrows (v0.7.0, CONFIRMED design): EVERY win is an arrow between
// the winner's and the loser's pubs — ANY two bands, not just adjacent ones (a
// long arrow is fine; it explains the bands it spans). A TIE places NO arrow —
// it carries no direction to draw. A win that CONTRADICTS the stronger
// consensus — deriveOrder's total order places the loser ABOVE the winner (a
// later answer overrode it, or it is a cycle-break loser) — is flagged
// `dashed`; the renderer draws those dashed. Output: one entry per well-formed
// WIN record, in record order — { a, b, winner, from, to, dashed }: a/b the
// record's ids, winner the preferred id, from/to the winner's/loser's band
// indices (equal when both sit in one band). Records naming a stranger to the
// universe place no arrow. Deterministic.
export function winArrows(comparisons, ids = null) {
  const bs = bands(comparisons, ids);
  if (!bs.length) return [];
  const bandOf = new Map();
  const universe = [];
  const seen = new Set();
  bs.forEach((b, i) => {
    for (const id of b.pubs) {
      bandOf.set(id, i);
      if (!seen.has(id)) { seen.add(id); universe.push(id); }
    }
  });
  // The consensus order over the universe (deriveOrder: last answer wins,
  // cycles broken deterministically). Unranked pubs ride along neutral; every
  // arrow's winner and loser are ranked, so both always have a position.
  const comps = (comparisons || []).filter(
    (c) => validComparison(c) && seen.has(c.a) && seen.has(c.b));
  const order = deriveOrder(universe, comps);
  const pos = new Map(order.map((id, i) => [id, i]));
  const out = [];
  for (const c of comps) {
    if (c.win === 'tie') continue; // a tie places no arrow
    const winner = c.win === 'a' ? c.a : c.b;
    const loser = c.win === 'a' ? c.b : c.a;
    const from = bandOf.get(winner);
    const to = bandOf.get(loser);
    if (from === undefined || to === undefined) continue;
    // Contradicts the consensus: the loser sits ABOVE the winner in the order.
    const dashed = pos.get(loser) < pos.get(winner);
    out.push({ a: c.a, b: c.b, winner, from, to, dashed });
  }
  return out;
}

/**
 * v0.10.0 item 2: deterministic SLOT TARGETS for the d3 force graph — one
 * {x, y} per pub: x = its band's column centre (bands run left → right, best
 * first — the CONFIRMED v0.7.0 layout, kept), y = its evenly spaced fan slot
 * inside the band (order preserved top → bottom). The simulation seeds from
 * these and settles elastically around them (forceX/forceY targets); the
 * renderer owns the pixels. `bs` is a bands() result; `padding` may override
 * { left, right, top, bottom } (defaults mirror the v0.7.0 chart's margins).
 * Pure geometry — Node-testable, like the rest of this module.
 */
export function bandSlots(bs, width, height, padding = {}) {
  const pad = { left: 40, right: 40, top: 24, bottom: 44, ...padding };
  const n = Array.isArray(bs) ? bs.length : 0;
  const plotW = Math.max(1, width - pad.left - pad.right);
  const plotH = Math.max(1, height - pad.top - pad.bottom);
  const nodes = [];
  const bandX = [];
  for (let i = 0; i < n; i++) {
    const x = n === 1 ? pad.left + plotW / 2 : pad.left + ((i + 0.5) * plotW) / n;
    bandX.push(x);
    const pubs = (bs[i] && bs[i].pubs) || [];
    const m = pubs.length;
    pubs.forEach((id, j) => {
      nodes.push({
        id,
        band: i,
        unranked: !!(bs[i] && bs[i].unranked),
        x,
        y: pad.top + ((j + 0.5) * plotH) / m,
      });
    });
  }
  return { nodes, bandX };
}