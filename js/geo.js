// geo.js — distance, time, formatting and geolocation helpers (straight-line model).

export const R_EARTH_KM = 6371;

// Conversion factors for the km ⇄ mi display toggle (store.js `units`).
export const KM_PER_MI = 1.609344;
export const FT_PER_M = 3.28084;

// Assumed average speeds (km/h) for the straight-line time estimates.
// Driving is deliberately conservative: straight lines underestimate real road
// distance, so a lower effective speed keeps the estimate honest-ish.
export const SPEEDS = { walking: 5, driving: 30 };

export function toRad(deg) { return (deg * Math.PI) / 180; }
export function toDeg(rad) { return (rad * 180) / Math.PI; }

// Great-circle distance between two {lat,lng} points, in kilometres.
export function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const la1 = toRad(a.lat);
  const la2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Estimated travel time in minutes for a distance (km) under a travel mode.
export function travelMinutes(km, mode) {
  return (km / (SPEEDS[mode] || SPEEDS.walking)) * 60;
}

export function formatDistance(km, units = 'km') {
  if (km == null || isNaN(km)) return '—';
  if (units === 'mi') {
    const mi = km / KM_PER_MI;
    if (mi < 0.1) return `${Math.round(km * 1000 * FT_PER_M)} ft`;
    return `${mi.toFixed(mi < 10 ? 1 : 0)} mi`;
  }
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(km < 10 ? 1 : 0)} km`;
}

export function formatTime(minutes) {
  if (minutes == null || isNaN(minutes)) return '—';
  if (minutes < 1) return '<1 min';
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Minutes-from-midnight (any range — wraps past midnight, e.g. a crawl that
// runs into the next day) -> 'HH:MM' 24h clock string.
export function formatClock(minutes) {
  if (minutes == null || !Number.isFinite(minutes)) return '—';
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// 'HH:MM' -> minutes from midnight, or null when not a valid time string.
export function parseClock(s) {
  if (typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

// Resolve a clock bound that may fall behind its anchor across midnight — the
// v0.4.1 crawl rule (a latest bound behind the start is read as the NEXT day),
// extended in v0.4.2 to the whole-tour "finish by" budget. A bound strictly
// behind the anchor wraps to the next day; an EQUAL bound stays equal (the
// caller treats end ≤ start as no time at all).
export function wrapPastMidnight(anchorMinutes, boundMinutes) {
  return boundMinutes < anchorMinutes ? boundMinutes + 1440 : boundMinutes;
}

// v0.4.2: a geo: URI that hands the device's maps app a destination — the
// "Navigate" link on the on-crawl NEXT STOP box. geo:lat,lng is the widely
// supported base (iOS Apple Maps + Android); the ?q=lat,lng(label) part gives
// Android Google Maps a NAMED destination. Coordinates are decimal degrees,
// latitude FIRST (geo: is lat,lng — the opposite of the OSRM matrix's lon,lat).
// Returns null when the coordinates aren't finite, so the caller can omit the
// link rather than render a broken href. The label is URL-encoded; ( and ) are
// escaped too (encodeURIComponent leaves them alone) so a name containing
// parentheses can't break the q=lat,lng(label) wrapper.
export function geoHref(lat, lng, name) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const coords = `${lat},${lng}`;
  const label = encodeURIComponent(name == null ? '' : String(name))
    .replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `geo:${coords}?q=${coords}(${label})`;
}

// Watch the device position. Returns the watchId (or null if unsupported).
export function watchPosition(onUpdate, onError) {
  if (!('geolocation' in navigator)) {
    if (onError) onError('Geolocation is not supported by this browser.');
    return null;
  }
  return navigator.geolocation.watchPosition(
    (pos) =>
      onUpdate({
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        at: pos.timestamp,
      }),
    (err) => { if (onError) onError(err.message); },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
  );
}

export function stopPosition(watchId) {
  if (watchId != null && 'geolocation' in navigator) {
    navigator.geolocation.clearWatch(watchId);
  }
}

// Approximate a circle (centre {lat,lng}, radius metres) as a closed polygon
// of [lat,lng] vertices — used because Overpass queries areas, not radii.
export function circleToPolygon(center, radiusM, vertices = 40) {
  const pts = [];
  const latRad = toRad(center.lat);
  const mPerDegLat = 111320;
  const mPerDegLng = 111320 * Math.cos(latRad);
  for (let i = 0; i < vertices; i++) {
    const brg = (i / vertices) * 2 * Math.PI;
    const dLat = (radiusM * Math.cos(brg)) / mPerDegLat;
    const dLng = mPerDegLng ? (radiusM * Math.sin(brg)) / mPerDegLng : 0;
    pts.push([center.lat + dLat, center.lng + dLng]);
  }
  pts.push(pts[0].slice()); // close the ring
  return pts;
}

// Ray-casting point-in-polygon test. `ring` is a closed ring of [lat,lng]
// points (first == last); the point is {lat,lng}.
export function pointInPolygon(lat, lng, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [latI, lngI] = ring[i];
    const [latJ, lngJ] = ring[j];
    const crosses = (latI > lat) !== (latJ > lat) &&
      lng < ((lngJ - lngI) * (lat - latI)) / (latJ - latI) + lngI;
    if (crosses) inside = !inside;
  }
  return inside;
}

// Bounding box of a set of [lat,lng] points -> {south,west,north,east}.
export function boundsOf(points) {
  let south = 90, west = 180, north = -90, east = -180;
  for (const [lat, lng] of points) {
    if (lat < south) south = lat;
    if (lat > north) north = lat;
    if (lng < west) west = lng;
    if (lng > east) east = lng;
  }
  return { south, west, north, east };
}