// matrix.js — road-time matrix via the OSRM Table API, for the Drive basis.
// ONE call per pub-set; results cached in localStorage keyed by a hash of the
// pub set (ids + coords), so re-solves and reloads cost zero calls.
// Everything here is best-effort: callers fall back to the crow basis on any
// failure, and planning never blocks on the network.

const OSRM_BASE = 'https://router.project-osrm.org'; // self-host escape hatch: point this elsewhere
const FETCH_TIMEOUT_MS = 15000;

// OSRM demo hard cap: 100 coordinates OK, 101 -> 400 TooBig.
export const MAX_STOPS = 100;

const CACHE_PREFIX = 'tspiy.matrix.';
const CACHE_INDEX_KEY = 'tspiy.matrix.index';
const MAX_CACHED = 8; // pub-sets kept; older ones are evicted

// Stable key for a pub SET (order-independent): ids + coords, sorted, hashed.
export function pubSetKey(pubs) {
  const parts = pubs
    .map((p) => `${p.id}@${p.lat.toFixed(5)},${p.lng.toFixed(5)}`)
    .sort();
  let h = 5381;
  const s = parts.join('|');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * Pure validation of an OSRM Table response. Returns null when the matrix can
 * be trusted, or a short reason string when it cannot. Rejects: non-Ok code,
 * wrong shape, non-finite values, null-heavy matrices (the server DOES answer
 * Ok with all-zero durations for coords it can't snap — that's rejected too).
 */
export function validateRoadResponse(data, n) {
  if (!data || data.code !== 'Ok') return `OSRM: ${(data && data.code) || 'no response'}`;
  const d = data.durations;
  if (!Array.isArray(d) || d.length !== n || d.some((r) => !Array.isArray(r) || r.length !== n)) {
    return 'OSRM: bad matrix shape';
  }
  let nulls = 0;
  let zeros = 0;
  let finite = 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const v = d[i][j];
      total++;
      if (v == null) { nulls++; continue; }
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'OSRM: non-finite duration';
      if (v === 0) zeros++;
      else finite++;
    }
  }
  if (total === 0) return 'OSRM: empty matrix';
  if (finite === 0) return 'OSRM: all-zero durations (coordinates not snapped)';
  if (nulls / total > 0.5) return 'OSRM: too many unroutable pairs';
  if (zeros > 0 && zeros / total > 0.5) return 'OSRM: implausible zero durations';
  return null;
}

/**
 * Get the road-time matrix for `pubs` (array of {id,lat,lng}).
 * Resolves to { ok:true, durations, distances, source:'cache'|'network' }
 * or { ok:false, reason } — never throws. Cached matrices are re-permuted to
 * the requested order, so a reorder costs zero calls.
 */
export async function getRoadMatrix(pubs) {
  if (pubs.length === 0) return { ok: false, reason: 'no pubs' };
  if (pubs.length > MAX_STOPS) {
    return { ok: false, reason: `more than ${MAX_STOPS} stops — road times unavailable` };
  }
  const key = pubSetKey(pubs);
  const cached = readCache(key);
  const permuted = permuteToOrder(cached, pubs);
  if (permuted) return { ok: true, ...permuted, source: 'cache' };

  try {
    // Coordinates are LONGITUDE,LATITUDE — lat-first silently snaps wrong.
    const coords = pubs.map((p) => `${p.lng},${p.lat}`).join(';');
    const url = `${OSRM_BASE}/table/v1/driving/${coords}?annotations=duration,distance`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      // No User-Agent header can be set from a browser fetch (forbidden);
      // the browser's own UA satisfies OSRM's policy automatically.
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return { ok: false, reason: `OSRM: HTTP ${res.status}` };
      // v0.10.0: the timer now covers the BODY read too (it used to be
      // cleared once headers landed) — a stalled response can never hang
      // planning past FETCH_TIMEOUT_MS. No silent waits anywhere.
      const data = await res.json();
      const err = validateRoadResponse(data, pubs.length);
      if (err) return { ok: false, reason: err };
      const matrix = {
        ids: pubs.map((p) => p.id),
        durations: data.durations,
        distances: data.distances || null,
      };
      writeCache(key, matrix);
      return { ok: true, ids: matrix.ids, durations: matrix.durations, distances: matrix.distances, source: 'network' };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return { ok: false, reason: `road times unavailable (${e.message || 'network error'})` };
  }
}

/**
 * Synchronous cache-only read for stats display: the road-time matrix for
 * `pubs` IF this exact pub-set was solved with Drive and cached. Returns
 * { durations, distances } permuted to `pubs` order, or null. Never fetches.
 */
export function cachedMatrixFor(pubs) {
  if (!pubs.length) return null;
  const hit = permuteToOrder(readCache(pubSetKey(pubs)), pubs);
  if (!hit) return null;
  return { durations: hit.durations, distances: hit.distances };
}

/**
 * Like cachedMatrixFor, but for a SUBSET: project the cached matrix of
 * `fullPubs` (the solved route) down to `subPubs`. This is what keeps
 * on-crawl stats on road times after a visit/skip shrinks the remaining
 * route — the cache still holds the full solved set.
 */
export function projectedMatrixFor(fullPubs, subPubs) {
  if (!fullPubs.length || !subPubs.length) return null;
  const cached = readCache(pubSetKey(fullPubs));
  if (!cached || !Array.isArray(cached.ids)) return null;
  const at = new Map(cached.ids.map((id, i) => [id, i]));
  for (const p of subPubs) if (!at.has(p.id)) return null;
  const idx = subPubs.map((p) => at.get(p.id));
  const take = (m) => (Array.isArray(m)
    ? idx.map((i) => idx.map((j) => (Array.isArray(m[i]) ? m[i][j] : null)))
    : null);
  return { durations: take(cached.durations), distances: take(cached.distances) };
}

// Re-index a cached matrix (stored in fetch order) into `pubs` order.
function permuteToOrder(cached, pubs) {
  if (!cached || !Array.isArray(cached.ids) || cached.ids.length !== pubs.length) return null;
  const at = new Map(cached.ids.map((id, i) => [id, i]));
  for (const p of pubs) if (!at.has(p.id)) return null;
  const perm = pubs.map((p) => at.get(p.id));
  const take = (m) => (Array.isArray(m)
    ? perm.map((i) => perm.map((j) => (Array.isArray(m[i]) ? m[i][j] : null)))
    : null);
  return { ids: pubs.map((p) => p.id), durations: take(cached.durations), distances: take(cached.distances) };
}

// ---- localStorage cache (separate key from the main state; survives reloads) --

function storage() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; }
}

function readCache(key) {
  const ls = storage();
  if (!ls) return null;
  try {
    const raw = ls.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.ids) || !Array.isArray(data.durations)) return null;
    return data;
  } catch (e) {
    return null; // corrupt cache entry — treat as a miss
  }
}

function writeCache(key, matrix) {
  const ls = storage();
  if (!ls) return;
  try {
    ls.setItem(CACHE_PREFIX + key, JSON.stringify(matrix));
    // Small index of cached keys, newest first; evict the oldest beyond MAX_CACHED.
    let keys = [];
    try { keys = JSON.parse(ls.getItem(CACHE_INDEX_KEY) || '[]'); } catch (e) { keys = []; }
    keys = [key, ...keys.filter((k) => k !== key)].slice(0, MAX_CACHED);
    ls.setItem(CACHE_INDEX_KEY, JSON.stringify(keys));
    // Drop matrices no longer in the index.
    const live = new Set(keys);
    for (let i = ls.length - 1; i >= 0; i--) {
      const k = ls.key(i);
      if (k && k.startsWith(CACHE_PREFIX) && k !== CACHE_INDEX_KEY && !live.has(k.slice(CACHE_PREFIX.length))) {
        ls.removeItem(k);
      }
    }
  } catch (e) { /* storage full/unavailable — cache is best-effort */ }
}