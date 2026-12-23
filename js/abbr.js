// abbr.js — deterministic pub abbreviation codes (v0.9.0 item 1).
//
// The Rank tab's matrix axes and graph nodes show these short codes instead of
// the stop numbers, so wide matrices stay readable. A code is DERIVED from the
// pub's name: recomputed on every render, never persisted. It depends only on
// the SET of (id, name) pairs — route order and array order do not matter —
// so codes stay stable while the tour is stable.
//
// The standard:
//   · clean the name — lowercase, punctuation becomes separators, leading
//     The/A/An words are dropped;
//   · ≥2 words → the first two letters of each of the first two words,
//     title-cased ("The Dun Cow" → DuCo, "Kings Arms" → KiAr);
//   · 1 word → its first two letters ("Anchor" → An);
//   · 0 words → the first two letters of the RAW name ("The" → Th); a name
//     with no letters/digits at all gets the deterministic 'P'+hash(id).
//
// The collision ladder — when two pubs would share a code, the later one
// (alphabetical by full name, id breaking exact-name ties) walks down:
//   v1 the standard code;
//   v2 w1[0:2] + w2[1:3], needs w2 ≥ 3 letters   ("Dun Cow" → DuOw);
//   v3 w1[1:3] + w2[0:2], needs w1 ≥ 3 letters   ("Dun Cow" → UnCo);
//   v4 v1 + an ordinal digit — the pub's alphabetical rank among the pubs
//      sharing that v1 base (2nd → v1+2, 3rd → v1+3, …). The alphabetically
//      first pub keeps plain v1; it only lands on v4 when an outside pub took
//      v1/v2/v3, in which case it gets v1+1 (uniqueness wins over the digit
//      sequence).

const ARTICLES = new Set(['the', 'a', 'an']);

// Lowercase, punctuation → separators, split, drop leading article words.
function cleanWords(name) {
  if (typeof name !== 'string') return [];
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  while (words.length && ARTICLES.has(words[0])) words.shift();
  return words;
}

// Title-case one chunk: first letter up, the rest down ("ow" → "Ow").
function chunk(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
}

// FNV-1a over the id → base36 digits (the last-resort fallback; deterministic,
// stable while the id is stable).
function hash36(id) {
  let h = 2166136261;
  const s = String(id == null ? '' : id);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

// The standard (v1) code for one name. `id` only feeds the last-resort
// fallback for names with no letters or digits at all.
export function abbrCode(name, id) {
  const words = cleanWords(name);
  if (words.length) {
    return chunk(words[0].slice(0, 2))
      + (words.length > 1 ? chunk(words[1].slice(0, 2)) : '');
  }
  const raw = typeof name === 'string' ? name.toLowerCase() : '';
  const letters = raw.match(/[a-z0-9]/g);
  if (letters && letters.length) return chunk(letters.slice(0, 2).join(''));
  return 'P' + hash36(id);
}

// Codes for a whole set: entries [{id, name}] → Map(id → code), the collision
// ladder applied. Processing order is alphabetical by (name, id), so the
// result is unique and independent of the input order.
export function codesForPubs(entries) {
  const infos = (entries || []).map((e) => {
    const id = e && e.id != null ? e.id : '';
    const name = e && typeof e.name === 'string' ? e.name : '';
    const words = cleanWords(name);
    const w1 = words[0] || '';
    const w2 = words[1] || '';
    return {
      id,
      name,
      v1: abbrCode(name, id),
      v2: words.length > 1 && w2.length >= 3 ? chunk(w1.slice(0, 2)) + chunk(w2.slice(1, 3)) : null,
      v3: words.length > 1 && w1.length >= 3 ? chunk(w1.slice(1, 3)) + chunk(w2.slice(0, 2)) : null,
    };
  });
  // Alphabetical order of the full name; the id breaks exact-name ties.
  const byKey = (a, b) => {
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
  // Ordinal = alphabetical rank within the pubs sharing the same v1 base.
  const groups = new Map();
  for (const info of infos) {
    if (!groups.has(info.v1)) groups.set(info.v1, []);
    groups.get(info.v1).push(info);
  }
  const ordinal = new Map();
  for (const group of groups.values()) {
    group.sort(byKey);
    group.forEach((info, i) => ordinal.set(info.id, i + 1));
  }
  // Assign: alphabetical order, first unused candidate wins.
  const used = new Set();
  const out = new Map();
  for (const info of [...infos].sort(byKey)) {
    let code = null;
    for (const cand of [info.v1, info.v2, info.v3]) {
      if (cand && !used.has(cand)) { code = cand; break; }
    }
    if (code === null) {
      let ord = ordinal.get(info.id) || 1;
      do { code = info.v1 + ord; ord++; } while (used.has(code));
    }
    used.add(code);
    out.set(info.id, code);
  }
  return out;
}