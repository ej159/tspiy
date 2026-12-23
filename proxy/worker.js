/**
 * TSPIY pub-lookup proxy — thin wrapper over Google Places API (New) Text Search.
 * Cloudflare Worker, module syntax, vanilla JS. Deploy per setup-guide.md.
 *
 * Requires:
 *   - SECRET  GOOGLE_PLACES_API_KEY  (Settings → Variables and Secrets → type: Secret)
 *   - KV binding RATE_KV             (any KV namespace; powers the per-IP daily cap)
 *
 * POST { "name": "...", "lat": 51.5, "lon": -0.09, "address": "optional" }
 * → 200 { "found": bool, "candidates": [ { placeId, name, address, rating,
 *        userRatingsTotal, businessStatus, mapsUrl } ] }
 *
 * Raw candidate list only — fuzzy name matching is APP-SIDE (unit-tested in the app
 * repo). One Google call per request, billed at the Text Search Enterprise tier
 * (rating/userRatingCount are Enterprise fields; 1,000 free/month, then $35/1,000).
 *
 * Cost guard: per-IP daily counter in KV (fails OPEN on KV errors — availability
 * first). Residual risk: a >1,000-IP distributed attack exhausts the free KV write
 * budget; non-browser clients need no Origin header. Backstops live on the Google
 * side: API-restricted key + lowered daily quota + billing budget alerts.
 */

const FIELD_MASK =
  "places.id,places.displayName,places.formattedAddress,places.businessStatus," +
  "places.rating,places.userRatingCount,places.googleMapsUri,places.location";
const DAILY_CAP_PER_IP = 60; // hard per-IP cap; Google-side key quota is the backstop
const NEAR_M = 2000; // a candidate counts toward `found` if within this many metres
const BIAS_RADIUS_M = 500; // locationBias circle radius around the pub coords
const PAGE_SIZE = 10;

const cors = (origin) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin",
});

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

// PWA origin + localhost for dev. No Origin header = non-browser client (curl/tests),
// allowed through; browsers from any other origin are rejected.
const okOrigin = (o) =>
  o === "https://ej159.github.io" || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

const nearM = (aLat, aLon, p) => {
  // haversine distance in metres between (aLat,aLon) and a Place's location
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(p.latitude - aLat);
  const dLon = toRad(p.longitude - aLon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(p.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
};

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (origin && !okOrigin(origin)) return json({ error: "origin not allowed" }, 403, cors(origin));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "POST") return json({ error: "use POST" }, 405, cors(origin));
    if (!env.GOOGLE_PLACES_API_KEY) return json({ error: "worker not configured: missing GOOGLE_PLACES_API_KEY secret" }, 500, cors(origin));
    if (!env.RATE_KV) return json({ error: "worker not configured: missing RATE_KV binding" }, 500, cors(origin));

    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid JSON body" }, 400, cors(origin)); }
    const name = String(body.name ?? "").trim();
    const address = String(body.address ?? "").trim();
    const lat = Number(body.lat);
    const lon = Number(body.lon);
    if (name.length < 2 || name.length > 100) return json({ error: "name must be 2-100 chars" }, 400, cors(origin));
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) return json({ error: "lat out of range" }, 400, cors(origin));
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) return json({ error: "lon out of range" }, 400, cors(origin));
    if (address.length > 200) return json({ error: "address too long" }, 400, cors(origin));

    // Cost guard: per-IP daily counter, resets at UTC midnight (day is in the key).
    const day = new Date().toISOString().slice(0, 10);
    const rlKey = `rl:${request.headers.get("CF-Connecting-IP") || "unknown"}:${day}`;
    let used = 0;
    try { used = parseInt(await env.RATE_KV.get(rlKey)) || 0; } catch { /* fail open */ }
    if (used >= DAILY_CAP_PER_IP) return json({ error: "daily call limit reached, try again tomorrow" }, 429, cors(origin));
    try { await env.RATE_KV.put(rlKey, String(used + 1), { expirationTtl: 172800 }); } catch { /* fail open */ }

    const textQuery = address ? `${name}, ${address}` : name;
    const gres = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": env.GOOGLE_PLACES_API_KEY,
        "X-Goog-FieldMask": FIELD_MASK,
      },
      body: JSON.stringify({
        textQuery,
        pageSize: PAGE_SIZE,
        locationBias: { circle: { center: { latitude: lat, longitude: lon }, radius: BIAS_RADIUS_M } },
      }),
    });
    if (!gres.ok) return json({ error: `google error ${gres.status}` }, 502, cors(origin));
    const data = await gres.json();

    const places = data.places ?? [];
    const candidates = places.map((p) => ({
      placeId: p.id ?? null,
      name: p.displayName?.text ?? null,
      address: p.formattedAddress ?? null,
      rating: p.rating ?? null,
      userRatingsTotal: p.userRatingCount ?? null,
      businessStatus: p.businessStatus ?? null,
      mapsUrl: p.googleMapsUri ?? null,
    }));
    const found = places.some((p) => p.location && nearM(lat, lon, p.location) <= NEAR_M);
    return json({ found, candidates }, 200, cors(origin));
  },
};