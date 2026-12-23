// placematch.js — pure pub↔candidate matching for the Google-ratings lookup
// (v0.8.0 item 2). No DOM, no fetch — Node-importable and unit-tested.
//
// The Worker returns RAW candidates (name/address/rating/…); matching is
// app-side. Heuristic (justified):
//
//   1. Normalise both names: lowercase, "&"→"and", drop punctuation, drop the
//      standalone token "the" ("The Rose" ≡ "Rose").
//   2. Exact canonical match → 1.0.
//   3. CONTAINMENT (either direction — the shorter name's tokens all appear in
//      the longer): 0.9 − 0.05 per extra token. This is the classic pub case:
//      "The Rose" ⊆ "Rose & Crown", "The Old Bell" ⊆ "Old Bell Inn".
//   4. Otherwise a BLEND: 0.5·Jaccard(token sets) + 0.5·Levenshtein similarity.
//      Jaccard alone misses typos; Levenshtein alone is dragged down by extra
//      tokens ("… Pub"/"… Hotel"); the blend covers both ("Red Lion" vs
//      "Red Line" stays BELOW threshold: 0.5·⅓ + 0.5·0.75 ≈ 0.54 < 0.55).
//   5. DISTANCE GATE: candidates carry NO coordinates (the Worker's field mask
//      keeps location to itself), so proximity is the Worker's `found` flag —
//      true means ≥1 candidate within 2 km. found === false → reject ALL
//      candidates (wrong-town rejection), whatever the names say. A missing
//      `found` (older contract) is treated as "no gate" — name matching only.
//   6. CONFIDENCE THRESHOLD: best score < MIN_SCORE → null ("not found").
//      Containment variants score ≥ 0.8, exact 1.0, unrelated names < 0.3 —
//      0.55 sits in the gap.
//
// Determinism: no randomness, no clocks; equal scores keep the FIRST candidate
// in the Worker's order (its relevance ranking) — stable across runs.

export const MIN_SCORE = 0.55;

// Normalised token list: lowercase, "&"→"and", apostrophes stripped ("Kelly's"
// ≡ "Kellys", as Google usually renders it), other punctuation → space, the
// standalone token "the" dropped. "" / null / non-strings → [].
export function tokenizeName(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && t !== 'the');
}

// Levenshtein distance (classic DP; names are short — ≤100 chars by the
// Worker's own validation).
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

// Name-pair score in [0,1], or null when either side has no usable tokens
// (garbage / empty name — no signal, never a guess). Pure — testable.
export function nameScore(nameA, nameB) {
  const a = tokenizeName(nameA);
  const b = tokenizeName(nameB);
  if (!a.length || !b.length) return null;
  const sa = a.join(' ');
  const sb = b.join(' ');
  if (sa === sb) return 1;
  // Containment, either direction (dedup via sets; length gap penalised).
  const setA = new Set(a);
  const setB = new Set(b);
  const [shorter, longer, sSet, lSet] = a.length <= b.length
    ? [a, b, setA, setB]
    : [b, a, setB, setA];
  let contained = true;
  for (const t of shorter) {
    if (!lSet.has(t)) { contained = false; break; }
  }
  if (contained) return 0.9 - 0.05 * (longer.length - shorter.length);
  // Blend: Jaccard over token sets + normalised edit similarity.
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const jaccard = inter / (setA.size + setB.size - inter);
  const maxLen = Math.max(sa.length, sb.length);
  const editSim = 1 - levenshtein(sa, sb) / maxLen;
  return 0.5 * jaccard + 0.5 * editSim;
}

/**
 * Best match for `pub` among the Worker's raw `candidates`, or null.
 *
 *   pub        { name, … } — only `name` is used here (coords/address gate
 *              Worker-side: the `found` flag and the locationBias query).
 *   found      the Worker's proximity verdict (≥1 candidate within 2 km).
 *              `false` rejects everything; `undefined` skips the gate.
 *   candidates the raw candidate list (may contain null/garbage entries).
 *
 * Returns the candidate OBJECT (the Worker's shape: placeId, name, rating, …)
 * or null — no confident match. Equal scores keep the first candidate.
 */
export function matchCandidate(pub, found, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (found === false) return null; // nothing within 2 km — wrong town, stop
  const pubName = pub && pub.name;
  let best = null;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (!cand || typeof cand !== 'object') continue; // garbage — skip
    const score = nameScore(pubName, cand.name);
    if (score == null) continue; // no usable name on either side
    if (!best || score > best.score) best = { cand, score }; // ties → first wins
  }
  if (!best || best.score < MIN_SCORE) return null;
  return best.cand;
}