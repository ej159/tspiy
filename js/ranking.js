// ranking.js — v0.6 item 1: the POI RANKING engine. PURE functions only (no
// DOM, no state imports) so the UI, the exports and the unit tests share one
// source of truth — the js/journey.js pattern.
//
// Pairwise comparisons ("A or B — which did you prefer?") derive a TOTAL ORDER
// over the visited pubs. TIES ARE REAL: an answer may be "about the same"
// (win: 'tie'). A tie is recorded but places NO strict constraint — the total
// order breaks ties deterministically (see deriveOrder).
//
// ADAPTIVE SELECTION (nextPair): merge-insertion / binary-search style. The
// pub being ranked is placed into the order of the already-compared pubs by
// comparing it against the MIDPOINT of its candidate window — each answer
// halves the window, so placing n pubs costs O(n log n) questions and every
// question is maximally informative for the total order. A caller stops when
// nextPair returns null (nothing left worth asking). v0.7.0: nextPair backs
// the Rank tab's suggested pair (the v0.6 alarm session that used to call it
// is retired — comparisons happen on the Rank tab, any time).
//
// DETERMINISM: the same comparisons always derive the same order. Tie-break
// rule (deriveOrder): Kahn topological sort of the "beat" graph with priority
// = higher net wins first (wins − losses), then earlier visit order. Pubs with
// no comparisons are neutral (net 0): they sit ABOVE pubs that have only lost
// ("known worse") and BELOW pubs that have only won. Contradictory answers
// (cycles) cannot crash or reorder nondeterministically — the leftover cycle
// nodes are appended by the same priority.

// Unordered pair key — order-independent, so (a,b) and (b,a) are one pair.
export function pairKey(a, b) {
  return a < b ? a + '\u0000' + b : b + '\u0000' + a;
}

// A comparison record: { a, b, win } with a ≠ b, both non-empty strings, and
// win ∈ 'a' | 'b' | 'tie' ('a' = a preferred, 'b' = b preferred, 'tie' = about
// the same). `at` (ms epoch) is optional metadata. Garbage fails closed.
export function validComparison(c) {
  return !!c && typeof c === 'object'
    && typeof c.a === 'string' && c.a
    && typeof c.b === 'string' && c.b && c.a !== c.b
    && (c.win === 'a' || c.win === 'b' || c.win === 'tie');
}

// Apply one pub's w/l/t change to state.pubPrefs (dw/dl/dt are ADDED — undo
// passes negatives). '@' pseudo-stops are skipped: they can never be future
// candidates, their comparisons count for THIS crawl's order only. A pub whose
// counts all reach zero is removed (records never leave zeros behind; an undo
// that empties a pub cleans up after itself). SHARED by recordComparison (+)
// and undoComparison (−) so the fold and its exact inverse can never diverge.
function applyPrefs(state, id, dw, dl, dt) {
  if (typeof id !== 'string' || !id || id.startsWith('@')) return;
  if (!state.pubPrefs || typeof state.pubPrefs !== 'object') state.pubPrefs = {};
  const p = state.pubPrefs[id];
  const r = p && typeof p === 'object'
    ? { w: Math.max(0, Number(p.w) || 0), l: Math.max(0, Number(p.l) || 0), t: Math.max(0, Number(p.t) || 0) }
    : { w: 0, l: 0, t: 0 };
  const w = r.w + dw;
  const l = r.l + dl;
  const t = r.t + dt;
  if (w <= 0 && l <= 0 && t <= 0) delete state.pubPrefs[id];
  else state.pubPrefs[id] = { w: Math.max(0, w), l: Math.max(0, l), t: Math.max(0, t) };
}

// Record one comparison into state.comparisons (persisted — a reload mid-
// prompt loses nothing) AND fold it into the cross-crawl preference memory
// state.pubPrefs (v0.6 item 4: pub id → {w,l,t} win/loss/tie counts that
// survive across crawls and feed the OP planner's drop choice). The pseudo-
// stops (@dinner / @start) can never be future candidates, so they are
// excluded from pubPrefs — their comparisons still count for THIS crawl's
// order. Returns the record, or null when the call was invalid (nothing
// recorded). Pure state mutation, oncrawl.js pattern.
export function recordComparison(state, aId, bId, win, now) {
  if (typeof aId !== 'string' || !aId || typeof bId !== 'string' || !bId || aId === bId) return null;
  if (win !== 'a' && win !== 'b' && win !== 'tie') return null;
  if (!Array.isArray(state.comparisons)) state.comparisons = [];
  const rec = { a: aId, b: bId, win, at: Number.isFinite(now) ? now : Date.now() };
  state.comparisons.push(rec);
  if (!state.pubPrefs || typeof state.pubPrefs !== 'object') state.pubPrefs = {};
  if (win === 'a') { applyPrefs(state, aId, 1, 0, 0); applyPrefs(state, bId, 0, 1, 0); }
  else if (win === 'b') { applyPrefs(state, aId, 0, 1, 0); applyPrefs(state, bId, 1, 0, 0); }
  else { applyPrefs(state, aId, 0, 0, 1); applyPrefs(state, bId, 0, 0, 1); }
  return rec;
}

// Undo the comparison at `index` (default -1 = the LAST one; a negative index
// counts from the end). Splices the record out, then UNDOES its pubPrefs fold —
// the exact net effect of recordComparison for that one record. The fold is
// SUBTRACTIVE on purpose: pubPrefs is CROSS-CRAWL memory (earlier crawls'
// comparisons keep their counts), so undo subtracts only this record's
// contribution rather than rebuilding from the (per-crawl) comparisons list.
// Returns true when a record was removed, false when the index was out of range
// or there was nothing to undo. Pure state mutation, recordComparison's twin.
export function undoComparison(state, index = -1) {
  if (!state || !Array.isArray(state.comparisons)) return false;
  const n = state.comparisons.length;
  if (!n) return false;
  const i = index < 0 ? n + index : index;
  if (i < 0 || i >= n) return false;
  const [rec] = state.comparisons.splice(i, 1);
  if (rec.win === 'a') { applyPrefs(state, rec.a, -1, 0, 0); applyPrefs(state, rec.b, 0, -1, 0); }
  else if (rec.win === 'b') { applyPrefs(state, rec.a, 0, -1, 0); applyPrefs(state, rec.b, -1, 0, 0); }
  else { applyPrefs(state, rec.a, 0, 0, -1); applyPrefs(state, rec.b, 0, 0, -1); }
  return true;
}

// The TOTAL ORDER over `ids` from the recorded comparisons — best first.
//
//   1. ids are de-duplicated (visit order preserved); garbage ids dropped.
//   2. comparisons are filtered to well-formed ones whose BOTH ids are in the
//      set; a pair answered twice counts once — the LAST answer wins (a change
//      of mind is the last word).
//   3. strict "beat" edges (winner → loser) feed a Kahn topological sort;
//      ties place no edge. Priority among simultaneously-available nodes:
//      higher net wins (w − l) first, then earlier visit order — total and
//      deterministic. Cycle leftovers (contradictory answers) are appended by
//      the same priority: no crash, no nondeterminism.
//
// A pub with no comparisons is neutral: above known losers, below known
// winners, visit-ordered among equals. Returns a fresh array of ids.
export function deriveOrder(ids, comparisons) {
  const list = [];
  const seen = new Set();
  for (const id of ids || []) {
    if (typeof id === 'string' && id && !seen.has(id)) { seen.add(id); list.push(id); }
  }
  if (!list.length) return [];
  const idx = new Map(list.map((id, i) => [id, i]));
  // pair results: unordered key → winner id, or null for a tie. Last wins.
  const result = new Map();
  for (const c of comparisons || []) {
    if (!validComparison(c)) continue;
    if (!idx.has(c.a) || !idx.has(c.b)) continue;
    result.set(pairKey(c.a, c.b), c.win === 'tie' ? null : (c.win === 'a' ? c.a : c.b));
  }
  const w = new Map(list.map((id) => [id, 0]));
  const l = new Map(list.map((id) => [id, 0]));
  const beats = new Map(list.map((id) => [id, []]));
  const indeg = new Map(list.map((id) => [id, 0]));
  for (const [key, winner] of result) {
    if (!winner) continue;
    const sep = key.indexOf('\u0000');
    const first = key.slice(0, sep);
    const second = key.slice(sep + 1);
    const loser = winner === first ? second : first;
    beats.get(winner).push(loser);
    indeg.set(loser, indeg.get(loser) + 1);
    w.set(winner, w.get(winner) + 1);
    l.set(loser, l.get(loser) + 1);
  }
  const better = (x, y) => {
    const nx = w.get(x) - l.get(x);
    const ny = w.get(y) - l.get(y);
    if (nx !== ny) return nx > ny; // more net wins first
    return idx.get(x) < idx.get(y); // then earlier visit order
  };
  const remaining = new Set(list);
  const order = [];
  while (remaining.size) {
    let best = null;
    for (const id of remaining) {
      if (indeg.get(id) !== 0) continue;
      if (best === null || better(id, best)) best = id;
    }
    if (best === null) {
      // contradictory answers (a cycle): append the rest by the same priority
      const rest = [...remaining].sort((x, y) => (better(x, y) ? -1 : better(y, x) ? 1 : 0));
      order.push(...rest);
      break;
    }
    order.push(best);
    remaining.delete(best);
    for (const b of beats.get(best)) indeg.set(b, indeg.get(b) - 1);
  }
  return order;
}

// The NEXT adaptive comparison for the current pub — or null when nothing is
// left worth asking (no others visited, current not among ids, or every other
// visited pub already compared).
//
// Binary-insertion window: `order` is the current total order of the OTHER
// visited pubs; currentId's candidate gaps run lo..hi (gap g = between
// order[g-1] and order[g]). Each recorded answer involving currentId narrows
// the window: a WIN against order[i] puts it at a gap ≤ i; a LOSS or a TIE
// (conservative — a tied pub keeps its place above you) at a gap ≥ i+1.
// Contradictory answers (lo > hi) reset the window to the full range — more
// evidence, and deriveOrder is the final arbiter. The question asked is the
// UNASKED pub nearest the window's middle slot (ties → lower index): the
// maximally informative one. Already-asked pairs (any recorded comparison
// involving currentId) are never re-asked — that also makes the choice
// reload-safe (comparisons persist).
//
// v0.10.4 item 2: `skipKeys` — an optional Set of pairKey() values for pairs
// the user has SKIPPED ("not this pair"). Skipped candidates are never chosen
// (a skip is not an answer: it narrows NO window); the next-nearest unasked,
// unskipped pub is asked instead. null/absent = no skipping (the v0.7.0
// behaviour, unchanged). The Rank tab's ⏭ fills this; the next answer clears it.
export function nextPair(ids, comparisons, currentId, skipKeys = null) {
  if (typeof currentId !== 'string' || !currentId) return null;
  const list = (ids || []).filter((x) => typeof x === 'string' && x);
  if (!list.includes(currentId)) return null;
  const order = deriveOrder(list, comparisons).filter((id) => id !== currentId);
  if (!order.length) return null;
  const asked = new Set();
  for (const c of comparisons || []) {
    if (!validComparison(c)) continue;
    if (c.a === currentId) asked.add(c.b);
    else if (c.b === currentId) asked.add(c.a);
  }
  let lo = 0;
  let hi = order.length;
  for (const c of comparisons || []) {
    if (!validComparison(c)) continue;
    const other = c.a === currentId ? c.b : (c.b === currentId ? c.a : null);
    if (other == null) continue;
    const i = order.indexOf(other);
    if (i < 0) continue;
    const curWins = (c.win === 'a' && c.a === currentId) || (c.win === 'b' && c.b === currentId);
    if (curWins) hi = Math.min(hi, i);
    else lo = Math.max(lo, i + 1);
  }
  if (lo > hi) { lo = 0; hi = order.length; } // contradiction: reset, keep asking
  if (lo >= hi) return null; // gap pinned by direct comparisons — the rest is implied
  // target slot: the window's middle, clamped into the list
  let target = Math.floor((lo + hi) / 2);
  if (target > order.length - 1) target = order.length - 1;
  if (target < 0) target = 0;
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < order.length; i++) {
    if (asked.has(order[i])) continue;
    if (skipKeys && skipKeys.has(pairKey(currentId, order[i]))) continue; // v0.10.4: skipped — "not this pair"
    const d = Math.abs(i - target);
    if (d < bestDist) { bestDist = d; best = i; }
  }
  if (best < 0) return null;
  return { a: currentId, b: order[best] };
}

// v0.10.4 item 2: the Rank tab's A/B AUTO-FILL decision (pure). The user's
// workflow: answer a RUN of comparisons by pressing the answer buttons alone —
// the engine's suggested pair (nextPair — the SAME call and inputs the matrix's
// dashed outline marks, current-stop context included) is pre-loaded into A/B.
// Given the rank universe, the recorded comparisons, the current stop's id, the
// current A/B selection and the skipped-pair keys, decide the pair to show:
//   - a VALID existing selection (both sides set, both still in the universe)
//     is KEPT — returns null and the caller leaves A/B alone (a manual
//     matrix-tap / tap-to-load pick survives the re-render);
//   - otherwise (empty, half-set, or STALE — a pub no longer in the universe)
//     the suggested pair comes back as { a, b } for the caller to load;
//   - when the engine has nothing left to suggest (the order is fully
//     determined, or every remaining candidate was skipped) it returns null too
//     — the caller shows its "✓ order confirmed" empty state instead.
// Garbage-safe: a null/empty universe or currentId fails closed to null.
export function autoFillPair(universe, comparisons, currentId, rankA, rankB, skipKeys = null) {
  const ids = Array.isArray(universe) ? universe : [];
  if (rankA && rankB && ids.includes(rankA) && ids.includes(rankB)) return null;
  const sug = nextPair(ids, comparisons, currentId, skipKeys);
  return sug ? { a: sug.a, b: sug.b } : null;
}

// The cross-crawl preference score of a pubPrefs record {w,l,t}: net wins over
// comparisons, in [-1, 1]; 0 (neutral) with no comparisons or all ties.
// Ties pull toward neutral — "no strong signal" — which is exactly how they
// should feed the planner's drop choice. Pure.
export function prefScore(rec) {
  if (!rec || typeof rec !== 'object') return 0;
  const w = Math.max(0, Number(rec.w) || 0);
  const l = Math.max(0, Number(rec.l) || 0);
  const t = Math.max(0, Number(rec.t) || 0);
  const n = w + l + t;
  if (!n) return 0;
  return (w - l) / n;
}