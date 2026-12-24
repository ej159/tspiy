// geometry.js — road-accurate route geometry via the OSRM /route API (v0.5 item a).
// ONE call per route change: the FULL circuit (depot → stops → depot — the SAME
// node sequence renderRoute draws) with geometries=geojson, so every leg is the
// road path between consecutive coordinates. The yellow tour line, the dark
// travelled overlay and the green active leg all ride THESE paths: js/map.js
// takes a `path` per leg and app.js aligns overlays with matchRoadLeg.
//
// CACHE: in-memory per session, keyed by the ORDERED node sequence (coords to 6
// decimals ≈ 0.1 m — immune to float noise). Successes AND failures are cached:
// a failed fetch is never retried within the session, so a down OSRM cannot
// spam the API — the route simply stays straight-line until the route changes.
// In-memory (not localStorage, unlike matrix.js): geometry is bulky, a reload
// costs exactly one fetch per route, and there is no stale-road risk across
// OSRM graph updates. REPORTED DECISION: in-memory per session.
//
// FALLBACK: straight-line crow (the pre-v0.5 behaviour) when (i) the coordinate
// count exceeds OSRM's 100-coordinate hard cap — a SAFETY NET: MAX_PLAN_PUBS=50
// keeps a planned circuit at ≤52 coords, so it is effectively unreachable for
// planned tours — or (ii) the call fails / the response is garbage (non-Ok
// code, missing/short legs, non-finite or out-of-range coords, the all-zero
// geometry the demo server can answer with code Ok). (ii) is the one that
// matters. VALIDATION per AGENTS.md: coordinates are LONGITUDE,LATITUDE on the
// wire (never lat-first); the DRIVING profile is used (the OSRM foot profile is
// fake — byte-identical to driving).
//
// Pure parts (key, cap, validation, extraction, endpoint matching) are Node-
// testable; the fetch + AbortController are UI-side (verified by code review).

import { haversine } from './geo.js';

const OSRM_BASE = 'https://router.project-osrm.org'; // self-host escape hatch: point this elsewhere
const FETCH_TIMEOUT_MS = 15000;

// OSRM demo hard cap: 100 coordinates OK, 101 → 400.
export const MAX_ROUTE_COORDS = 100;

const cache = new Map(); // key → { legs } | { reason } — successes AND failures

// Stable key for an ORDERED node sequence: coordinates to 6 decimals (~0.1 m).
// '' for an invalid/empty sequence (the caller falls back to crow). Order-
// sensitive on purpose: the drawn route is ordered. Pure — testable.
export function routeGeomKey(nodes) {
  if (!Array.isArray(nodes) || nodes.length < 2) return '';
  const parts = [];
  for (const n of nodes) {
    if (!n || !Number.isFinite(n.lat) || !Number.isFinite(n.lng)) return '';
    parts.push(`${n.lat.toFixed(6)},${n.lng.toFixed(6)}`);
  }
  return parts.join(';');
}

// Can this node sequence get road geometry at all? (≥2 points, within the OSRM
// cap.) Pure — testable. The >100 branch is a safety net (see header).
export function roadGeometryPossible(nodes) {
  return Array.isArray(nodes) && nodes.length >= 2 && nodes.length <= MAX_ROUTE_COORDS;
}

/**
 * Pure validation of an OSRM /route (geometries=geojson) response. Returns null
 * when the geometry can be trusted, or a short reason string when it cannot.
 * Rejects: non-Ok code, missing route/legs, a legs count != coords−1, legs with
 * fewer than 2 points, non-finite or out-of-range coordinates (|lat|>90,
 * |lng|>180), and the all-[0,0] garbage the demo server can answer with code
 * Ok (the geometry twin of matrix.js's all-zero-durations rule).
 */
export function validateRouteGeometry(data, nCoords) {
  if (!data || data.code !== 'Ok') return `OSRM: ${(data && data.code) || 'no response'}`;
  const r = data.routes && data.routes[0];
  if (!r) return 'OSRM: no route';
  if (!Array.isArray(r.legs)) return 'OSRM: no legs';
  if (r.legs.length !== nCoords - 1) return 'OSRM: bad legs count';
  let total = 0;
  let zeros = 0;
  for (const leg of r.legs) {
    const g = leg && leg.geometry;
    if (!g || g.type !== 'LineString' || !Array.isArray(g.coordinates) || g.coordinates.length < 2) {
      return 'OSRM: bad leg geometry';
    }
    for (const c of g.coordinates) {
      if (!Array.isArray(c) || c.length < 2) return 'OSRM: bad coordinate';
      const [lng, lat] = c;
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) return 'OSRM: non-finite coordinate';
      if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return 'OSRM: coordinate out of range';
      total++;
      if (lng === 0 && lat === 0) zeros++;
    }
  }
  if (total === 0) return 'OSRM: empty geometry';
  if (zeros === total) return 'OSRM: all-zero geometry (coordinates not snapped)';
  return null;
}

// Extract the per-leg road paths: legs[i] = the [[lat,lng],...] path from node
// i to node i+1. OSRM geojson is [lng,lat] — SWAP to [lat,lng] (Leaflet + the
// app's point shape; a lat-first mix-up silently draws the wrong world). Legs
// with no/short geometry come back null — app.js draws those straight.
// Pure — testable.
export function extractRouteLegs(data) {
  const r = data && data.routes && data.routes[0];
  if (!r || !Array.isArray(r.legs)) return null;
  return r.legs.map((leg) => {
    const g = leg && leg.geometry;
    if (!g || g.type !== 'LineString' || !Array.isArray(g.coordinates) || g.coordinates.length < 2) return null;
    return g.coordinates.map(([lng, lat]) => [lat, lng]);
  });
}

/**
 * Endpoint matching for overlay alignment: find the road leg whose endpoints
 * best match (from,to). OSRM SNAPS waypoints — a leg geometry's endpoints sit
 * metres from the input coordinates, so exact matching would fail; match within
 * `toleranceKm` (default 100 m) and take the NEAREST such leg (a unique best
 * match — no ambiguity in a crawl). Returns the leg's [[lat,lng],...] path, or
 * null when nothing is close enough (the caller draws that leg straight —
 * never guessed). Pure — testable.
 */
export function matchRoadLeg(legs, from, to, toleranceKm = 0.1) {
  if (!Array.isArray(legs) || !legs.length) return null;
  if (!from || !to
    || !Number.isFinite(from.lat) || !Number.isFinite(from.lng)
    || !Number.isFinite(to.lat) || !Number.isFinite(to.lng)) return null;
  let best = null;
  let bestCost = Infinity;
  for (const leg of legs) {
    if (!Array.isArray(leg) || leg.length < 2) continue;
    const a = leg[0];
    const b = leg[leg.length - 1];
    if (!Array.isArray(a) || !Array.isArray(b)) continue;
    const cost = haversine(from, { lat: a[0], lng: a[1] })
      + haversine(to, { lat: b[0], lng: b[1] });
    if (cost < bestCost) { bestCost = cost; best = leg; }
  }
  return bestCost <= toleranceKm * 2 ? best : null;
}

/**
 * Sync cache read for the render pass: the geometry for `nodes` IF this exact
 * ordered sequence was fetched (successfully — {legs} — or failed — {reason}).
 * Null when nothing is cached for the key. Never fetches.
 */
export function cachedRouteGeometry(nodes) {
  const key = routeGeomKey(nodes);
  if (!key) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  return hit.legs ? { legs: hit.legs, source: 'cache' } : { reason: hit.reason };
}

/**
 * Get the road geometry for the ORDERED node sequence `nodes` ([{lat,lng},...]
 * — depot, stops…, depot for a circuit). Resolves to
 * { ok:true, legs, source:'cache'|'network' } or { ok:false, reason } — never
 * throws. `fetchFn` is injectable for tests (defaults to global fetch).
 */
export async function fetchRouteGeometry(nodes, fetchFn = fetch) {
  const key = routeGeomKey(nodes);
  if (!key) return { ok: false, reason: 'invalid node sequence' };
  const hit = cache.get(key);
  if (hit) {
    if (hit.legs) return { ok: true, legs: hit.legs, source: 'cache' };
    return { ok: false, reason: hit.reason, source: 'cache' };
  }
  if (!roadGeometryPossible(nodes)) {
    const reason = nodes.length < 2
      ? 'not enough points'
      : `more than ${MAX_ROUTE_COORDS} coordinates — road geometry unavailable`;
    cache.set(key, { reason });
    return { ok: false, reason };
  }
  try {
    // Coordinates are LONGITUDE,LATITUDE — lat-first silently snaps wrong.
    const coords = nodes.map((n) => `${n.lng},${n.lat}`).join(';');
    const url = `${OSRM_BASE}/route/v1/driving/${coords}?geometries=geojson`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      // No User-Agent header can be set from a browser fetch (forbidden);
      // the browser's own UA satisfies OSRM's policy automatically.
      const res = await fetchFn(url, { signal: ctrl.signal });
      if (!res.ok) {
        const reason = `OSRM: HTTP ${res.status}`;
        cache.set(key, { reason });
        return { ok: false, reason };
      }
      // v0.10.0: the timer covers the BODY read too (it used to be cleared
      // once headers landed) — a stalled response can never hang the road-line
      // swap forever; the crow line simply stays.
      const data = await res.json();
      const err = validateRouteGeometry(data, nodes.length);
      if (err) {
        cache.set(key, { reason: err });
        return { ok: false, reason: err };
      }
      const legs = extractRouteLegs(data);
      cache.set(key, { legs });
      return { ok: true, legs, source: 'network' };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    const reason = `road geometry unavailable (${(e && e.message) || 'network error'})`;
    cache.set(key, { reason });
    return { ok: false, reason };
  }
}