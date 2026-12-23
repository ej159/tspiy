// Self-check for worker.js — runs the Worker's fetch() handler with a stubbed
// global fetch (Google) and an in-memory KV. No network, no real key.
// Run: node proxy/selftest.mjs (from the repo root)
import { readFile } from "node:fs/promises";

const src = await readFile(new URL("./worker.js", import.meta.url), "utf8");
const { default: worker } = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));

const DAY = new Date().toISOString().slice(0, 10);
let googleCalls = [];
let googleReply = { places: [] };
let kvStore = new Map();

const fakeKv = {
  get: async (k) => (kvStore.has(k) ? kvStore.get(k) : null),
  put: async (k, v) => { kvStore.set(k, v); },
};
const env = { GOOGLE_PLACES_API_KEY: "test-key-not-real", RATE_KV: fakeKv };

globalThis.fetch = async (url, opts) => {
  googleCalls.push({ url, opts });
  return new Response(JSON.stringify(googleReply), { status: 200 });
};

const req = (body, { origin, ip = "1.2.3.4", method = "POST" } = {}) =>
  new Request("https://tspiy-places.example.workers.dev/", {
    method,
    headers: { ...(origin ? { Origin: origin } : {}), "CF-Connecting-IP": ip },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });

let pass = 0, fail = 0;
const check = (label, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ok  ${label}`); }
  else { fail++; console.log(`  FAIL ${label} ${extra}`); }
};

console.log("1. preflight from allowed origin");
{
  const res = await worker.fetch(req(undefined, { method: "OPTIONS", origin: "https://ej159.github.io" }), env);
  check("204", res.status === 204, `got ${res.status}`);
  check("ACAO header", res.headers.get("Access-Control-Allow-Origin") === "https://ej159.github.io");
}

console.log("2. disallowed origin rejected");
{
  const res = await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }, { origin: "https://evil.example" }), env);
  check("403", res.status === 403, `got ${res.status}`);
  check("google not called", googleCalls.length === 0);
}

console.log("3. localhost dev origin allowed through to validation");
{
  const res = await worker.fetch(req({ name: "X", lat: 999, lon: 0 }, { origin: "http://localhost:8080" }), env);
  check("400 on bad lat (not 403)", res.status === 400, `got ${res.status}`);
}

console.log("4. garbage input rejected before Google (no charge)");
{
  const before = googleCalls.length;
  for (const bad of [
    { name: "X", lat: 51.5, lon: -0.08 },              // name too short
    { name: "The Falcon", lat: 999, lon: -0.08 },      // lat out of range
    { name: "The Falcon", lat: 51.5, lon: -999 },      // lon out of range
    { name: "The Falcon", lat: "abc", lon: -0.08 },    // non-numeric
    { name: "The Falcon", lat: 51.5, lon: -0.08, address: "a".repeat(201) }, // address too long
  ]) {
    const res = await worker.fetch(req(bad), env);
    if (res.status !== 400) check(`reject ${JSON.stringify(bad)}`, false, `got ${res.status}`);
  }
  check("all 5 rejected with 400", true);
  check("google never called", googleCalls.length === before);
  const res = await worker.fetch(req("not json{"), env);
  check("bad JSON body → 400", res.status === 400);
}

console.log("5. happy path: normalised output + found=true + correct Google request");
{
  googleReply = { places: [{
    id: "ChIJ123", displayName: { text: "The Falcon" },
    formattedAddress: "324 xxx, London", businessStatus: "OPERATIONAL",
    rating: 4.3, userRatingCount: 1234,
    googleMapsUri: "https://maps.google.com/?cid=1",
    location: { latitude: 51.5228, longitude: -0.0795 }, // ~70 m away
  }]};
  const res = await worker.fetch(req({ name: "The Falcon", lat: 51.5225, lon: -0.0789 }), env);
  check("200", res.status === 200, `got ${res.status}`);
  const body = await res.json();
  check("found=true", body.found === true);
  check("candidate normalised", JSON.stringify(body.candidates[0]) === JSON.stringify({
    placeId: "ChIJ123", name: "The Falcon", address: "324 xxx, London",
    rating: 4.3, userRatingsTotal: 1234, businessStatus: "OPERATIONAL",
    mapsUrl: "https://maps.google.com/?cid=1",
  }), JSON.stringify(body.candidates[0]));
  const call = googleCalls.at(-1);
  check("google URL", call.url === "https://places.googleapis.com/v1/places:searchText");
  const sent = JSON.parse(call.opts.body);
  check("textQuery = name", sent.textQuery === "The Falcon");
  check("locationBias circle r=500 at coords",
    sent.locationBias?.circle?.center?.latitude === 51.5225 &&
    sent.locationBias?.circle?.radius === 500);
  check("field mask has rating+userRatingCount+businessStatus+googleMapsUri",
    ["places.rating", "places.userRatingCount", "places.businessStatus", "places.googleMapsUri", "places.id", "places.location"]
      .every((f) => call.opts.headers["X-Goog-FieldMask"].includes(f)));
  check("key sent as header only", call.opts.headers["X-Goog-Api-Key"] === "test-key-not-real" && !call.opts.body.includes("test-key-not-real"));
}

console.log("6. address appended to query; far candidate → found=false");
{
  googleReply = { places: [{ id: "ChIJ9", displayName: { text: "Somewhere Else" },
    location: { latitude: 52.5, longitude: -0.1 } }] }; // ~110 km north
  const res = await worker.fetch(req({ name: "The Falcon", lat: 51.5225, lon: -0.0789, address: "Finsbury" }), env);
  const body = await res.json();
  check("found=false for far candidate", body.found === false);
  check("candidate still returned raw", body.candidates.length === 1);
  check("textQuery includes address", JSON.parse(googleCalls.at(-1).opts.body).textQuery === "The Falcon, Finsbury");
}

console.log("7. missing place fields → nulls, no crash");
{
  googleReply = { places: [{}] };
  const res = await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }), env);
  const body = await res.json();
  check("200 with nulls", res.status === 200 && body.candidates[0].placeId === null && body.found === false);
}

console.log("8. rate limit: cap hit → 429, google not called");
{
  const before = googleCalls.length;
  kvStore.set(`rl:9.9.9.9:${DAY}`, "60");
  const res = await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }, { ip: "9.9.9.9" }), env);
  check("429", res.status === 429, `got ${res.status}`);
  check("google not called", googleCalls.length === before);
  check("counter key uses CF-Connecting-IP + UTC day", kvStore.has(`rl:9.9.9.9:${DAY}`));
}

console.log("9. counter increments; KV write failure fails open");
{
  googleReply = { places: [] };
  const ip = "8.8.8.8";
  await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }, { ip }), env);
  check("counter = 1 after first call", kvStore.get(`rl:${ip}:${DAY}`) === "1");
  const flakyKv = { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); } };
  const res = await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }, { ip: "7.7.7.7" }),
    { ...env, RATE_KV: flakyKv });
  check("KV outage → request still served (fail open)", res.status === 200, `got ${res.status}`);
}

console.log("10. misconfiguration + method guards");
{
  let res = await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }), { RATE_KV: fakeKv });
  check("missing key secret → 500", res.status === 500);
  res = await worker.fetch(req({ name: "The Falcon", lat: 51.5, lon: -0.08 }), { GOOGLE_PLACES_API_KEY: "k" });
  check("missing KV binding → 500", res.status === 500);
  res = await worker.fetch(req(undefined, { method: "GET" }), env);
  check("GET → 405", res.status === 405);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);