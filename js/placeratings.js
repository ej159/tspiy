// placeratings.js — Google ratings: session cache + fetch orchestration
// (v0.8.0 item 3). No DOM — Node-importable; fetch is injectable (fetchImpl)
// and sessionStorage is feature-detected with an in-memory fallback.
//
// GOOGLE TOS (NOTES.md §5 — binding): ratings/names/addresses are fetched
// live and NOT persisted beyond the session — the cache is sessionStorage
// (dies with the tab). Only the matched PLACE ID may be persisted long-term
// (exempt); app.js carries it onto the pub (state.pois → localStorage) — this
// module NEVER writes localStorage. The cached match keeps display fields +
// placeId only: Google's name/address are dropped (not shown, not stored —
// minimal TOS surface).
//
// Fetch FAILURE (network / 429 / 500 / garbage body) is cached for the session
// like any other result — ONE request per pub, no retry storm. The UI shows an
// infra failure as a muted dash, NOT "not found" (failure ≠ no match).

import { matchCandidate } from './placematch.js';

const SESSION_KEY = 'tspiy.ratings.v1';
const REQUEST_TIMEOUT_MS = 10000;
const STATUSES = new Set(['match', 'notFound', 'error']);

const inflight = new Map(); // pubId → Promise<entry> — ONE request per pub (dedupe)
let cache = null;           // Map pubId → entry (lazily loaded from sessionStorage)

function getCache() {
  if (cache) return cache;
  cache = new Map();
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (raw) {
        const data = JSON.parse(raw);
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          for (const [id, e] of Object.entries(data)) {
            // Trust-boundary hygiene: an old/tampered shape never reaches the UI.
            if (e && typeof e === 'object' && STATUSES.has(e.status) && Number.isFinite(e.at)) {
              cache.set(id, e);
            }
          }
        }
      }
    }
  } catch { /* garbage → start empty */ }
  return cache;
}

function persist() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(Object.fromEntries(cache)));
    }
  } catch { /* private mode / quota — memory only for this tab */ }
}

/** The settled entry for a pub, or null (nothing known yet). Sync — for renders. */
export function ratingsEntry(pubId) {
  return getCache().get(pubId) || null;
}

/**
 * Drop the in-memory cache — a simulated "page reload": sessionStorage
 * survives, so the session's results come back. Inflight requests are
 * forgotten too (they keep running; their .then re-caches nothing).
 */
export function dropRatingsCache() {
  cache = null;
  inflight.clear();
}

/** Full wipe: cache + inflight + the session key (test isolation / explicit reset). */
export function resetRatingsStore() {
  dropRatingsCache();
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(SESSION_KEY);
  } catch { /* ignore */ }
}

/**
 * The pub's ratings entry — cached, in flight, or fetched now. NEVER rejects:
 * every outcome is an entry {status:'match'|'notFound'|'error', match|null, at}.
 * Dedupe: concurrent/repeated calls for one pub share ONE request. Failures
 * are cached for the session (no retry storm). `workerUrl` empty → null
 * (feature off — no fetch, ever).
 */
export function ensureRatings(pub, workerUrl, { fetchImpl } = {}) {
  if (!workerUrl) return Promise.resolve(null);
  const c = getCache();
  const hit = c.get(pub.id);
  if (hit) return Promise.resolve(hit);
  const running = inflight.get(pub.id);
  if (running) return running;
  const p = fetchRatings(pub, workerUrl, fetchImpl).then((entry) => {
    c.set(pub.id, entry);
    persist();
    inflight.delete(pub.id);
    return entry;
  });
  inflight.set(pub.id, p);
  return p;
}

async function fetchRatings(pub, workerUrl, fetchImpl) {
  const at = Date.now();
  const doFetch = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  // A pub with no usable name can never match — say so without spending a call.
  if (!pub || !String(pub.name ?? '').trim()) return { status: 'notFound', match: null, at };
  if (!doFetch) return { status: 'error', match: null, at };
  const body = { name: String(pub.name).trim(), lat: pub.lat, lon: pub.lon ?? pub.lng };
  if (pub.address) body.address = pub.address;
  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS) : null;
    let res;
    try {
      res = await doFetch(workerUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    // 429 / 5xx / any non-200 — infra failure, cached, shown as a dash.
    if (!res || !res.ok) return { status: 'error', match: null, at };
    const data = await res.json();
    if (!data || typeof data !== 'object' || !Array.isArray(data.candidates)) {
      return { status: 'error', match: null, at }; // garbage ≠ "no match"
    }
    const match = matchCandidate(pub, data.found, data.candidates);
    if (!match) return { status: 'notFound', match: null, at };
    // Narrow to display fields + placeId — Google's name/address are neither
    // shown nor stored (TOS: minimal surface; placeId is the exempt keeper).
    return {
      status: 'match',
      match: {
        placeId: typeof match.placeId === 'string' ? match.placeId : null,
        rating: Number.isFinite(match.rating) ? match.rating : null,
        userRatingsTotal: Number.isFinite(match.userRatingsTotal) ? match.userRatingsTotal : null,
        businessStatus: typeof match.businessStatus === 'string' ? match.businessStatus : null,
        mapsUrl: typeof match.mapsUrl === 'string' ? match.mapsUrl : null,
      },
      at,
    };
  } catch {
    return { status: 'error', match: null, at }; // network/timeout/parse — cached, no retry
  }
}