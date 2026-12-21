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
// current pub at the stay alarm is placed into the order of the already-visited
// pubs by comparing it against the MIDPOINT of its candidate window — each
// answer halves the window, so placing n pubs costs O(n log n) questions and
// every question is maximally informative for the total order. Within the
// per-alarm budget the caller stops when nextPair returns null (nothing left
// worth asking) or the budget is spent.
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
  const fold = (id, dw, dl, dt) => {
    if (id.startsWith('@')) return; // pseudo-stop: this crawl only
    const p = state.pubPrefs[id];
    const r = p && typeof p === 'object'
      ? { w: Math.max(0, Number(p.w) || 0), l: Math.max(0, Number(p.l) || 0), t: Math.max(0, Number(p.t) || 0) }
      : { w: 0, l: 0, t: 0 };
    state.pubPrefs[id] = { w: r.w + dw, l: r.l + dl, t: r.t + dt };
  };
  if (win === 'a') { fold(aId, 1, 0, 0); fold(bId, 0, 1, 0); }
  else if (win === 'b') { fold(aId, 0, 1, 0); fold(bId, 1, 0, 0); }
  else { fold(aId, 0, 0, 1); fold(bId, 0, 0, 1); }
  return rec;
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
export function nextPair(ids, comparisons, currentId) {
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
    const d = Math.abs(i - target);
    if (d < bestDist) { bestDist = d; best = i; }
  }
  if (best < 0) return null;
  return { a: currentId, b: order[best] };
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

// ---- the alarm session (v0.6 item 2) ----------------------------------------
//
// A session hangs off the stay alarm: when the alarm ONSET fires at a stop,
// openRankSession hands back { stopId, budget, pairs } (or null when a prompt
// must NOT open — not drinking, no open stay, no OTHER visited pub yet (the
// first stop — skip gracefully), or a session already open). `budget` is the
// configurable N (crawlSettings.rankQuestions, clamped 1..20); `pairs` lists
// the pairs asked THIS session (progress; persisted — a reload mid-prompt
// loses nothing). The prompt renders while the session is live; it closes
// itself (closeStaleRankSession) when the stop changes or the crawl leaves
// Drinking — the user can always just leave.

export function openRankSession(state) {
  if (state.crawlPhase !== 'drinking' || !state.checkIn) return null;
  if (state.rankSession) return null;
  const id = state.checkIn.id;
  if (typeof id !== 'string' || !id) return null;
  if (!(state.visitedIds || []).some((x) => x !== id)) return null; // first stop: nothing to compare
  const n = Number(state.crawlSettings && state.crawlSettings.rankQuestions);
  const budget = Number.isFinite(n) ? Math.min(20, Math.max(1, Math.round(n))) : 5;
  return { stopId: id, budget, pairs: [] };
}

// Drop a session that no longer belongs to the crawl: the stop changed (the
// user left — Hit the Road / Arrived elsewhere), the crawl ended (Finish!),
// or the open stay was un-visiting away. Returns true when it closed. Pure
// state mutation; called on every on-crawl render.
export function closeStaleRankSession(state) {
  const s = state.rankSession;
  if (!s) return false;
  if (state.crawlPhase === 'drinking' && state.checkIn && state.checkIn.id === s.stopId) return false;
  state.rankSession = null;
  return true;
}