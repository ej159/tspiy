// overpass.js — find pubs/bars inside a polygon via the Overpass API.
// Tries each instance in order; a 200 response carrying an "error"
// field (e.g. an IP ban) or a non-JSON body counts as a failure and moves on.
// Region-limited mirrors answer 0 elements outside their coverage, so we
// keep trying until one returns pubs; only if every instance fails do we
// report an error (an all-empty result means the area genuinely has none).

const ENDPOINTS = [
  // Global-coverage community mirrors, no API key needed.
  'https://ovp.dresel.systems/api/interpreter', // Europe (Geofabrik extracts, daily)
  'https://overpass.atownsend.org.uk/api/interpreter', // Britain & Ireland (minutely)
  'https://ovp.dresel.systems/api-na/interpreter', // North America
  'https://ovp.dresel.systems/api-ca/interpreter', // Central America
  'https://ovp.dresel.systems/api-sa/interpreter', // South America
  'https://ovp.dresel.systems/api-as/interpreter', // Asia
  'https://ovp.dresel.systems/api-af/interpreter', // Africa
  'https://ovp.dresel.systems/api-oc/interpreter', // Oceania
  // Global canonical + other mirrors (may be overloaded, banned or down).
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter', // formerly kumi.systems
  'https://maps.vk.com/osm/tools/overpass/api/interpreter',
];

const REQUEST_TIMEOUT_MS = 30000;
const AMENITIES = ['pub', 'bar'];

// polygon: array of [lat,lng] vertices (closed ring). Returns Promise<Poi[]>
// sorted by name. Rejects with a message summarising every instance's failure.
export async function findPubs(polygon) {
  const poly = polygon.map((p) => `${p[0]} ${p[1]}`).join(' ');
  const clauses = AMENITIES.flatMap((a) => [
    `node["amenity"="${a}"](poly:"${poly}");`,
    `way["amenity"="${a}"](poly:"${poly}");`,
  ]).join('\n  ');
  const query = `[out:json][timeout:25];(\n  ${clauses}\n);\nout center;`;

  const failures = [];
  let firstSuccess = null; // a region-limited mirror answering 0 is not proof of "no pubs"
  for (const ep of ENDPOINTS) {
    try {
      const pois = await queryInstance(ep, query);
      if (pois.length > 0) return pois;
      if (firstSuccess === null) firstSuccess = pois;
    } catch (e) {
      failures.push(`${new URL(ep).hostname}: ${e.message}`);
    }
  }
  if (firstSuccess !== null) return firstSuccess; // every mirror agrees: nothing here
  throw new Error(`All Overpass instances failed (${failures.join('; ')})`);
}

async function queryInstance(endpoint, query) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new Error(ctrl.signal.aborted ? 'timed out' : (e.message || 'network error'));
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // Instances under load or suspension answer with an HTML/XML error page.
    throw new Error('instance returned a non-JSON response (likely down or overloaded)');
  }
  if (data.error) throw new Error(String(data.error).slice(0, 120));
  return parseElements(data.elements || []);
}

function parseElements(elements) {
  const seen = new Set();
  const pois = [];
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat;
    const lng = el.lon ?? el.center?.lon;
    if (lat == null || lng == null) continue;
    const id = `${el.type}/${el.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    pois.push({
      id,
      name: el.tags?.name || null,
      lat,
      lng,
      amenity: el.tags?.amenity || null,
      cuisine: el.tags?.cuisine || null,
      openingHours: el.tags?.opening_hours || null,
    });
  }
  pois.sort((a, b) => (a.name || '\uffff').localeCompare(b.name || '\uffff'));
  return pois;
}