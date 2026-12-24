// Solver/geo/simulation/migration sanity checks. Run: node test/solver.test.mjs
import assert from 'node:assert';
import {
  haversine, formatDistance, formatTime, formatClock, parseClock, wrapPastMidnight,
  circleToPolygon, KM_PER_MI, geoHref,
} from '../js/geo.js';
import {
  distanceMatrix, planRoute, planFromPosition, suggestDrop, tourLength,
  prepMatrix, UNROUTABLE, solveCircuit, cycleLength, simulateRoute, planTour,
  planFullTour, solveWithFallback, MAX_PLAN_PUBS,
} from '../js/route.js';
import {
  validateRoadResponse, pubSetKey, getRoadMatrix, MAX_STOPS,
} from '../js/matrix.js';
import {
  routeGeomKey, roadGeometryPossible, cachedRouteGeometry, fetchRouteGeometry,
  validateRouteGeometry, extractRouteLegs, matchRoadLeg, MAX_ROUTE_COORDS,
} from '../js/geometry.js';
import {
  state, migratePersisted, clearAll, toggleStar, isPinned, togglePin, includePub, excludePub, moveToFront,
  setDinner, removeDinner, isDinnerStopId, setEndTime,
  setStartPoint, clearStartPoint, setStartPlan, startPoiId, isRoleLocked,
  planFindMessage, DEFAULT_DWELL_PER_STOP, refindPool,
} from '../js/store.js';
import {
  computeOncrawl, routeOrderFrom, dinnerSlack,
  checkInStop, checkOutStop, unvisit, crawlStartStopId, travelAlarm,
  stayTimerText, travelTimerText, travelBetweenLog, crawlElapsedText,
  extensionWarning,
  crawlButton, crawlStart, crawlArrive, crawlHitRoad, crawlFinish,
  skipPub,
} from '../js/oncrawl.js';
import { pubPopupHtml } from '../js/map.js'; // pure popup builder — node-safe (no top-level Leaflet use)
import { resolveStop, journeyLog, crawlStats, travelledLegs, buildJourneyJson, buildJourneyGpx, rankedStops } from '../js/journey.js';
import {
  pairKey, validComparison, recordComparison, undoComparison, deriveOrder, nextPair, prefScore,
  autoFillPair, // v0.10.4 item 2: the Rank tab's A/B auto-fill decision
} from '../js/ranking.js';
import {
  LOCK_MARGIN, pubStats, pairLocks, bands, winArrows, bandSlots,
} from '../js/rankinggraph.js';
import { buildTourExport, parseTourImport, applyTourImport, TOUR_SCHEMA } from '../js/tourfile.js';
import { matchCandidate, nameScore, tokenizeName, MIN_SCORE } from '../js/placematch.js';
import { abbrCode, codesForPubs } from '../js/abbr.js';
import { ensureRatings, ratingsEntry, dropRatingsCache, resetRatingsStore } from '../js/placeratings.js';
import { readFileSync } from 'node:fs';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  PASS', name); }
  catch (e) { console.error('  FAIL', name, '\n    ', e.message); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('  PASS', name); }
  catch (e) { console.error('  FAIL', name, '\n    ', e.message); process.exitCode = 1; }
}

// Brute-force optimal open-path length (free start/end) over nodes.
function bruteForceOpen(nodes) {
  const n = nodes.length;
  if (n <= 1) return 0;
  const m = distanceMatrix(nodes);
  let best = Infinity;
  const arr = [...Array(n).keys()];
  const rec = (l) => {
    if (l === n) {
      let len = 0;
      for (let i = 0; i < n - 1; i++) len += m[arr[i]][arr[i + 1]];
      if (len < best) best = len;
      return;
    }
    for (let i = l; i < n; i++) {
      [arr[l], arr[i]] = [arr[i], arr[l]];
      rec(l + 1);
      [arr[l], arr[i]] = [arr[i], arr[l]];
    }
  };
  rec(0);
  return best;
}

console.log('geo:');
ok('haversine zero distance', () => {
  assert.strictEqual(haversine({ lat: 51.5, lng: -0.1 }, { lat: 51.5, lng: -0.1 }), 0);
});
ok('haversine 1 deg along equator ~ 111.2 km', () => {
  assert.ok(Math.abs(haversine({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }) - 111.195) < 0.5);
});
ok('haversine symmetric', () => {
  const a = { lat: 51.5, lng: -0.1 }, b = { lat: 48.85, lng: 2.35 };
  assert.ok(Math.abs(haversine(a, b) - haversine(b, a)) < 1e-9);
});
ok('London-Paris in plausible range', () => {
  const d = haversine({ lat: 51.5074, lng: -0.1278 }, { lat: 48.8566, lng: 2.3522 });
  assert.ok(d > 320 && d < 360, 'got ' + d);
});
ok('formatDistance / formatTime', () => {
  assert.strictEqual(formatDistance(0.5), '500 m');
  assert.strictEqual(formatDistance(2.34), '2.3 km');
  assert.strictEqual(formatTime(0.4), '<1 min');
  assert.strictEqual(formatTime(75), '1h 15m');
});
ok('formatDistance: mi conversion, ft for short hops, km default unchanged', () => {
  assert.strictEqual(formatDistance(KM_PER_MI, 'mi'), '1.0 mi');
  assert.strictEqual(formatDistance(KM_PER_MI * 5, 'mi'), '5.0 mi');
  assert.strictEqual(formatDistance(KM_PER_MI * 12, 'mi'), '12 mi');
  assert.strictEqual(formatDistance(0.05, 'mi'), '164 ft'); // 50 m in feet
  assert.strictEqual(formatDistance(0.5), '500 m'); // default stays metric
});
ok('circleToPolygon: vertices ~radius away, ring closed', () => {
  const c = { lat: 51.5, lng: -0.1 };
  const poly = circleToPolygon(c, 800);
  assert.deepStrictEqual(poly[0], poly[poly.length - 1]);
  for (const [lat, lng] of poly) {
    const d = haversine(c, { lat, lng });
    assert.ok(d > 0.72 && d < 0.88, 'vertex dist ' + d + ' km');
  }
});

console.log('distanceMatrix:');
ok('symmetric, zero diagonal, triangle inequality', () => {
  const pts = [{ lat: 0, lng: 0 }, { lat: 1, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }];
  const m = distanceMatrix(pts);
  for (let i = 0; i < 4; i++) {
    assert.strictEqual(m[i][i], 0);
    for (let j = 0; j < 4; j++) {
      assert.ok(Math.abs(m[i][j] - m[j][i]) < 1e-12);
      for (let k = 0; k < 4; k++) {
        assert.ok(m[i][j] <= m[i][k] + m[k][j] + 1e-9, 'triangle violated');
      }
    }
  }
});

console.log('planRoute (open path):');
ok('empty and single', () => {
  assert.deepStrictEqual(planRoute([]), []);
  assert.deepStrictEqual(planRoute([{ lat: 0, lng: 0 }]), [0]);
});
ok('collinear points -> optimal (= brute force), monotonic', () => {
  const pubs = [0, 1, 2, 3, 4, 5].map((i) => ({ lat: 0, lng: i }));
  const order = planRoute(pubs);
  const m = distanceMatrix(pubs);
  assert.ok(Math.abs(tourLength(order, m) - bruteForceOpen(pubs)) < 1e-6);
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(Math.abs(order[i + 1] - order[i]) === 1, 'not monotonic');
  }
});
ok('unit square -> matches brute-force optimum', () => {
  const pubs = [
    { lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }, { lat: 1, lng: 0 },
  ];
  const order = planRoute(pubs);
  const m = distanceMatrix(pubs);
  assert.ok(Math.abs(tourLength(order, m) - bruteForceOpen(pubs)) < 1e-6);
});
ok('7 points: within 10% of brute-force optimum, valid permutation', () => {
  const pubs = [
    { lat: 51.50, lng: -0.10 }, { lat: 51.51, lng: -0.12 }, { lat: 51.49, lng: -0.08 },
    { lat: 51.52, lng: -0.09 }, { lat: 51.48, lng: -0.11 }, { lat: 51.505, lng: -0.15 },
    { lat: 51.515, lng: -0.06 },
  ];
  const order = planRoute(pubs);
  const m = distanceMatrix(pubs);
  const len = tourLength(order, m);
  const optimal = bruteForceOpen(pubs);
  assert.ok(len >= optimal - 1e-9, 'solver beat optimum?!');
  assert.ok(len <= optimal * 1.10 + 1e-9, 'too far from optimum: ' + len + ' vs ' + optimal);
  assert.deepStrictEqual([...order].sort((a, b) => a - b), [...Array(pubs.length).keys()]);
});

console.log('planFromPosition (fixed origin):');
ok('orders pubs nearest-first from origin, length matches brute force', () => {
  const pos = { lat: 0, lng: 0 };
  const pubs = [{ lat: 0, lng: 3 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }];
  const { order, length } = planFromPosition(pos, pubs);
  assert.deepStrictEqual(order, [1, 2, 0], 'first stop should be pubs[1] (lng 1)');
  // expected length = d(pos,p1)+d(p1,p2)+d(p2,p0)
  const expected =
    haversine(pos, pubs[1]) + haversine(pubs[1], pubs[2]) + haversine(pubs[2], pubs[0]);
  assert.ok(Math.abs(length - expected) < 1e-6, 'got ' + length + ' expected ' + expected);
});
ok('single pub from position -> distance to it', () => {
  const pos = { lat: 0, lng: 0 };
  const pub = { lat: 0, lng: 2 };
  const { order, length } = planFromPosition(pos, [pub]);
  assert.deepStrictEqual(order, [0]);
  assert.ok(Math.abs(length - haversine(pos, pub)) < 1e-9);
});

console.log('suggestDrop:');
ok('flags the far/detour pub', () => {
  const pos = { lat: 0, lng: 0 };
  const A = { lat: 0, lng: 1 };
  const B = { lat: 0, lng: 2 };
  const D = { lat: 2, lng: 1 }; // far north -> the expensive stop
  const res = suggestDrop(pos, [A, B, D]);
  assert.ok(res, 'expected a suggestion');
  assert.strictEqual(res.pub, D, 'should flag D');
  assert.strictEqual(res.unit, 'km', 'no durations → crow km');
  assert.ok(res.cost > 1, 'D should cost a lot to reach, got ' + res.cost);
});
ok('closely-packed pubs -> no meaningful detour', () => {
  const pos = { lat: 0, lng: 0 };
  const pubs = [
    { lat: 0, lng: 0.0004 }, { lat: 0, lng: 0.0008 }, { lat: 0, lng: 0.0012 },
  ];
  const res = suggestDrop(pos, pubs);
  assert.ok(res.cost < 0.1, 'expected tiny detour, got ' + res.cost);
});

// Brute-force optimal open-path length under a GIVEN matrix (seconds or km —
// the solver only ever sums the matrix it was handed).
function bruteForceOpenMatrix(n, m) {
  if (n <= 1) return 0;
  let best = Infinity;
  const arr = [...Array(n).keys()];
  const rec = (l) => {
    if (l === n) {
      let len = 0;
      for (let i = 0; i < n - 1; i++) len += m[arr[i]][arr[i + 1]];
      if (len < best) best = len;
      return;
    }
    for (let i = l; i < n; i++) {
      [arr[l], arr[i]] = [arr[i], arr[l]];
      rec(l + 1);
      [arr[l], arr[i]] = [arr[i], arr[l]];
    }
  };
  rec(0);
  return best;
}

console.log('solveTSP with a duration matrix (Drive basis):');
ok('given a matrix, the order follows it — not the crow order', () => {
  // Four collinear points: the crow order would be monotonic 0,1,2,3.
  const nodes = [0, 1, 2, 3].map((i) => ({ lat: 0, lng: i }));
  assert.deepStrictEqual(planRoute(nodes), [0, 1, 2, 3], 'sanity: crow order');
  // Road times where the cheap path zig-zags: optimum 2-0-1-3 (or reverse) = 8.
  const m = [
    [0, 5, 1, 8],
    [5, 0, 9, 2],
    [1, 9, 0, 7],
    [8, 2, 7, 0],
  ];
  const order = planRoute(nodes, { durationMatrix: m });
  assert.deepStrictEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3], 'valid permutation');
  assert.notDeepStrictEqual(order, [0, 1, 2, 3], 'should NOT follow the crow order');
  const len = tourLength(order, m);
  assert.ok(Math.abs(len - bruteForceOpenMatrix(4, m)) < 1e-9,
    `solver length ${len} != brute-force optimum under the matrix`);
});
ok('prepMatrix: diagonal forced to 0, null/invalid cells become a finite penalty', () => {
  const p = prepMatrix([[7, null], [undefined, 3]]);
  assert.strictEqual(p[0][0], 0);
  assert.strictEqual(p[1][1], 0);
  assert.strictEqual(p[0][1], UNROUTABLE);
  assert.strictEqual(p[1][0], UNROUTABLE);
  assert.strictEqual(p[1][1], 0);
});
ok('null cells: deterministic, valid order, avoids nulls when a way exists', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 0 }];
  const m = [
    [0, null, 4],
    [null, 0, 3],
    [4, 3, 0],
  ];
  const o1 = planRoute(nodes, { durationMatrix: m });
  const o2 = planRoute(nodes, { durationMatrix: m });
  assert.deepStrictEqual(o1, o2, 'must be deterministic');
  assert.deepStrictEqual([...o1].sort((a, b) => a - b), [0, 1, 2]);
  for (let i = 0; i < o1.length - 1; i++) {
    assert.ok(m[o1[i]][o1[i + 1]] != null, `used a null cell: ${o1[i]}->${o1[i + 1]}`);
  }
  assert.ok(tourLength(o1, prepMatrix(m)) < UNROUTABLE, 'penalty path should not be chosen');
});
ok('asymmetric (one-way) matrix: 2-opt terminates — true reversal gain, not boundary delta', () => {
  // Regression: the old boundary-only 2-opt delta assumes a SYMMETRIC matrix.
  // On this asymmetric (one-way-street) matrix it labelled lengthening moves
  // "improving" and oscillated forever, hanging the Drive solve (and leaving
  // `solving` stuck). The true reversal gain — boundary edges PLUS the flipped
  // internal edges — makes every accepted move strictly shorten the path, so
  // this terminates and optimises. (For symmetric matrices the internal terms
  // cancel, so the crow basis is unchanged.)
  const m = [
    [0, 93, 34, 23, 9, 24],
    [51, 0, 8, 98, 63, 70],
    [77, 37, 0, 74, 88, 53],
    [75, 43, 50, 0, 74, 94],
    [98, 48, 35, 79, 0, 27],
    [76, 53, 35, 46, 2, 0],
  ];
  const nodes = m.map((_, i) => ({ lat: 0, lng: i })); // coords irrelevant; the matrix drives it
  const order = planRoute(nodes, { durationMatrix: m });
  assert.deepStrictEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'valid permutation');
  const pm = prepMatrix(m);
  assert.ok(tourLength(order, pm) <= tourLength([0, 1, 2, 3, 4, 5], pm) + 1e-9,
    'solved order must be no worse than the identity under the same matrix');
});

console.log('matrix.js:');
ok('validateRoadResponse: rejects non-Ok code', () => {
  assert.ok(validateRoadResponse({ code: 'NoRoute' }, 2));
  assert.ok(validateRoadResponse(null, 2));
});
ok('validateRoadResponse: rejects all-zero off-diagonal durations', () => {
  // The server DOES answer Ok+zeros for coords it can't snap.
  assert.ok(validateRoadResponse({ code: 'Ok', durations: [[0, 0], [0, 0]] }, 2));
});
ok('validateRoadResponse: rejects null-heavy matrices', () => {
  assert.ok(validateRoadResponse({
    code: 'Ok',
    durations: [[0, null, null], [null, 0, null], [null, null, 0]],
  }, 3));
});
ok('validateRoadResponse: rejects non-finite / non-number values', () => {
  assert.ok(validateRoadResponse({ code: 'Ok', durations: [[0, 'x'], [1, 0]] }, 2));
  assert.ok(validateRoadResponse({ code: 'Ok', durations: [[0, NaN], [1, 0]] }, 2));
  assert.ok(validateRoadResponse({ code: 'Ok', durations: [[0, 1]] }, 2), 'shape check');
});
ok('validateRoadResponse: accepts a sane matrix', () => {
  assert.strictEqual(validateRoadResponse({ code: 'Ok', durations: [[0, 5], [5, 0]] }, 2), null);
  // a couple of nulls (unroutable pairs) are allowed — the solver penalises them
  assert.strictEqual(validateRoadResponse({ code: 'Ok', durations: [[0, null], [4, 0]] }, 2), null);
});
ok('pubSetKey: stable, order-independent, coord-sensitive', () => {
  const a = [{ id: 'x', lat: 51.5, lng: -0.1 }, { id: 'y', lat: 51.51, lng: -0.11 }];
  const b = [{ id: 'y', lat: 51.51, lng: -0.11 }, { id: 'x', lat: 51.5, lng: -0.1 }];
  assert.strictEqual(pubSetKey(a), pubSetKey(b), 'reorder must not change the key');
  const c = [{ id: 'x', lat: 51.5, lng: -0.1 }, { id: 'y', lat: 51.52, lng: -0.11 }];
  assert.notStrictEqual(pubSetKey(a), pubSetKey(c), 'moved pub must change the key');
});
await okAsync(`over ${MAX_STOPS} stops -> crow fallback reason, no network`, async () => {
  const over = Array.from({ length: MAX_STOPS + 1 }, (_, i) => ({
    id: `p${i}`, lat: 51.5 + i * 1e-4, lng: -0.1,
  }));
  const r = await getRoadMatrix(over);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /100/);
});

// ---- geometry.js (v0.5 item a) — road-accurate route geometry ---------------

const geomNodes = [
  { lat: 51.5, lng: -0.1 },
  { lat: 51.51, lng: -0.11 },
  { lat: 51.52, lng: -0.12 },
];
// A valid OSRM /route response: 2 legs, each a LineString of [lng,lat] pairs.
const okRouteData = (legs) => ({
  code: 'Ok',
  routes: [{
    legs: legs.map((coords) => ({ geometry: { type: 'LineString', coordinates: coords } })),
  }],
});

ok('routeGeomKey: order-sensitive, precision-stable, empty when invalid', () => {
  const k1 = routeGeomKey(geomNodes);
  assert.ok(k1, 'valid sequence gets a key');
  assert.strictEqual(k1, routeGeomKey(geomNodes), 'same sequence -> same key');
  // 6-decimal rounding absorbs float noise below ~0.1 m
  const jitter = geomNodes.map((n) => ({ lat: n.lat + 1e-8, lng: n.lng - 1e-8 }));
  assert.strictEqual(routeGeomKey(jitter), k1, 'sub-decimetre jitter keeps the key');
  const swapped = [...geomNodes].reverse();
  assert.notStrictEqual(routeGeomKey(swapped), k1, 'ORDER matters — reversed sequence differs');
  const moved = [{ lat: 51.5, lng: -0.1 }, { lat: 51.51, lng: -0.11 }, { lat: 99, lng: 99 }];
  assert.notStrictEqual(routeGeomKey(moved), k1, 'a moved node changes the key');
  assert.strictEqual(routeGeomKey([]), '', 'empty sequence -> no key');
  assert.strictEqual(routeGeomKey([{ lat: 1, lng: 2 }]), '', 'single point -> no key');
  assert.strictEqual(routeGeomKey([{ lat: NaN, lng: 0 }]), '', 'non-finite -> no key');
  assert.strictEqual(routeGeomKey(null), '', 'null -> no key');
});

ok('roadGeometryPossible: cap boundary (100 ok, 101 not)', () => {
  assert.strictEqual(roadGeometryPossible(geomNodes), true);
  const cap = Array.from({ length: MAX_ROUTE_COORDS }, (_, i) => ({ lat: 50 + i * 1e-3, lng: -0.1 }));
  assert.strictEqual(roadGeometryPossible(cap), true, `${MAX_ROUTE_COORDS} coords is allowed`);
  assert.strictEqual(roadGeometryPossible([...cap, { lat: 60, lng: -0.1 }]), false, `${MAX_ROUTE_COORDS + 1} is not`);
  assert.strictEqual(roadGeometryPossible([{ lat: 1, lng: 1 }]), false, 'one point is not');
});

ok('validateRouteGeometry: accepts a sane response', () => {
  const data = okRouteData([
    [[-0.1, 51.5], [-0.105, 51.505]],
    [[-0.11, 51.51], [-0.115, 51.515]],
  ]);
  assert.strictEqual(validateRouteGeometry(data, 3), null);
});

ok('validateRouteGeometry: rejects garbage responses', () => {
  assert.ok(validateRouteGeometry({ code: 'NoRoute' }, 3), 'non-Ok code');
  assert.ok(validateRouteGeometry(null, 3), 'no response at all');
  assert.ok(validateRouteGeometry({ code: 'Ok' }, 3), 'no routes');
  assert.ok(validateRouteGeometry({ code: 'Ok', routes: [{}] }, 3), 'no legs');
  // legs count must equal coords - 1
  assert.ok(validateRouteGeometry(okRouteData([[[-0.1, 51.5]]]), 3), 'too few legs');
  // a leg without a usable geometry
  assert.ok(validateRouteGeometry({ code: 'Ok', routes: [{ legs: [{ geometry: null }] }] }, 2), 'null leg geometry');
  assert.ok(validateRouteGeometry({ code: 'Ok', routes: [{ legs: [{ geometry: { type: 'LineString', coordinates: [[-0.1, 51.5]] } }] }] }, 2), 'single-point leg');
  // non-finite / out-of-range coordinates
  assert.ok(validateRouteGeometry(okRouteData([[[NaN, 51.5], [-0.1, 51.5]]]), 2), 'non-finite coordinate');
  assert.ok(validateRouteGeometry(okRouteData([[[200, 51.5], [-0.1, 51.5]]]), 2), 'lng out of range');
  assert.ok(validateRouteGeometry(okRouteData([[[0, 91], [-0.1, 51.5]]]), 2), 'lat out of range');
  // the all-zero geometry the demo server can answer with code Ok
  assert.ok(validateRouteGeometry(okRouteData([[[0, 0], [0, 0]]]), 2), 'all-zero geometry');
});

ok('extractRouteLegs: swaps OSRM [lng,lat] to app [lat,lng] per leg', () => {
  const data = okRouteData([
    [[-0.1, 51.5], [-0.105, 51.505]],
    [[-0.11, 51.51], [-0.115, 51.515]],
  ]);
  const legs = extractRouteLegs(data);
  assert.strictEqual(legs.length, 2);
  assert.deepStrictEqual(legs[0], [[51.5, -0.1], [51.505, -0.105]], 'leg 0 lat/lng swapped');
  assert.deepStrictEqual(legs[1], [[51.51, -0.11], [51.515, -0.115]], 'leg 1 lat/lng swapped');
  assert.strictEqual(extractRouteLegs({ code: 'Ok' }), null, 'no routes -> null');
});

ok('matchRoadLeg: endpoint matching within tolerance, nearest wins, null when far', () => {
  // Two legs; the query matches the second one's endpoints.
  const legs = [
    [[51.5, -0.1], [51.505, -0.105]],
    [[51.51, -0.11], [51.515, -0.115]],
  ];
  const hit = matchRoadLeg(legs, { lat: 51.51, lng: -0.11 }, { lat: 51.515, lng: -0.115 });
  assert.strictEqual(hit, legs[1], 'exact endpoints match leg 1');
  // OSRM snaps: endpoints metres off still match (100 m tolerance)
  const snapped = matchRoadLeg(legs, { lat: 51.51005, lng: -0.11005 }, { lat: 51.5149, lng: -0.11495 });
  assert.strictEqual(snapped, legs[1], 'snapped endpoints still match');
  // A query far from every leg -> null (never guessed)
  assert.strictEqual(matchRoadLeg(legs, { lat: 52.0, lng: -0.1 }, { lat: 52.01, lng: -0.11 }), null);
  // Degenerate inputs -> null
  assert.strictEqual(matchRoadLeg([], { lat: 1, lng: 1 }, { lat: 2, lng: 2 }), null);
  assert.strictEqual(matchRoadLeg(legs, null, { lat: 1, lng: 1 }), null);
  assert.strictEqual(matchRoadLeg(legs, { lat: NaN, lng: 0 }, { lat: 1, lng: 1 }), null);
});

// Fake fetch helpers for the fetch tests (injectable fetchFn).
const fakeRes = (data, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => data });
const fakeFetch = (data) => async () => fakeRes(data);
const badFetch = async () => { throw new Error('network down'); };

await okAsync('fetchRouteGeometry: fetches, extracts, caches — second call is free', async () => {
  const nodes = [{ lat: 53.0, lng: -0.5 }, { lat: 53.01, lng: -0.51 }];
  let calls = 0;
  const fetchFn = async () => { calls++; return fakeRes(okRouteData([[[-0.5, 53.0], [-0.505, 53.005]]])); };
  const r1 = await fetchRouteGeometry(nodes, fetchFn);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.source, 'network');
  assert.strictEqual(calls, 1);
  const r2 = await fetchRouteGeometry(nodes, fetchFn);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.source, 'cache', 'same sequence hits the cache');
  assert.strictEqual(calls, 1, 'no second network call');
});

await okAsync('fetchRouteGeometry: lon,lat on the wire — never lat-first', async () => {
  const nodes = [{ lat: 51.5, lng: -0.123456 }];
  // single node -> invalid sequence, but check the URL builder via a 2-node case
  const pair = [{ lat: 51.5, lng: -0.1 }, { lat: 52.0, lng: 0.5 }];
  let url = null;
  const fetchFn = async (u) => { url = u; return fakeRes(okRouteData([[[-0.1, 51.5], [0.5, 52.0]]])); };
  await fetchRouteGeometry(pair, fetchFn);
  assert.match(url, /\/route\/v1\/driving\/-0\.1,51\.5;0\.5,52/, 'coords are lon,lat joined by ;');
  assert.match(url, /geometries=geojson/, 'geojson geometry requested');
  void nodes;
});

await okAsync('fetchRouteGeometry: over-cap sequence -> crow fallback, no fetch', async () => {
  const over = Array.from({ length: MAX_ROUTE_COORDS + 1 }, (_, i) => ({ lat: 50 + i * 1e-3, lng: -0.1 }));
  let calls = 0;
  const r = await fetchRouteGeometry(over, async () => { calls++; return fakeRes(okRouteData([])); });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /100/);
  assert.strictEqual(calls, 0, 'no network call for an over-cap sequence');
});

await okAsync('fetchRouteGeometry: network failure -> cached failure, no retry', async () => {
  const nodes = [{ lat: 54.0, lng: -0.6 }, { lat: 54.01, lng: -0.61 }];
  let calls = 0;
  const r1 = await fetchRouteGeometry(nodes, async () => { calls++; return badFetch(); });
  assert.strictEqual(r1.ok, false);
  assert.match(r1.reason, /network down/);
  const r2 = await fetchRouteGeometry(nodes, async () => { calls++; return fakeRes(okRouteData([[[-0.6, 54.0], [-0.61, 54.01]]])); });
  assert.strictEqual(r2.ok, false, 'the cached failure sticks for the session');
  assert.strictEqual(calls, 1, 'a failed fetch is never retried within the session');
});

await okAsync('fetchRouteGeometry: garbage response -> cached failure (all-zero geometry)', async () => {
  const nodes = [{ lat: 55.0, lng: -0.7 }, { lat: 55.01, lng: -0.71 }];
  const r = await fetchRouteGeometry(nodes, fakeFetch(okRouteData([[[0, 0], [0, 0]]])));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /all-zero/);
  const r2 = await fetchRouteGeometry(nodes, fakeFetch(okRouteData([[[-0.7, 55.0], [-0.71, 55.01]]])));
  assert.strictEqual(r2.ok, false, 'the garbage response is cached too — no retry');
});

await okAsync('fetchRouteGeometry: HTTP error -> failure, cached', async () => {
  const nodes = [{ lat: 56.0, lng: -0.8 }, { lat: 56.01, lng: -0.81 }];
  let calls = 0;
  const r = await fetchRouteGeometry(nodes, async () => { calls++; return fakeRes(null, false); });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /HTTP 503/);
  const r2 = await fetchRouteGeometry(nodes, async () => { calls++; return fakeRes(okRouteData([[[-0.8, 56.0], [-0.81, 56.01]]])); });
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(calls, 1);
});

await okAsync('cachedRouteGeometry: null when nothing cached, legs/reason after', async () => {
  const nodes = [{ lat: 57.0, lng: -0.9 }, { lat: 57.01, lng: -0.91 }];
  assert.strictEqual(cachedRouteGeometry(nodes), null, 'nothing cached yet');
  await fetchRouteGeometry(nodes, fakeFetch(okRouteData([[[-0.9, 57.0], [-0.91, 57.01]]])));
  const hit = cachedRouteGeometry(nodes);
  assert.ok(hit && hit.legs, 'success cached');
  assert.strictEqual(hit.legs[0][0][0], 57.0, 'cached legs carry lat/lng paths');
});

console.log('store.js: stars + candidate-pool mutations (v0.4.2)');
ok('starred pub cannot be excluded until un-starred, then re-includes', () => {
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  state.routeIds = ['a', 'b'];
  state.excludedIds = [];
  state.starredIds = [];
  state.routeSolved = true;
  toggleStar('a');
  assert.ok(state.starredIds.includes('a'));
  assert.strictEqual(state.routeSolved, false, 'star toggle is a planning edit -> stale');
  assert.strictEqual(excludePub('a'), false, 'exclusion must be refused while starred');
  assert.deepStrictEqual(state.routeIds, ['a', 'b']);
  toggleStar('a'); // un-star
  assert.strictEqual(excludePub('a'), true);
  assert.deepStrictEqual(state.routeIds, ['b'], 'exclusion leaves the current tour');
  assert.deepStrictEqual(state.excludedIds, ['a']);
  assert.strictEqual(includePub('a'), true, 'Add re-includes as a candidate');
  assert.deepStrictEqual(state.excludedIds, []);
  assert.deepStrictEqual(state.routeIds, ['b'],
    're-include does not touch the tour — Plan tour decides the subset');
});
ok('edits mark stale; Go next (moveToFront) does not', () => {
  state.routeIds = ['a', 'b'];
  state.excludedIds = [];
  state.starredIds = [];
  state.routeSolved = true;
  moveToFront('b'); // "Go next": crawl progression, not a planning edit
  assert.deepStrictEqual(state.routeIds, ['b', 'a']);
  assert.strictEqual(state.routeSolved, true, 'Go next must not light up Plan tour');
  excludePub('a'); // a real edit
  assert.strictEqual(state.routeSolved, false);
});

console.log('store.js: v0.1 -> v0.2 migration');
ok('selection migrates to routeIds, dead keys dropped', () => {
  const out = migratePersisted({
    mode: 'planner', travelMode: 'walking', area: null, pois: [],
    hiddenIds: ['h1'], selectedIds: ['a', 'b'], routeIds: [],
    routeManual: false, visitedIds: [], skippedIds: [],
    dismissedIds: ['d1'], forcedNextId: null, manualPos: null,
  });
  assert.deepStrictEqual(out.routeIds, ['a', 'b']);
  assert.strictEqual(out.routeSolved, true, 'v0.1 auto-optimised -> counts as solved');
  assert.strictEqual(out.solveBasis, 'drive', 'v0.4.10: drive is the default basis');
  assert.deepStrictEqual(out.starredIds, []);
  for (const k of ['selectedIds', 'hiddenIds', 'dismissedIds', 'forcedNextId', 'travelMode', 'routeManual']) {
    assert.ok(!(k in out), k + ' should be gone');
  }
});
ok('existing routeIds kept; hand-reordered route migrates as not-solved', () => {
  const out = migratePersisted({ selectedIds: ['a', 'b'], routeIds: ['b', 'a'], routeManual: true });
  assert.deepStrictEqual(out.routeIds, ['b', 'a']);
  assert.strictEqual(out.routeSolved, false);
});
ok('units: defaults to mi (v0.4.10), km preserved, garbage → mi; clearAll resets', () => {
  assert.strictEqual(migratePersisted({}).units, 'mi');
  assert.strictEqual(migratePersisted({ units: 'km' }).units, 'km', 'a saved km is a user choice — kept');
  assert.strictEqual(migratePersisted({ units: 'mi' }).units, 'mi');
  assert.strictEqual(migratePersisted({ units: 'furlongs' }).units, 'mi');
  state.units = 'km';
  clearAll();
  assert.strictEqual(state.units, 'mi');
});

console.log('oncrawl.js: live view model');
ok('visitedCount only counts visited pubs still in the route', () => {
  const st = {
    pois: [
      { id: 'a', lat: 51.5, lng: -0.1 },
      { id: 'b', lat: 51.51, lng: -0.1 },
      { id: 'c', lat: 51.52, lng: -0.1 },
    ],
    routeIds: ['a', 'b', 'c'],
    visitedIds: ['a', 'ghost'], // 'a' visited; 'ghost' visited then removed from the route
    skippedIds: [],
    visitLog: [],
  };
  const vm = computeOncrawl(st);
  assert.strictEqual(vm.visitedCount, 1, 'a removed pub must not inflate the progress counter');
  assert.strictEqual(vm.totalCount, 3);
  assert.strictEqual(vm.nextHop.id, 'b', 'visited head of the route is skipped');
  assert.strictEqual(vm.done, false);
});

console.log('oncrawl.js: v0.4.6 route stop numbers');
ok('vm.stops numbers every route member in crawl order', () => {
  const st = {
    pois: [
      { id: 'a', lat: 51.5, lng: -0.1 },
      { id: 'b', lat: 51.51, lng: -0.1 },
      { id: 'c', lat: 51.52, lng: -0.1 },
    ],
    routeIds: ['a', 'b', 'c'],
    visitedIds: [], skippedIds: [], visitLog: [],
  };
  const vm = computeOncrawl(st);
  assert.deepStrictEqual(vm.stops.map((s) => s.pub.id), ['a', 'b', 'c'],
    'stops follow routeIds order');
  assert.deepStrictEqual(vm.stops.map((s) => s.num), [1, 2, 3],
    'numbers are sequential from 1');
  assert.strictEqual(vm.stops[0].next, true, 'the head of the remaining route is the next stop');
  assert.ok(vm.stops.every((s) => !s.done && !s.skipped && !s.dinner));
});

ok('visiting walks the next flag down the list; the header number matches', () => {
  const st = {
    pois: [
      { id: 'a', lat: 51.5, lng: -0.1 },
      { id: 'b', lat: 51.51, lng: -0.1 },
      { id: 'c', lat: 51.52, lng: -0.1 },
    ],
    routeIds: ['a', 'b', 'c'],
    visitedIds: [], skippedIds: [], visitLog: [],
  };
  st.visitedIds = ['a'];
  let vm = computeOncrawl(st);
  let next = vm.stops.find((s) => s.next);
  assert.strictEqual(next.pub.id, 'b');
  assert.strictEqual(next.num, 2);
  assert.strictEqual(next.num, vm.visitedCount + 1,
    'the header "Stop x of n" quotes the highlighted stop’s number');
  st.visitedIds = ['a', 'b'];
  vm = computeOncrawl(st);
  assert.strictEqual(vm.stops.find((s) => s.next).num, 3, 'the next stop’s number advances');
  st.visitedIds = ['a', 'b', 'c'];
  vm = computeOncrawl(st);
  assert.ok(vm.stops.every((s) => s.done), 'everything visited');
  assert.ok(vm.stops.every((s) => !s.next), 'no next flag once the crawl is done');
});

ok('numbers re-derive when the route changes (Go next / Remove)', () => {
  clearAll();
  state.pois = [
    { id: 'a', lat: 51.5, lng: -0.1 },
    { id: 'b', lat: 51.51, lng: -0.1 },
    { id: 'c', lat: 51.52, lng: -0.1 },
  ];
  state.routeIds = ['a', 'b', 'c'];
  // "Go next" on c reorders the crawl — the numbers follow the new order.
  assert.strictEqual(moveToFront('c'), true);
  let vm = computeOncrawl(state);
  assert.deepStrictEqual(vm.stops.map((s) => s.pub.id), ['c', 'a', 'b']);
  assert.deepStrictEqual(vm.stops.map((s) => s.num), [1, 2, 3]);
  assert.strictEqual(vm.stops[0].next, true, 'c is now the next stop');
  // Remove a from the tour: the list shrinks and renumbers.
  assert.strictEqual(excludePub('a'), true);
  vm = computeOncrawl(state);
  assert.deepStrictEqual(vm.stops.map((s) => s.pub.id), ['c', 'b']);
  assert.deepStrictEqual(vm.stops.map((s) => s.num), [1, 2]);
});

ok('skipped stops keep their number; the dinner pseudo-stop is numbered', () => {
  const st = {
    pois: [
      { id: 'a', lat: 51.5, lng: -0.1 },
      { id: 'b', lat: 51.51, lng: -0.1 },
      { id: 'c', lat: 51.52, lng: -0.1 },
    ],
    routeIds: ['a', 'b', 'c'],
    visitedIds: [], skippedIds: ['b'], visitLog: [],
  };
  const vm = computeOncrawl(st);
  assert.deepStrictEqual(vm.stops.map((s) => s.num), [1, 2, 3],
    'a skipped stop keeps its number (no gaps)');
  assert.strictEqual(vm.stops[1].skipped, true);
  assert.strictEqual(vm.stops.find((s) => s.next).pub.id, 'a',
    'the head of the remaining route is still the next stop');
  // A hand-picked dinner point rides the route as a numbered pseudo-stop.
  const dst = {
    pois: [{ id: 'a', lat: 51.5, lng: -0.1 }],
    routeIds: ['@dinner', 'a'],
    dinner: { poiId: null, point: { lat: 51.51, lng: -0.11 } },
    visitedIds: [], skippedIds: [], visitLog: [],
  };
  const dvm = computeOncrawl(dst);
  assert.deepStrictEqual(dvm.stops.map((s) => s.num), [1, 2]);
  assert.strictEqual(dvm.stops[0].dinner, true);
  assert.strictEqual(dvm.stops[0].pub.name, 'Dinner (map point)');
  assert.strictEqual(dvm.stops[1].dinner, false);
});

ok('previous stops = actually visited stops, in crawl order (v0.4.7)', () => {
  const st = {
    pois: [
      { id: 'a', lat: 51.5, lng: -0.1 },
      { id: 'b', lat: 51.51, lng: -0.1 },
      { id: 'c', lat: 51.52, lng: -0.1 },
      { id: 'd', lat: 51.53, lng: -0.1 },
    ],
    routeIds: ['a', 'b', 'c', 'd'],
    // visited OUT of order (c then a), b skipped: the previous-stops list is
    // stops.filter(done) — actual visits in route order, not the plan order
    // and not the planned route.
    visitedIds: ['c', 'a'], skippedIds: ['b'], visitLog: [],
  };
  const vm = computeOncrawl(st);
  const prev = vm.stops.filter((s) => s.done);
  assert.deepStrictEqual(prev.map((s) => s.pub.id), ['a', 'c'],
    'visited stops in crawl order, however they were visited');
  assert.deepStrictEqual(prev.map((s) => s.num), [1, 3],
    'previous stops keep their route numbers');
  assert.ok(!prev.some((s) => s.pub.id === 'b'), 'skipped stops are not previous');
  assert.strictEqual(vm.nextHop.id, 'd', 'a/c visited, b skipped → d is next');
  const next = vm.stops.find((s) => s.next);
  assert.strictEqual(next.num, 4, 'the header quotes this number');
});

console.log('oncrawl.js + store.js: v0.4.8 check-in/check-out stays, un-visit, late alarm');

// A bare crawl state for the stay-machine tests (the pure functions take it).
function crawlState() {
  return {
    pois: [
      { id: 'a', lat: 51.5, lng: -0.1 },
      { id: 'b', lat: 51.51, lng: -0.1 },
      { id: 'c', lat: 51.52, lng: -0.1 },
    ],
    routeIds: ['a', 'b', 'c'],
    visitedIds: [], skippedIds: [],
    checkIn: null, visitLog: [], travelDue: null,
    crawlPhase: 'start', // v0.4.10: the machine's position (a fresh crawl)
    dwellPerStop: 20,
    crawlSettings: { stayAlarmMin: 5 }, // v0.4.11: autoCheckin retired with GPS
  };
}

ok('check-in/check-out: one open stay, durations logged on check-out (v0.4.8)', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  const MIN = 60000;
  // Check in at a: the stay opens, the stop is visited (route progression,
  // v0.4.6 numbering), nothing is logged yet.
  checkInStop(st, 'a', t0);
  assert.deepStrictEqual(st.checkIn, { id: 'a', at: t0 });
  assert.deepStrictEqual(st.visitedIds, ['a'], 'check-in marks the stop visited');
  assert.deepStrictEqual(st.visitLog, [], 'an open stay is not in the log');
  // Check out 30 min later: the stay lands in the log with its duration.
  const closed = checkOutStop(st, t0 + 30 * MIN);
  assert.deepStrictEqual(closed, { id: 'a', in: t0, out: t0 + 30 * MIN });
  assert.deepStrictEqual(st.visitLog, [closed]);
  assert.strictEqual(st.checkIn, null);
  // Check out with no open stay: null, nothing logged.
  assert.strictEqual(checkOutStop(st, t0 + 31 * MIN), null);
  assert.strictEqual(st.visitLog.length, 1);
  // Check in at b, then at b again: no-op (the stay is already open).
  checkInStop(st, 'b', t0 + 40 * MIN);
  const openB = st.checkIn;
  assert.strictEqual(checkInStop(st, 'b', t0 + 41 * MIN), null);
  assert.deepStrictEqual(st.checkIn, openB, 're-checking-in the open stop changes nothing');
  // Check in at a DIFFERENT stop closes the open one: you left b when you
  // arrived at c — b's `out` is the arrival at c.
  checkInStop(st, 'c', t0 + 70 * MIN);
  assert.deepStrictEqual(st.visitLog[1], { id: 'b', in: t0 + 40 * MIN, out: t0 + 70 * MIN });
  assert.deepStrictEqual(st.checkIn, { id: 'c', at: t0 + 70 * MIN });
  assert.deepStrictEqual(st.visitedIds, ['a', 'b', 'c']);
  // Arrival clears the deadline for THAT stop (it is met).
  st.travelDue = { toId: 'c', at: t0 + 99 * MIN };
  checkInStop(st, 'c', t0 + 71 * MIN); // same stop → no-op… deadline untouched
  assert.ok(st.travelDue, 'a no-op check-in does not touch the deadline');
  st.checkIn = null;
  checkInStop(st, 'c', t0 + 72 * MIN);
  assert.strictEqual(st.travelDue, null, 'arriving clears the met deadline');
});

ok('un-visit: leaves the log and returns to the route as not visited (v0.4.8)', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  checkInStop(st, 'a', t0);
  checkOutStop(st, t0 + 30 * 60000);
  checkInStop(st, 'b', t0 + 40 * 60000);
  checkOutStop(st, t0 + 55 * 60000);
  // Un-visit b: gone from visitedIds AND from the log; a and c untouched.
  unvisit(st, 'b');
  assert.deepStrictEqual(st.visitedIds, ['a']);
  assert.ok(!st.visitLog.some((e) => e.id === 'b'), 'the stay log entry is dropped');
  assert.strictEqual(st.visitLog.length, 1, "a's entry survives");
  // b is back in the route as not visited → it is the next hop again.
  const vm = computeOncrawl(st);
  assert.strictEqual(vm.nextHop.id, 'b');
  // An open stay at the un-visited stop is discarded (it was never finished).
  checkInStop(st, 'c', t0 + 60 * 60000);
  assert.deepStrictEqual(st.checkIn, { id: 'c', at: t0 + 60 * 60000 });
  unvisit(st, 'c');
  assert.strictEqual(st.checkIn, null, 'the open stay goes with the un-visit');
  assert.strictEqual(computeOncrawl(st).nextHop.id, 'b', 'c is back in the route too');
});

ok('late alarm: travel deadline passed unmet (v0.4.8)', () => {
  const st = crawlState();
  st.travelDue = { toId: 'a', at: 1000 };
  const vm = computeOncrawl(st); // nextHop a
  assert.strictEqual(travelAlarm(st, vm, 2000), true, 'deadline passed, not checked in');
  assert.strictEqual(travelAlarm(st, vm, 500), false, 'deadline not yet passed');
  checkInStop(st, 'a', 1500); // checked in AT the deadline's stop
  st.travelDue = { toId: 'a', at: 1000 }; // re-set: the predicate reads state, not the clearing
  assert.strictEqual(travelAlarm(st, vm, 2000), false, 'checked in at the stop → no alarm');
  st.checkIn = null;
  st.travelDue = { toId: 'zzz', at: 1000 }; // deadline names a different stop
  assert.strictEqual(travelAlarm(st, vm, 2000), false, 'a deadline for another stop does not fire');
  st.travelDue = null; // no plan with travel times → no alarm
  assert.strictEqual(travelAlarm(st, vm, 2000), false);
});

ok('un-visit + stay log: the previous-stops list shows durations (v0.4.8)', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  checkInStop(st, 'a', t0);
  checkOutStop(st, t0 + 75 * 60000); // 1 h 15 m at a
  // The logged entry is what the row's duration quotes (formatTime of the
  // minutes between in and out).
  assert.strictEqual(st.visitLog.length, 1);
  assert.strictEqual((st.visitLog[0].out - st.visitLog[0].in) / 60000, 75);
  assert.strictEqual(formatTime(75), '1h 15m');
  // A visited stop with NO log entry (e.g. a v0.4.7-era visit) shows no time:
  // the row's duration lookup finds nothing — the list logic in app.js renders
  // no .stop-dur span for it. Here we prove the lookup shape:
  st.visitedIds.push('b');
  assert.ok(!st.visitLog.some((e) => e.id === 'b'), 'no entry → no duration to show');
});

ok('starred beats ✕: starring an excluded pub un-excludes it (v0.4.8 item 2)', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 51.5, lng: -0.1 }];
  state.routeIds = [];
  excludePub('a');
  assert.ok(state.excludedIds.includes('a'), 'excluded first');
  toggleStar('a');
  assert.ok(state.starredIds.includes('a'));
  assert.ok(!state.excludedIds.includes('a'), 'the star un-excludes — starred beats ✕');
  assert.strictEqual(state.routeSolved, false, 'still a planning edit → stale');
  // And the star still protects from exclusion while starred.
  assert.strictEqual(excludePub('a'), false);
});

ok('v0.4.8 migration: stay fields and crawl settings default sanely', () => {
  const out = migratePersisted({ routeIds: ['a'] });
  assert.deepStrictEqual(out.visitLog, []);
  assert.strictEqual(out.checkIn, null);
  assert.strictEqual(out.travelDue, null);
  assert.deepStrictEqual(out.crawlSettings, { stayAlarmMin: 5 },
    'defaults: 5 min alarm — dwellMin retired in v0.4.9, autoCheckin retired in v0.4.11, rankQuestions retired in v0.7.0');
  assert.strictEqual(out.dwellPerStop, 20, 'v0.4.9: per-stop dwell defaults to 20 (top level)');
  const bad = migratePersisted({
    routeIds: ['a'],
    visitLog: [{ id: 'a', in: 'x', out: 5 }, null, 7, { id: 'b', in: 1, out: 2 }],
    checkIn: { id: 'a', at: 'noon' },
    travelDue: { toId: 5, at: 1 },
    crawlSettings: { autoCheckin: 'off-ish', stayAlarmMin: -3, dwellMin: 9999 },
  });
  assert.deepStrictEqual(bad.visitLog, [{ id: 'b', in: 1, out: 2 }], 'malformed entries dropped');
  assert.strictEqual(bad.checkIn, null, 'garbage at → null');
  assert.strictEqual(bad.travelDue, null, 'garbage toId → null');
  assert.strictEqual(bad.crawlSettings.autoCheckin, undefined, 'v0.4.11: the GPS setting is stripped');
  assert.strictEqual(bad.crawlSettings.stayAlarmMin, 5, 'negative → default');
  assert.strictEqual(bad.crawlSettings.dwellMin, undefined, 'v0.4.9: dwellMin retired');
  assert.strictEqual(bad.dwellPerStop, 20, 'and the countdown dwell lives top-level now');
});

ok('v0.4.11 migration: position fields stripped, solver defaults to tsp (a saved op kept)', () => {
  const out = migratePersisted({
    routeIds: ['a'],
    position: { lat: 51.5, lng: -0.1 },
    positionError: 'denied',
    manualPos: { lat: 1, lng: 2 },
    crawlSettings: { autoCheckin: false, stayAlarmMin: 7 },
  });
  assert.strictEqual(out.position, undefined, 'position is gone');
  assert.strictEqual(out.positionError, undefined);
  assert.strictEqual(out.manualPos, undefined);
  assert.deepStrictEqual(out.crawlSettings, { stayAlarmMin: 7 },
    'autoCheckin stripped with GPS, the stay alarm survives, rankQuestions retired in v0.7.0');
  assert.strictEqual(out.solver, 'tsp', 'the full-tour planner is the default');
  assert.strictEqual(migratePersisted({ solver: 'op' }).solver, 'op', 'a saved OP choice survives');
  assert.strictEqual(migratePersisted({ solver: 'banana' }).solver, 'tsp', 'garbage → default');
});

ok('clear all: the start and the crawl progress go with it (v0.4.8 item 1)', () => {
  state.pois = [{ id: 'a', lat: 51.5, lng: -0.1 }];
  state.routeIds = ['a'];
  setStartPoint(51.5, -0.1, 'a');
  checkInStop(state, 'a', 1000);
  checkOutStop(state, 2000);
  assert.ok(state.startPoint, 'start set');
  assert.strictEqual(state.visitLog.length, 1, 'a stay logged');
  state.comparisons = [{ a: 'a', b: 'b', win: 'a', at: 1 }]; // v0.6
  state.pubPrefs = { a: { w: 1, l: 0, t: 0 } };
  clearAll();
  assert.strictEqual(state.startPoint, null, 'the start is gone after clear all');
  assert.deepStrictEqual(state.pois, []);
  assert.deepStrictEqual(state.routeIds, []);
  assert.strictEqual(state.checkIn, null);
  assert.deepStrictEqual(state.visitLog, []);
  assert.strictEqual(state.travelDue, null);
  // v0.6: this crawl's ranking record goes with the wipe — the CROSS-CRAWL
  // preference memory survives, like crawlSettings (past nights keep informing
  // future plans).
  assert.deepStrictEqual(state.comparisons, [], 'comparisons are per-crawl');
  assert.deepStrictEqual(state.pubPrefs, { a: { w: 1, l: 0, t: 0 } }, 'pubPrefs survive');
});

ok('v0.6 migration: ranking record defaults, garbage drops', () => {
  // Old saves have nothing → defaults.
  const out = migratePersisted({ routeIds: ['a'] });
  assert.deepStrictEqual(out.comparisons, []);
  // Garbage comparisons drop; well-formed ones survive.
  const junk = migratePersisted({
    comparisons: [null, 'x', { a: 'a', b: 'a', win: 'a' }, { a: 'a', b: 'b', win: 'zzz' },
      { a: 'a', b: 'b', win: 'tie' }, { a: 'a', b: 'b', win: 'a', at: 5 }],
  });
  assert.strictEqual(junk.comparisons.length, 2, 'only the two well-formed records survive');
});

ok('v0.7.0 migration: the retired prompt state is cleaned, the ranking record survives', () => {
  const out = migratePersisted({
    routeIds: ['a'],
    rankSession: { stopId: 'a', budget: 5, pairs: [['a', 'b']] }, // v0.6 prompt state
    crawlSettings: { stayAlarmMin: 6, rankQuestions: 9 },          // retired N-setting
    comparisons: [{ a: 'a', b: 'b', win: 'a', at: 1 }],
    pubPrefs: { a: { w: 1, l: 0, t: 0 } },
  });
  assert.strictEqual(out.rankSession, undefined, 'the retired prompt state is gone');
  assert.strictEqual(out.crawlSettings.rankQuestions, undefined, 'the retired setting is gone');
  assert.strictEqual(out.crawlSettings.stayAlarmMin, 6, 'the live setting survives');
  assert.deepStrictEqual(out.comparisons, [{ a: 'a', b: 'b', win: 'a', at: 1 }],
    'comparisons survive the retirement');
  assert.deepStrictEqual(out.pubPrefs, { a: { w: 1, l: 0, t: 0 } },
    'pubPrefs survive the retirement');
  // Garbage-rankSession saves clean up just the same.
  assert.strictEqual(migratePersisted({ rankSession: 'live' }).rankSession, undefined);
});

ok('v0.8.0 migration: the ratings Worker URL defaults off, trims, garbage → off', () => {
  assert.strictEqual(migratePersisted({ routeIds: ['a'] }).ratingsWorkerUrl, '',
    'old saves have no key → the feature is fully off');
  assert.strictEqual(migratePersisted({ ratingsWorkerUrl: '  https://x.workers.dev  ' }).ratingsWorkerUrl,
    'https://x.workers.dev', 'a saved URL is trimmed');
  assert.strictEqual(migratePersisted({ ratingsWorkerUrl: 42 }).ratingsWorkerUrl, '', 'garbage → off');
  assert.strictEqual(migratePersisted({ ratingsWorkerUrl: null }).ratingsWorkerUrl, '');
});

ok('v0.6 migration: pubPrefs validated — garbage drops, pseudo-stop keys and zeros out', () => {
  const out = migratePersisted({
    pubPrefs: {
      a: { w: 2, l: 1, t: 0 },
      b: { w: 'x', l: -3, t: 1.7 },      // garbage counts → 0; 1.7 floors to 1
      '@dinner': { w: 1, l: 0, t: 0 },   // pseudo-stop: never a future candidate
      c: { w: 0, l: 0, t: 0 },           // all-zero carries no signal
      d: 'garbage',
      e: null,
    },
  });
  assert.deepStrictEqual(out.pubPrefs.a, { w: 2, l: 1, t: 0 });
  assert.deepStrictEqual(out.pubPrefs.b, { w: 0, l: 0, t: 1 });
  assert.ok(!('@dinner' in out.pubPrefs), 'pseudo-stop keys never belong here');
  assert.ok(!('c' in out.pubPrefs), 'all-zero records drop');
  assert.ok(!('d' in out.pubPrefs) && !('e' in out.pubPrefs), 'garbage records drop');
  assert.deepStrictEqual(migratePersisted({}).pubPrefs, {}, 'old saves → {}');
  assert.deepStrictEqual(migratePersisted({ pubPrefs: 'x' }).pubPrefs, {}, 'garbage → {}');
  assert.deepStrictEqual(migratePersisted({ pubPrefs: [] }).pubPrefs, {}, 'an array is not a map');
});

// Brute-force optimal CLOSED-cycle length (depot pinned at index 0) under a
// given matrix: permute the stops, keep the depot put.
function bruteForceCycle(n, m) {
  if (n <= 1) return 0;
  let best = Infinity;
  const arr = [...Array(n).keys()];
  const rec = (l) => {
    if (l === n) {
      let len = 0;
      for (let i = 0; i < n; i++) len += m[arr[i]][arr[(i + 1) % n]];
      if (len < best) best = len;
      return;
    }
    for (let i = l; i < n; i++) {
      [arr[l], arr[i]] = [arr[i], arr[l]];
      rec(l + 1);
      [arr[l], arr[i]] = [arr[i], arr[l]];
    }
  };
  rec(1); // index 0 (the depot) is never swapped
  return best;
}

console.log('solveCircuit (closed tours, v0.4):');
ok('depot pinned first; collinear cycle = optimal (2 × span)', () => {
  const nodes = [0, 1, 2, 3].map((i) => ({ lat: 0, lng: i }));
  const order = solveCircuit(nodes);
  assert.strictEqual(order[0], 0, 'depot stays first');
  assert.deepStrictEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3], 'valid permutation');
  const m = distanceMatrix(nodes);
  // Any cycle through collinear points costs the same: 2 × the span (there
  // and back) — so it must equal the brute-force optimum exactly.
  assert.ok(Math.abs(cycleLength(order, m) - bruteForceCycle(4, m)) < 1e-9,
    `got ${cycleLength(order, m)} want ${bruteForceCycle(4, m)}`);
});
ok('8-node circuit (depot + 7 pubs) within 10% of brute-force optimum', () => {
  const pubs = [
    { lat: 51.50, lng: -0.10 }, { lat: 51.51, lng: -0.12 }, { lat: 51.49, lng: -0.08 },
    { lat: 51.52, lng: -0.09 }, { lat: 51.48, lng: -0.11 }, { lat: 51.505, lng: -0.15 },
    { lat: 51.515, lng: -0.06 },
  ];
  const nodes = [{ lat: 51.495, lng: -0.095 }, ...pubs]; // depot first
  const order = solveCircuit(nodes);
  assert.strictEqual(order[0], 0);
  assert.deepStrictEqual([...order].sort((a, b) => a - b), [...Array(nodes.length).keys()]);
  const m = distanceMatrix(nodes);
  const len = cycleLength(order, m);
  const optimal = bruteForceCycle(nodes.length, m);
  assert.ok(len >= optimal - 1e-9, 'solver beat the optimum?!');
  assert.ok(len <= optimal * 1.10 + 1e-9, `too far from optimum: ${len} vs ${optimal}`);
});
ok('asymmetric matrix: terminates, deterministic, never worsens the seed', () => {
  // Same one-way-street matrix as the open-path regression above, now as a
  // circuit. The true cycle reversal gain keeps every accepted move strictly
  // shortening, so this terminates and improves on the seed.
  const m = [
    [0, 93, 34, 23, 9, 24],
    [51, 0, 8, 98, 63, 70],
    [77, 37, 0, 74, 88, 53],
    [75, 43, 50, 0, 74, 94],
    [98, 48, 35, 79, 0, 27],
    [76, 53, 35, 46, 2, 0],
  ];
  const nodes = m.map((_, i) => ({ lat: 0, lng: i }));
  const pm = prepMatrix(m);
  const seed = [0, 1, 2, 3, 4, 5];
  const o1 = solveCircuit(nodes, { durationMatrix: m, seed });
  assert.strictEqual(o1[0], 0);
  assert.deepStrictEqual([...o1].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
  const o2 = solveCircuit(nodes, { durationMatrix: m, seed });
  assert.deepStrictEqual(o1, o2, 'must be deterministic');
  assert.ok(cycleLength(o1, pm) <= cycleLength(seed, pm) + 1e-9, 'must not worsen the seed');
});
ok('pinned node (dinner) keeps its position; a pin-violating seed is ignored', () => {
  const m = [
    [0, 93, 34, 23, 9, 24],
    [51, 0, 8, 98, 63, 70],
    [77, 37, 0, 74, 88, 53],
    [75, 43, 50, 0, 74, 94],
    [98, 48, 35, 79, 0, 27],
    [76, 53, 35, 46, 2, 0],
  ];
  const nodes = m.map((_, i) => ({ lat: 0, lng: i }));
  // Seed violates the pin (node 3 sits at index 4) → ignored, pin still holds.
  const order = solveCircuit(nodes, { durationMatrix: m, pinnedIndex: 3, seed: [0, 1, 2, 4, 3, 5] });
  assert.strictEqual(order[0], 0, 'depot first');
  assert.strictEqual(order[3], 3, 'pinned node keeps its position');
  // A seed that honours the pin is a candidate too — result still respects it.
  const order2 = solveCircuit(nodes, { durationMatrix: m, pinnedIndex: 3, seed: [0, 1, 2, 3, 5, 4] });
  assert.strictEqual(order2[3], 3);
});

console.log('solveCircuit (v0.4.1): dinner as a FREE node with an arrival window');
// Brute force: best (min cycle length) among orders whose dinner arrival is
// inside the window; also the minimum violation over ALL orders. Dinner is
// inserted at every slot of every permutation of the non-dinner stops.
function bruteWindow(nodes, m, dinnerIndex, win, dwell = 20) {
  const n = nodes.length;
  const rest = [];
  for (let i = 1; i < n; i++) if (i !== dinnerIndex) rest.push(i);
  let bestLen = Infinity;
  let minViolation = Infinity;
  const results = [];
  const rec = (l, acc) => {
    if (l === rest.length) {
      const base = [0, ...acc];
      for (let s = 1; s <= base.length; s++) {
        const order = [...base.slice(0, s), dinnerIndex, ...base.slice(s)];
        let t = win.departureMin;
        for (let i = 1; i < order.length; i++) {
          t += m[order[i - 1]][order[i]] / 60;
          if (order[i] === dinnerIndex) break;
          t += dwell;
        }
        const v = t < win.earliestMin ? win.earliestMin - t
          : t > win.latestMin ? t - win.latestMin : 0;
        let len = m[order[order.length - 1]][order[0]];
        for (let i = 1; i < order.length; i++) len += m[order[i - 1]][order[i]];
        results.push({ order, t, v, len });
      }
      return;
    }
    for (let i = l; i < rest.length; i++) {
      [rest[l], rest[i]] = [rest[i], rest[l]];
      rec(l + 1, [...acc, rest[l]]);
      [rest[l], rest[i]] = [rest[i], rest[l]];
    }
  };
  rec(0, []);
  for (const r of results) {
    if (r.v === 0 && r.len < bestLen) bestLen = r.len;
    if (r.v < minViolation) minViolation = r.v;
  }
  return { bestLen, minViolation, results };
}
ok('window solve: dinner lands INSIDE the window; a non-binding window never distorts the tour', () => {
  const m = [
    [0, 93, 34, 23, 9, 24],
    [51, 0, 8, 98, 63, 70],
    [77, 37, 0, 74, 88, 53],
    [75, 43, 50, 0, 74, 94],
    [98, 48, 35, 79, 0, 27],
    [76, 53, 35, 46, 2, 0],
  ];
  const nodes = m.map((_, i) => ({ lat: 0, lng: i }));
  const seed = nodes.map((_, i) => i);
  const unwindowed = solveCircuit(nodes, { durationMatrix: m, seed });
  const unconLen = cycleLength(unwindowed, m);
  // A window every possible arrival satisfies: same candidate logic must not
  // produce anything LONGER than the unconstrained optimum.
  const wide = solveCircuit(nodes, {
    durationMatrix: m, seed,
    window: { dinnerIndex: 3, earliestMin: 0, latestMin: 1e6, departureMin: 18 * 60, dwellPerStop: 20, matrix: m },
  });
  assert.ok(cycleLength(wide, m) <= unconLen + 1e-9, 'non-binding window must not lengthen the tour');
  // A BINDING window: brute force says which orders are feasible and the best
  // feasible length; the solver must find a feasible tour within 10% of it.
  const bf = bruteWindow(nodes, m, 3, { earliestMin: 60, latestMin: 90, departureMin: 0, dwellPerStop: 20 });
  assert.ok(bf.bestLen < Infinity, 'test setup: a feasible order must exist');
  const win = solveCircuit(nodes, {
    durationMatrix: m, seed,
    window: { dinnerIndex: 3, earliestMin: 60, latestMin: 90, departureMin: 0, dwellPerStop: 20, matrix: m },
  });
  assert.deepStrictEqual([...win].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'valid permutation, depot first');
  assert.strictEqual(win[0], 0, 'depot first');
  // Dinner arrival for the returned order (legs + dwell, as the simulation does).
  let t = 0;
  let arr = null;
  for (let i = 1; i < win.length; i++) {
    t += m[win[i - 1]][win[i]] / 60;
    if (win[i] === 3) { arr = t; break; }
    t += 20;
  }
  assert.ok(arr >= 60 && arr <= 90, `dinner must land in the window, got ${arr}`);
  assert.ok(cycleLength(win, m) <= bf.bestLen * 1.10 + 1e-9,
    `windowed tour too far from the best feasible one: ${cycleLength(win, m)} vs ${bf.bestLen}`);
});
ok('infeasible window: returns a valid tour closest to the window (caller flags WHY)', () => {
  const m = [
    [0, 93, 34, 23, 9, 24],
    [51, 0, 8, 98, 63, 70],
    [77, 37, 0, 74, 88, 53],
    [75, 43, 50, 0, 74, 94],
    [98, 48, 35, 79, 0, 27],
    [76, 53, 35, 46, 2, 0],
  ];
  const nodes = m.map((_, i) => ({ lat: 0, lng: i }));
  // A window no order can reach: departure 0, dwell 20 → arrivals are coarse.
  const win = { dinnerIndex: 3, earliestMin: 1e5, latestMin: 1e5 + 1, departureMin: 0, dwellPerStop: 20, matrix: m };
  const order = solveCircuit(nodes, { durationMatrix: m, seed: nodes.map((_, i) => i), window: win });
  assert.deepStrictEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'valid permutation');
  assert.strictEqual(order[0], 0, 'depot first');
  const bf = bruteWindow(nodes, m, 3, win);
  // The returned tour's violation must be no worse than the brute-force best
  // by more than the repair heuristic's slack — and definitely finite.
  let t = 0;
  let arr = null;
  for (let i = 1; i < order.length; i++) {
    t += m[order[i - 1]][order[i]] / 60;
    if (order[i] === 3) { arr = t; break; }
    t += 20;
  }
  const v = arr < win.earliestMin ? win.earliestMin - arr : arr - win.latestMin;
  assert.ok(Number.isFinite(v), 'violation must be finite');
  assert.ok(v <= bf.minViolation * 2 + 10, `closest-to-feasible too far off: ${v} vs best ${bf.minViolation}`);
});

console.log('simulateRoute (dwell-inclusive, windowed v0.4.1):');
ok('arrivals, dwells, closing leg home, slack — all exact on a 10-min matrix', () => {
  const nodes = [
    { lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 },
  ]; // 0 = depot, 3 = dinner
  // legs of 600s (10 min) between neighbours, 1800s (30 min) depot↔dinner
  const m = [
    [0, 600, 1200, 1800],
    [600, 0, 600, 1200],
    [1200, 600, 0, 600],
    [1800, 1200, 600, 0],
  ];
  const sim = simulateRoute(nodes, [0, 1, 2, 3], {
    matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 3,
    startMinutes: 18 * 60, window: { earliestMin: 18 * 60, latestMin: 21 * 60 },
  });
  // depart 18:00 → 18:10 (+20 dwell) → 18:40 (+20 dwell) → 19:10 dinner (+90)
  assert.deepStrictEqual(sim.arrivalsMin, [18 * 60 + 10, 18 * 60 + 40, 19 * 60 + 10]);
  assert.strictEqual(sim.dinnerArrivalMin, 19 * 60 + 10);
  assert.strictEqual(sim.slackMin, 21 * 60 - (19 * 60 + 10), '110 min to spare');
  assert.strictEqual(sim.feasible, true);
  assert.strictEqual(sim.totalTravelMin, 60, 'travel incl. the 30-min closing leg');
  assert.strictEqual(sim.totalDwellMin, 130, '20 + 20 + 90');
  assert.strictEqual(sim.endMin, 21 * 60 + 10, 'back at the depot at 21:10');
  assert.strictEqual(sim.fallbackLegs, 0);
});
ok('start dwell: the crawl departs at start target + dwell, and the dwell counts', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }];
  const m = [
    [0, 600, 1200, 1800], [600, 0, 600, 1200],
    [1200, 600, 0, 600], [1800, 1200, 600, 0],
  ];
  // Start target 18:00 + 45 min dwell → depart 18:45 → dinner lands 19:55.
  const sim = simulateRoute(nodes, [0, 1, 2, 3], {
    matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 3,
    startMinutes: 18 * 60, dwellStart: 45,
    window: { earliestMin: 19 * 60, latestMin: 20 * 60 },
  });
  assert.strictEqual(sim.dinnerArrivalMin, 19 * 60 + 55, 'depart 18:45, +70 min of travel/dwell');
  assert.strictEqual(sim.totalDwellMin, 45 + 20 + 20 + 90, 'start dwell counts toward total');
  assert.strictEqual(sim.feasible, true);
});
ok('hard window: late arrival is INFEASIBLE, never silently feasible', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }];
  const m = [
    [0, 600, 1200, 1800], [600, 0, 600, 1200],
    [1200, 600, 0, 600], [1800, 1200, 600, 0],
  ];
  const sim = simulateRoute(nodes, [0, 1, 2, 3], {
    matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 3,
    startMinutes: 18 * 60, window: { earliestMin: 18 * 60, latestMin: 19 * 60 }, // dinner lands 19:10
  });
  assert.strictEqual(sim.feasible, false);
  assert.strictEqual(sim.slackMin, -10, '10 min late');
});
ok('hard window: too-EARLY arrival is INFEASIBLE too (fixed-mode [T-30, T])', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }];
  const m = [
    [0, 600, 1200, 1800], [600, 0, 600, 1200],
    [1200, 600, 0, 600], [1800, 1200, 600, 0],
  ];
  // Dinner lands 19:10 but the window opens at 20:00 (e.g. T=20:30, T-30=20:00).
  const sim = simulateRoute(nodes, [0, 1, 2, 3], {
    matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 3,
    startMinutes: 18 * 60, window: { earliestMin: 20 * 60, latestMin: 20 * 60 + 30 },
  });
  assert.strictEqual(sim.feasible, false, 'arriving before the window opens is infeasible');
});
ok('midnight wrap: a latest bound behind the start is read as the next day', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }];
  const m = [
    [0, 600, 1200, 1800], [600, 0, 600, 1200],
    [1200, 600, 0, 600], [1800, 1200, 600, 0],
  ];
  // depart 23:00, dinner lands 00:10 next day; latest 00:30 → on time.
  // Without the wrap (latest read as 00:30 SAME day) it would be infeasible.
  const sim = simulateRoute(nodes, [0, 1, 2, 3], {
    matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 3,
    startMinutes: 23 * 60, window: { earliestMin: 0, latestMin: 30 },
  });
  assert.strictEqual(sim.dinnerArrivalMin, 24 * 60 + 10);
  assert.strictEqual(sim.feasible, true);
  assert.strictEqual(sim.slackMin, 20);
});
ok('unroutable matrix cells fall back to crow and are counted', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }];
  const m = [[0, null, 600], [null, 0, 600], [600, 600, 0]];
  const sim = simulateRoute(nodes, [0, 1, 2], {
    matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 2,
    startMinutes: 0, window: null,
  });
  assert.strictEqual(sim.fallbackLegs, 1, 'the null 0→1 leg fell back');
  const crowMin = (haversine(nodes[0], nodes[1]) / 5) * 60; // walking 5 km/h
  assert.ok(Math.abs(sim.arrivalsMin[0] - crowMin) < 1, `got ${sim.arrivalsMin[0]} want ~${crowMin}`);
  assert.strictEqual(sim.feasible, true, 'no window set → never infeasible');
});

console.log('store.js: v0.4.1 start point (with pub role) + dinner + start plan migration');
ok('startPoint: valid kept (with poiId), garbage → null', () => {
  assert.deepStrictEqual(migratePersisted({ startPoint: { lat: 51.5, lng: -0.1 } }).startPoint,
    { lat: 51.5, lng: -0.1, poiId: null });
  assert.deepStrictEqual(
    migratePersisted({ pois: [{ id: 'a', lat: 0, lng: 0 }], startPoint: { lat: 51.5, lng: -0.1, poiId: 'a' } }).startPoint,
    { lat: 51.5, lng: -0.1, poiId: 'a' }, 'a known pub role survives');
  assert.strictEqual(
    migratePersisted({ pois: [], startPoint: { lat: 51.5, lng: -0.1, poiId: 'zzz' } }).startPoint.poiId,
    null, 'an unknown pub role is dropped, the point stays');
  assert.strictEqual(migratePersisted({ startPoint: { lat: 999, lng: 0 } }).startPoint, null);
  assert.strictEqual(migratePersisted({ startPoint: 'here' }).startPoint, null);
  assert.strictEqual(migratePersisted({}).startPoint, null);
});
ok('startPlan: legacy crawl-start time (dinner.startTime) is absorbed; dwell validated', () => {
  const out = migratePersisted({ routeIds: [], dinner: { poiId: null, point: { lat: 1, lng: 1 }, startTime: '19:30' } });
  assert.strictEqual(out.startPlan.targetTime, '19:30', 'legacy start time moves to the start plan');
  assert.strictEqual(out.startPlan.dwell, 0);
  const bad = migratePersisted({ routeIds: [], startPlan: { targetTime: 'noon', dwell: -5 } });
  assert.strictEqual(bad.startPlan.targetTime, null);
  assert.strictEqual(bad.startPlan.dwell, 0);
  // A saved startPlan target wins over a legacy dinner.startTime.
  const both = migratePersisted({
    routeIds: [],
    startPlan: { targetTime: '20:00', dwell: 15 },
    dinner: { poiId: null, point: { lat: 1, lng: 1 }, startTime: '19:30' },
  });
  assert.strictEqual(both.startPlan.targetTime, '20:00');
  assert.strictEqual(both.startPlan.dwell, 15);
});
ok('dinner: POI reservation survives, unknown pub dropped, stop re-attached to the route', () => {
  const out = migratePersisted({
    pois: [{ id: 'a', lat: 0, lng: 0 }],
    routeIds: [],
    dinner: { poiId: 'a', point: null, targetTime: '20:00', dwellPerStop: 25, dwellDinner: 120 },
  });
  assert.strictEqual(out.dinner.poiId, 'a');
  assert.strictEqual(out.dinner.targetTime, '20:00');
  assert.strictEqual(out.dinner.timeMode, 'fixed', 'missing mode → fixed');
  assert.strictEqual(out.dwellPerStop, 25, 'v0.4.9: per-stop dwell promoted to top level');
  assert.strictEqual(out.dinner.dwellPerStop, undefined, 'and retired from the dinner object');
  assert.strictEqual(out.dinner.dwellDinner, 120);
  assert.deepStrictEqual(out.routeIds, ['a'], 'dinner stop re-attached');
  const gone = migratePersisted({ pois: [], routeIds: [], dinner: { poiId: 'zzz' } });
  assert.strictEqual(gone.dinner, null, 'dinner for an unknown pub is dropped');
});
ok('dinner: garbage fields → defaults; hand-picked point kept; time strings validated', () => {
  const out = migratePersisted({
    routeIds: [],
    dinner: {
      poiId: null, point: { lat: 51.5, lng: -0.1 },
      targetTime: 'noon', startTime: '99:99', dwellPerStop: 9999, dwellDinner: -5,
    },
  });
  assert.strictEqual(out.dinner.targetTime, null);
  assert.strictEqual(out.startPlan.targetTime, null, 'garbage legacy start time → null');
  assert.strictEqual(out.dwellPerStop, 20, 'out-of-range dwell → default (promoted to top level)');
  assert.strictEqual(out.dinner.dwellDinner, 90);
  assert.deepStrictEqual(out.dinner.point, { lat: 51.5, lng: -0.1 });
  assert.deepStrictEqual(out.routeIds, ['@dinner']);
  assert.strictEqual(migratePersisted({ routeIds: [], dinner: 'garbage' }).dinner, null);
  // range mode + range bounds survive migration
  const ranged = migratePersisted({
    routeIds: [],
    dinner: { poiId: null, point: { lat: 1, lng: 1 }, timeMode: 'range', rangeStart: '20:00', rangeEnd: '22:30' },
  });
  assert.strictEqual(ranged.dinner.timeMode, 'range');
  assert.strictEqual(ranged.dinner.rangeStart, '20:00');
  assert.strictEqual(ranged.dinner.rangeEnd, '22:30');
});
ok('setDinner adds/moves the stop; removeDinner cancels even on a starred pub', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  assert.strictEqual(setDinner('a', null), true, 'success must return true (callers test it)');
  assert.deepStrictEqual(state.routeIds, ['a']);
  assert.strictEqual(state.dwellPerStop, 20, 'per-stop dwell is top-level, defaults to 20');
  assert.strictEqual(state.dinner.dwellDinner, 90);
  assert.strictEqual(setDinner('b', null), true, 'switching spot also returns true');
  setDinner('b', null); // switching spot: old stop out, new in
  assert.deepStrictEqual(state.routeIds, ['b']);
  assert.ok(isDinnerStopId('b') && !isDinnerStopId('a'));
  setDinner(null, { lat: 2, lng: 2 }); // hand-picked point
  assert.deepStrictEqual(state.routeIds, ['@dinner']);
  assert.ok(isDinnerStopId('@dinner'));
  // A starred pub works as dinner and removeDinner overrides the star (spec:
  // the dinner point is NOT star-protected).
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }];
  state.starredIds = ['a'];
  setDinner('a', null); // the star does not block the role
  assert.deepStrictEqual(state.routeIds, ['a']);
  assert.strictEqual(removeDinner(), true);
  assert.strictEqual(state.dinner, null);
  assert.deepStrictEqual(state.routeIds, [], 'dinner stop left the route');
  assert.strictEqual(excludePub('a'), false, 'plain starred stops stay protected');
  // Cancelling the reservation takes the dinner stop out of the tour (the ✕
  // on the dinner stop routes through removeDinner — app.js).
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }];
  setDinner('a', null);
  removeDinner();
  assert.strictEqual(state.dinner, null);
  assert.deepStrictEqual(state.routeIds, []);
});

console.log('store.js: v0.4.1 pool exclusion + one pub, one role + start plan');
ok('start pub leaves the visitable pool; removing the role returns it', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  state.routeIds = ['a', 'b'];
  assert.strictEqual(setStartPoint(0, 0, 'a'), true);
  assert.deepStrictEqual(state.routeIds, ['b'], 'the start pub left the tour — it IS the depot');
  assert.strictEqual(startPoiId(), 'a');
  assert.ok(isRoleLocked('a') && !isRoleLocked('b'));
  assert.strictEqual(includePub('a'), false, 'role-locked pub cannot rejoin the pool');
  assert.strictEqual(clearStartPoint(), true);
  assert.strictEqual(startPoiId(), null);
  assert.strictEqual(includePub('a'), true, 'removing the role returns it to the pool');
});
ok('one pub, one role: start and dinner refuse each other', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }];
  setDinner('a', null);
  assert.strictEqual(setStartPoint(0, 0, 'a'), false, 'the dinner pub cannot become the start');
  assert.strictEqual(state.startPoint, null);
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }];
  setStartPoint(0, 0, 'a');
  assert.strictEqual(setDinner('a', null), false, 'the start pub cannot become dinner');
  assert.strictEqual(state.dinner, null);
});
ok('a starred pub serves via its role; the star survives and protects it again', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }];
  state.starredIds = ['a'];
  setDinner('a', null); // the star does not block the role change
  assert.deepStrictEqual(state.routeIds, ['a'], 'starred pub serves as dinner via its role');
  assert.ok(state.starredIds.includes('a'), 'the star survives the role change');
  removeDinner();
  assert.ok(state.starredIds.includes('a'));
  assert.strictEqual(excludePub('a'), false, 'back in the pool, but the star protects it');
});
ok('setDinner keeps time settings across re-placing; start plan patches partially', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  setDinner('a', null);
  state.dinner.timeMode = 'range';
  state.dinner.targetTime = '20:00';
  state.dinner.rangeStart = '19:30';
  state.dinner.rangeEnd = '22:00';
  setDinner('b', null); // re-place the spot: time/dwell settings survive
  assert.strictEqual(state.dinner.timeMode, 'range');
  assert.strictEqual(state.dinner.targetTime, '20:00');
  assert.strictEqual(state.dinner.rangeStart, '19:30');
  assert.strictEqual(state.dinner.rangeEnd, '22:00');
  setStartPlan({ targetTime: '18:00', dwell: 30 });
  assert.deepStrictEqual(state.startPlan, { targetTime: '18:00', dwell: 30 });
  setStartPlan({ dwell: 0 });
  assert.strictEqual(state.startPlan.targetTime, '18:00', 'patches are partial');
  assert.strictEqual(state.startPlan.dwell, 0);
});
ok('setEndTime: valid HH:MM kept, garbage → null (midnight default), no stale flag', () => {
  clearAll();
  state.routeSolved = true;
  setEndTime('23:30');
  assert.strictEqual(state.endTime, '23:30');
  setEndTime('noon');
  assert.strictEqual(state.endTime, null);
  setEndTime('');
  assert.strictEqual(state.endTime, null);
  assert.strictEqual(state.routeSolved, true, 'time edits never mark the tour stale');
});

console.log('map.js: v0.4.3 pub popup role buttons (▶️ start / 🍽️ dinner)');

const POPUP_PUB = { id: 'pp', lat: 51.5, lng: -0.1, name: 'The Popup', amenity: 'public_house' };

ok('popup markup carries the ▶️/🍽️ role buttons', () => {
  const html = pubPopupHtml(POPUP_PUB, {});
  assert.match(html, /data-role="start"[^>]*>▶️<\/button>/);
  assert.match(html, /data-role="dinner"[^>]*>🍽️<\/button>/);
  assert.ok(!html.includes('is-active'), 'no role held → no active button');
  assert.ok(html.includes('The Popup'), 'the pub name leads the popup');
});

ok('popup markup reflects held roles: active + acts as clear', () => {
  const html = pubPopupHtml(POPUP_PUB, { isStart: true, isDinner: true });
  const startBtn = html.match(/<button[^>]*data-role="start"[^>]*>/)[0];
  const dinnerBtn = html.match(/<button[^>]*data-role="dinner"[^>]*>/)[0];
  assert.ok(startBtn.includes('is-active') && startBtn.includes('aria-pressed="true"'));
  assert.ok(dinnerBtn.includes('is-active') && dinnerBtn.includes('aria-pressed="true"'));
  assert.ok(startBtn.includes('Clear start point'), 'held role → the button clears it');
});

ok('popup role path == list-picker path: set start from the pub id, toggle off', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 51.5, lng: -0.1 }, { id: 'b', lat: 51.51, lng: -0.1 }];
  state.routeIds = ['a', 'b'];
  state.routeSolved = true;
  const a = state.pois[0];
  // The popup button (app.js popupRoleAction) calls exactly this — the same
  // invocation the #start-poi list picker makes.
  assert.strictEqual(setStartPoint(a.lat, a.lng, a.id), true);
  assert.strictEqual(startPoiId(), 'a');
  assert.deepStrictEqual(state.routeIds, ['b'], 'pool exclusion, same as the picker');
  assert.strictEqual(state.routeSolved, false, 'the tour went stale, same as the picker');
  // Held role: the popup takes the clear branch (toggle off).
  assert.strictEqual(clearStartPoint(), true);
  assert.strictEqual(startPoiId(), null);
  assert.ok(!isRoleLocked('a'), 'removing the role returns the pub to the pool');
});

ok('popup 🍽️ on the start pub is refused; 🍽️ on the dinner pub toggles off', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  setStartPoint(0, 0, 'a');
  // popupRoleAction's dinner branch: setDinner(pub.id, null) — refused by the
  // one-pub-one-role guard, dinner untouched.
  assert.strictEqual(setDinner('a', null), false);
  assert.strictEqual(state.dinner, null);
  assert.strictEqual(setDinner('b', null), true);
  assert.ok(isDinnerStopId('b'));
  // Held role: the popup takes the clear branch.
  assert.strictEqual(removeDinner(), true);
  assert.strictEqual(state.dinner, null);
  assert.ok(!isRoleLocked('b'), 'the dinner pub returns to the pool');
});

ok('starred pub set from the popup keeps its star (v0.4.1 locked)', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }];
  toggleStar('a');
  assert.strictEqual(setStartPoint(0, 0, 'a'), true, 'the star does not block the role');
  assert.ok(state.starredIds.includes('a'), 'the star survives the role change');
  assert.strictEqual(startPoiId(), 'a', 'the pub serves via its role');
});

ok('popup markup carries the ☆/★ star button (v0.4.5)', () => {
  const html = pubPopupHtml(POPUP_PUB, {});
  const starBtn = html.match(/<button[^>]*data-role="star"[^>]*>[^<]*<\/button>/)[0];
  assert.ok(starBtn.includes('☆'), 'unstarred → outline star');
  assert.ok(starBtn.includes('Star as must-visit'), 'aria/title name the action');
  assert.ok(!starBtn.includes('is-active'));
  assert.ok(
    html.indexOf('data-role="start"') < html.indexOf('data-role="dinner"')
      && html.indexOf('data-role="dinner"') < html.indexOf('data-role="star"'),
    'the star is the third button in the row');
});

ok('popup star button reflects the starred state', () => {
  const html = pubPopupHtml(POPUP_PUB, { isStarred: true });
  const starBtn = html.match(/<button[^>]*data-role="star"[^>]*>[^<]*<\/button>/)[0];
  assert.ok(starBtn.includes('★') && starBtn.includes('is-active') && starBtn.includes('aria-pressed="true"'));
  assert.ok(starBtn.includes('Unstar'), 'held star → the button un-stars');
});

ok('popup markup: feature off → byte-identical, no ratings slots', () => {
  const html = pubPopupHtml(POPUP_PUB, {});
  assert.ok(!html.includes('data-gratings'), 'no ratings slot when the feature is off');
  assert.ok(!html.includes('data-pubname'), 'the name stays plain');
  assert.ok(html.includes('<strong>The Popup</strong>'), 'the plain name is escaped as before');
});

ok('popup markup: ratings slot + name link render when passed (v0.8.0)', () => {
  const html = pubPopupHtml(POPUP_PUB, {
    nameHtml: '<a href="https://maps.google.com/?cid=1" target="_blank" rel="noopener">The Popup</a>',
    ratingsHtml: '<span class="g-stars">★ 4.3</span><span class="g-attr" translate="no">Google Maps</span>',
  });
  assert.match(html, /<strong data-pubname><a href="https:\/\/maps\.google\.com\/\?cid=1"/,
    'the name becomes a Maps link, marked for in-place refresh');
  assert.ok(html.includes('<span class="popup-ratings" data-gratings>'),
    'the ratings slot is present and addressable');
  assert.ok(html.includes('translate="no"'), 'the credit is never translated');
  // The slot sits before the role buttons (name → ratings → buttons).
  assert.ok(html.indexOf('data-gratings') < html.indexOf('popup-roles'));
});

ok('popup markup: an empty ratingsHtml still opens the slot (pending entry)', () => {
  const html = pubPopupHtml(POPUP_PUB, { ratingsHtml: '' });
  assert.ok(html.includes('data-gratings></span>'),
    'the slot renders empty and popupopen fills it in place');
});

ok('popup star toggle == list star toggle; the star survives a role set after it', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  state.routeSolved = true;
  // popupRoleAction's star branch calls exactly toggleStar(id) — the same
  // invocation the list's star button dispatches ('toggle-star' in app.js).
  toggleStar('a');
  assert.deepStrictEqual(state.starredIds, ['a']);
  assert.strictEqual(state.routeSolved, false, 'star toggle marks the tour stale, like the list');
  assert.strictEqual(excludePub('a'), false, 'starred = protected from removal');
  assert.strictEqual(setStartPoint(0, 0, 'a'), true, 'a role set after the star keeps it (v0.4.1)');
  assert.ok(state.starredIds.includes('a'), 'the star survives the role');
  assert.strictEqual(startPoiId(), 'a');
  toggleStar('a');
  assert.deepStrictEqual(state.starredIds, [], 'un-star via the popup path');
  clearStartPoint(); // role off, so exclusion is governed by the star again
  assert.strictEqual(excludePub('a'), true, 'un-starred = removable again');
});

console.log('oncrawl.js: display re-rooting (bug A) + dinner pseudo-stop');
ok('routeOrderFrom re-roots numbering at the selected pub, display only', () => {
  const rem = [
    { id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 0, lng: 1 }, { id: 'c', lat: 0, lng: 2 },
  ];
  assert.deepStrictEqual(routeOrderFrom(rem, 'c').map((p) => p.id), ['c', 'a', 'b'],
    'selected becomes stop 1, earlier stops wrap to the end');
  assert.deepStrictEqual(routeOrderFrom(rem, 'a').map((p) => p.id), ['a', 'b', 'c'],
    'head selection is a no-op');
  assert.deepStrictEqual(routeOrderFrom(rem, null).map((p) => p.id), ['a', 'b', 'c'],
    'no selection: unchanged');
  assert.deepStrictEqual(routeOrderFrom(rem, 'zzz').map((p) => p.id), ['a', 'b', 'c'],
    'not in the remaining route: unchanged');
  assert.strictEqual(rem.length, 3, 'input must not be mutated');
});
ok('hand-picked dinner point rides the route as a pseudo-stop', () => {
  const st = {
    pois: [{ id: 'a', lat: 51.5, lng: -0.1 }],
    routeIds: ['@dinner', 'a'],
    dinner: { poiId: null, point: { lat: 51.51, lng: -0.11 } },
    visitedIds: [], skippedIds: [], visitLog: [],
  };
  const vm = computeOncrawl(st);
  assert.strictEqual(vm.totalCount, 2);
  assert.strictEqual(vm.nextHop.id, '@dinner');
  assert.strictEqual(vm.nextHop.name, 'Dinner (map point)');
});

console.log('geo.js: clock helpers');
ok('formatClock / parseClock round-trip, incl. past-midnight wrap', () => {
  assert.strictEqual(formatClock(0), '00:00');
  assert.strictEqual(formatClock(19 * 60 + 5), '19:05');
  assert.strictEqual(formatClock(1450), '00:10', 'wraps past midnight');
  assert.strictEqual(formatClock(-10), '23:50');
  assert.strictEqual(formatClock(null), '—');
  assert.strictEqual(parseClock('19:05'), 19 * 60 + 5);
  assert.strictEqual(parseClock('7:05'), 7 * 60 + 5);
  assert.strictEqual(parseClock('24:00'), null);
  assert.strictEqual(parseClock('noon'), null);
  assert.strictEqual(parseClock(null), null);
});
ok('wrapPastMidnight: a bound behind the anchor reads as the NEXT day', () => {
  assert.strictEqual(wrapPastMidnight(23 * 60, 60), 60 + 1440, '01:00 after a 23:00 start → next day');
  assert.strictEqual(wrapPastMidnight(23 * 60, 23 * 60 + 30), 23 * 60 + 30, 'a same-day bound stays');
  assert.strictEqual(wrapPastMidnight(1200, 1200), 1200, 'equal → equal (the caller reads zero budget)');
});
ok('geoHref: lat-FIRST geo: URI with an encoded named destination', () => {
  // Latitude FIRST — the opposite of the OSRM matrix's lon,lat. Base geo:lat,lng
  // (iOS + Android) plus ?q=lat,lng(name) so Android Google Maps gets a label.
  assert.strictEqual(
    geoHref(51.5, -0.1, 'The Red Lion'),
    'geo:51.5,-0.1?q=51.5,-0.1(The%20Red%20Lion)',
    'spaces → %20 in the label'
  );
  // The label is URL-encoded so the href stays valid whatever the name holds.
  assert.strictEqual(
    geoHref(1, 2, 'Dog & Parrot'),
    'geo:1,2?q=1,2(Dog%20%26%20Parrot)',
    'ampersand → %26'
  );
  assert.strictEqual(
    geoHref(1, 2, 'The (Old) Bell'),
    'geo:1,2?q=1,2(The%20%28Old%29%20Bell)',
    'parentheses inside the name are escaped so the q=(...) wrapper stays valid'
  );
  // No finite coords → null, so the caller omits the link rather than a broken href.
  assert.strictEqual(geoHref(null, 2, 'x'), null);
  assert.strictEqual(geoHref(1, NaN, 'x'), null);
  assert.strictEqual(geoHref(undefined, undefined, 'x'), null);
  // Missing name → empty label, still a valid href.
  assert.strictEqual(geoHref(1, 2, null), 'geo:1,2?q=1,2()');
});

console.log('route.js: simulateRoute — the v0.4.2 budget bound');
ok('lastDepartMin is the finish-by bound; endMin keeps the untimed walk home', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0.01, lng: 0 }, { lat: 0.02, lng: 0 }];
  const m = [ // seconds: 10-min legs out, a 30-min walk home
    [0, 600, 0],
    [0, 0, 600],
    [1800, 0, 0],
  ];
  const sim = simulateRoute(nodes, [0, 1, 2], { matrix: m, dwellPerStop: 0, startMinutes: 0 });
  assert.strictEqual(sim.lastDepartMin, 20, 'arrive at the last pub at 20, no dwell → leave at 20');
  assert.strictEqual(sim.endMin, 50, 'the walk home is still displayed (back at the depot)');
  const dwelled = simulateRoute(nodes, [0, 1, 2], { matrix: m, dwellPerStop: 15, startMinutes: 0 });
  assert.strictEqual(dwelled.lastDepartMin, 50, 'each stop\'s dwell counts before departing it');
});

console.log('route.js: planTour — the v0.4.2 orienteering planner');

// Synthetic cost matrix (minutes → seconds) using an ARRIVAL-COST model:
// arriving at a stop costs a fixed amount no matter where you come from,
// m[i][j] = costs[j-1] for every i≠j. So a tour's travel time = the SUM of its
// stops' costs, independent of ordering — which makes greedy insertion's
// "least extra time" exactly "cheapest pub first", and the count-vs-brute-force
// check meaningful (with candidate→candidate = 0 every stop after the first
// would be free and everything would fit). m[j][0] = homeMin is the return leg:
// huge in most tests, to prove the budget check EXCLUDES the untimed walk home
// (v0.4.2: the finish-by applies to departing the LAST pub).
function costMatrix(count, costs, homeMin) {
  const n = count + 1;
  const m = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let j = 1; j < n; j++) {
    for (let i = 0; i < n; i++) {
      if (i === j) continue;
      m[i][j] = costs[j - 1] * 60; // arriving at j always costs costs[j-1]
    }
    m[j][0] = homeMin * 60; // return to depot (untimed by the budget)
  }
  return m;
}
const lineNodes = (count) => [
  { lat: 0, lng: 0 },
  ...Array.from({ length: count }, (_, i) => ({ lat: 0.01 * (i + 1), lng: 0 })),
];

// Brute force: the largest candidate subset with SOME ordering whose departure
// from the last stop (arrival + dwell; the return leg untimed) fits the budget.
function bruteMaxCount(m, n, budgetMin, dep, dwell) {
  const perms = (arr) => (arr.length <= 1
    ? [arr]
    : arr.flatMap((x, i) => perms([...arr.slice(0, i), ...arr.slice(i + 1)]).map((p) => [x, ...p])));
  let best = 0;
  const cands = [];
  for (let i = 1; i < n; i++) cands.push(i);
  for (let mask = 0; mask < (1 << cands.length); mask++) {
    const subset = cands.filter((_, i) => mask & (1 << i));
    if (subset.length <= best) continue;
    for (const p of perms(subset)) {
      const order = [0, ...p];
      let t = dep;
      for (let i = 1; i < order.length; i++) {
        t += m[order[i - 1]][order[i]] / 60;
        t += dwell; // the dwell counts AFTER arriving — including the last stop
      }
      if (t <= budgetMin + 1e-9) { best = subset.length; break; }
    }
  }
  return best;
}

ok('maximises the pub count vs brute force (5 candidates)', () => {
  const m = costMatrix(5, [10, 20, 30, 40, 50], 999); // 999-min returns must NOT count
  const nodes = lineNodes(5);
  const res = planTour(nodes, {
    candidates: [1, 2, 3, 4, 5],
    budget: { departureMin: 0, endMin: 60 },
    dwellPerStop: 0,
    durationMatrix: m,
  });
  const brute = bruteMaxCount(m, nodes.length, 60, 0, 0);
  assert.strictEqual(brute, 3, 'the 3 cheapest (10+20+30 = 60) fit exactly');
  assert.strictEqual(res.feasible, true);
  assert.strictEqual(res.included.length - 1, brute, 'count matches brute force');
  assert.deepStrictEqual(res.included.slice(1).sort((a, b) => a - b), [1, 2, 3]);
  assert.deepStrictEqual(res.dropped, [4, 5], 'the rest are reported as dropped');
  assert.strictEqual(res.order[0], 0, 'the depot leads the planned circuit');
});
ok('budget ends at the LAST PUB: the untimed return leg never overruns it', () => {
  const m = costMatrix(3, [10, 20, 30], 999); // 999-min walk home
  const nodes = lineNodes(3);
  // {10,20} departs the last pub at 30 ≤ 30 — FEASIBLE even though the walk
  // home would blow past any sane bound.
  const fit = planTour(nodes, {
    candidates: [1, 2, 3], budget: { departureMin: 0, endMin: 30 },
    dwellPerStop: 0, durationMatrix: m,
  });
  assert.strictEqual(fit.feasible, true);
  assert.deepStrictEqual(fit.included.slice(1).sort((a, b) => a - b), [1, 2]);
  assert.deepStrictEqual(fit.dropped, [3]);
  // The LAST pub's dwell counts: with 5 min dwell, {10,20} departs at 40 > 30.
  const dwelled = planTour(nodes, {
    candidates: [1, 2, 3], budget: { departureMin: 0, endMin: 30 },
    dwellPerStop: 5, durationMatrix: m,
  });
  assert.deepStrictEqual(dwelled.included.slice(1).sort((a, b) => a - b), [1],
    'last-pub dwell included in the budget check');
});
ok('mandatory nodes are always in; non-candidates never are', () => {
  const m = costMatrix(3, [10, 20, 30], 999);
  const nodes = lineNodes(3);
  const res = planTour(nodes, {
    mandatory: [3], candidates: [1, 2, 3], // 3 is mandatory AND listed: forced in
    budget: { departureMin: 0, endMin: 40 }, dwellPerStop: 0, durationMatrix: m,
  });
  assert.ok(res.included.includes(3), 'the mandatory (starred) node is in the tour');
  // Budget 40: mandatory 30 + the cheapest other (10) = 40 fits exactly.
  assert.deepStrictEqual(res.included.slice(1).sort((a, b) => a - b), [1, 3]);
  assert.deepStrictEqual(res.dropped, [2]);
});
ok('dinner window mode 1: a candidate rescues a LATE direct arrival', () => {
  // depot→dinner direct = 200 min — LATE for the [120,150] window. Via the
  // candidate: 60 + 70 = 130 — inside. Insertions that reduce the violation
  // are allowed, so the planner uses the candidate to fix the window.
  const m = [
    [0, 200 * 60, 60 * 60],
    [0, 0, 0],
    [0, 70 * 60, 0],
  ];
  const nodes = lineNodes(2);
  const win = { dinnerIndex: 1, earliestMin: 120, latestMin: 150, departureMin: 0, dwellPerStop: 20, matrix: m };
  const res = planTour(nodes, {
    candidates: [2],
    budget: { departureMin: 0, endMin: 400 },
    dwellPerStop: 20, dwellDinner: 90,
    window: win,
    durationMatrix: m,
  });
  assert.strictEqual(res.feasible, true, 'the candidate rescues the window');
  assert.deepStrictEqual(res.order, [0, 2, 1], 'dinner reached via the candidate');
  assert.deepStrictEqual(res.dropped, []);
});
ok('dinner window mode 2: the tour lands the arrival inside the range', () => {
  // Range [100,200]: a direct 150-min arrival is inside — no candidates needed.
  const m1 = [[0, 150 * 60], [0, 0]];
  const nodes1 = lineNodes(1);
  const win1 = { dinnerIndex: 1, earliestMin: 100, latestMin: 200, departureMin: 0, dwellPerStop: 20, matrix: m1 };
  const direct = planTour(nodes1, {
    candidates: [], budget: { departureMin: 0, endMin: 400 },
    dwellPerStop: 20, dwellDinner: 90, window: win1, durationMatrix: m1,
  });
  assert.strictEqual(direct.feasible, true);
  assert.deepStrictEqual(direct.order, [0, 1]);
  // Range [160,200]: the direct 150 arrival is EARLY — a candidate that
  // delays dinner into the range (50 + 120 = 170) rescues it.
  const m2 = [
    [0, 150 * 60, 50 * 60],
    [0, 0, 0],
    [0, 120 * 60, 0],
  ];
  const nodes2 = lineNodes(2);
  const win2 = { dinnerIndex: 1, earliestMin: 160, latestMin: 200, departureMin: 0, dwellPerStop: 20, matrix: m2 };
  const delayed = planTour(nodes2, {
    candidates: [2], budget: { departureMin: 0, endMin: 400 },
    dwellPerStop: 20, dwellDinner: 90, window: win2, durationMatrix: m2,
  });
  assert.strictEqual(delayed.feasible, true, 'the candidate delays dinner into the range');
  assert.deepStrictEqual(delayed.order, [0, 2, 1]);
});
ok('a reserved dinner is forced in even with NO window (v0.4.2)', () => {
  // Node 2 is the dinner reservation (no window). It costs MORE than the
  // other candidates — without the reservation rule the planner would drop it.
  const m = costMatrix(3, [10, 30, 20], 999);
  const nodes = lineNodes(3);
  // Budget 40: the core (dinner 30) fits; the cheapest other pub (10) joins it
  // exactly; the dearer node 3 (20) would overrun and is dropped.
  const res = planTour(nodes, {
    candidates: [1, 2, 3], dinnerIndex: 2,
    budget: { departureMin: 0, endMin: 40 },
    dwellPerStop: 0, dwellDinner: 0, durationMatrix: m,
  });
  assert.strictEqual(res.feasible, true);
  assert.ok(res.included.includes(2), 'the reserved dinner is in the tour');
  assert.deepStrictEqual(res.included.slice(1).sort((a, b) => a - b), [1, 2]);
  assert.deepStrictEqual(res.dropped, [3]);
  // Control: with no reservation named, the dearer pub IS dropped — the test
  // above proves node 2 survived BECAUSE it is the reserved dinner.
  const free = planTour(nodes, {
    candidates: [1, 2, 3],
    budget: { departureMin: 0, endMin: 40 },
    dwellPerStop: 0, dwellDinner: 0, durationMatrix: m,
  });
  assert.ok(!free.included.includes(2), 'without the reservation the dearer pub is dropped');
});
ok('the dinner dwell is charged with no window (budget honesty)', () => {
  // One pub, the reserved dinner: 50-min walk + 60-min dinner dwell = 110 >
  // the 100-min budget → mandatory-overflow (the core alone overruns).
  const m = costMatrix(1, [50], 999);
  const nodes = lineNodes(1);
  const over = planTour(nodes, {
    candidates: [1], dinnerIndex: 1,
    budget: { departureMin: 0, endMin: 100 },
    dwellPerStop: 0, dwellDinner: 60, durationMatrix: m,
  });
  assert.strictEqual(over.reason, 'mandatory-overflow');
  assert.strictEqual(over.feasible, false);
  // Control: without naming the dinner node its 60-min dwell is unknown and
  // the 50-min tour fits — proving the overflow came from dwellDinner, not travel.
  const fits = planTour(nodes, {
    candidates: [1],
    budget: { departureMin: 0, endMin: 100 },
    dwellPerStop: 0, dwellDinner: 60, durationMatrix: m,
  });
  assert.strictEqual(fits.feasible, true);
});
ok('mandatory (starred) nodes are never dropped — they fit or the plan is INFEASIBLE (v0.4.8 item 2)', () => {
  // Node 2 is the "starred pub" (30-min leg), node 1 the cheap one (10-min).
  const m = costMatrix(2, [10, 30], 999);
  const nodes = lineNodes(2);
  // Budget 40: depot → 1 → 2 = 10 + 30 = 40 exactly — both in.
  const res = planTour(nodes, {
    candidates: [1, 2], mandatory: [2],
    budget: { departureMin: 0, endMin: 40 },
    dwellPerStop: 0, durationMatrix: m,
  });
  assert.strictEqual(res.feasible, true);
  assert.ok(res.included.includes(2), 'the starred node is in the tour');
  // Budget 20: the starred core alone (30) overruns → INFEASIBLE, never
  // "drop the star and plan something else".
  const over = planTour(nodes, {
    candidates: [1, 2], mandatory: [2],
    budget: { departureMin: 0, endMin: 20 },
    dwellPerStop: 0, durationMatrix: m,
  });
  assert.strictEqual(over.reason, 'mandatory-overflow');
  assert.strictEqual(over.feasible, false);
});
ok('INFEASIBLE reasons: no-time, mandatory-overflow, window', () => {
  // node 2 costs 30 (the "starred pub") so the core alone overruns a 20-min budget.
  const m = costMatrix(2, [10, 30], 999);
  const nodes = lineNodes(2);
  // end == start → zero budget; end before start → no time at all.
  const zero = planTour(nodes, { candidates: [1, 2], budget: { departureMin: 600, endMin: 600 }, durationMatrix: m });
  assert.strictEqual(zero.reason, 'no-time');
  assert.strictEqual(zero.feasible, false);
  const backwards = planTour(nodes, { candidates: [1], budget: { departureMin: 600, endMin: 500 }, durationMatrix: m });
  assert.strictEqual(backwards.reason, 'no-time');
  // The mandatory core alone overruns: the 30-min starred pub vs a 20-min budget.
  const over = planTour(nodes, {
    mandatory: [2], candidates: [1], budget: { departureMin: 0, endMin: 20 },
    dwellPerStop: 0, durationMatrix: m,
  });
  assert.strictEqual(over.reason, 'mandatory-overflow');
  assert.strictEqual(over.feasible, false);
  assert.deepStrictEqual(over.dropped, [1], 'nothing fits — all candidates dropped');
  // The window is unmeetable: dinner 200 min away, window [120,150], no candidates.
  const mw = [[0, 200 * 60], [0, 0]];
  const nw = lineNodes(1);
  const ww = { dinnerIndex: 1, earliestMin: 120, latestMin: 150, departureMin: 0, dwellPerStop: 20, matrix: mw };
  const late = planTour(nw, {
    candidates: [], budget: { departureMin: 0, endMin: 400 },
    dwellPerStop: 20, dwellDinner: 90, window: ww, durationMatrix: mw,
  });
  assert.strictEqual(late.reason, 'window');
  assert.strictEqual(late.feasible, false);
  assert.strictEqual(late.violation, 50, 'the best tour is 50 min LATE');
});
ok('v0.4.13: a window-repair insertion that overruns the budget is UNDONE, never returned feasible', () => {
  // Nodes: 0=depot, 1=dinner, 2=starred (mandatory), 3=candidate. The core
  // [0,2,1] arrives at dinner at 25 — EARLY for the [50,60] window (violation
  // 25) — and departs the last pub at 35, inside the 60-min budget. Inserting
  // the candidate at slot 2 costs 55 pre-repair (within budget) and drops the
  // violation to 5, but repairTour then finds [0,3,2,1]: window-feasible
  // (arrival 55) YET tourEnd 65 > 60. The budget is hard: the insertion must
  // be undone and the candidate reported dropped — never returned as feasible.
  const min = {
    0: { 0: 0, 1: 20, 2: 5, 3: 15 },
    1: { 0: 10, 1: 0, 2: 200, 3: 50 },
    2: { 0: 200, 1: 10, 2: 0, 3: 8 },
    3: { 0: 30, 1: 12, 2: 10, 3: 0 },
  };
  const matrixSec = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => min[i][j] * 60));
  const nodes = [
    { id: 'D', name: 'Depot', lat: 52.8, lng: 0.8 },
    { id: 'd', name: 'Dinner', lat: 52.9, lng: 0.9 },
    { id: 'S', name: 'Starred', lat: 52.81, lng: 0.81 },
    { id: 'A', name: 'Candidate', lat: 52.91, lng: 0.91 },
  ];
  const res = planTour(nodes, {
    mandatory: [2],
    candidates: [3],
    dinnerIndex: 1,
    budget: { departureMin: 0, endMin: 60 },
    dwellPerStop: 10,
    dwellDinner: 10,
    window: { dinnerIndex: 1, earliestMin: 50, latestMin: 60, departureMin: 0, dwellPerStop: 10, matrix: matrixSec },
    durationMatrix: matrixSec,
  });
  // The invariant first: a FEASIBLE result must never depart the last pub late.
  const tourEnd = (order) => {
    let t = 0;
    for (let i = 1; i < order.length; i++) {
      t += min[order[i - 1]][order[i]] + 10; // every dwell is 10 here
    }
    return t;
  };
  if (res.feasible) {
    assert.ok(tourEnd(res.order) <= 60 + 1e-9,
      `feasible tour must respect the budget (tourEnd ${tourEnd(res.order)} > 60)`);
  }
  assert.strictEqual(res.feasible, false, 'no ordering lands the window inside the budget');
  assert.strictEqual(res.reason, 'window');
  assert.strictEqual(res.violation, 25, 'the undone attempt is gone — the core\'s 25-min-early arrival stands');
  assert.deepStrictEqual(res.dropped, [3], 'the over-budget rescue is dropped, not kept');
  assert.ok(res.order.includes(1) && res.order.includes(2),
    'the mandatory core (dinner + starred) survives the undo');
});
ok('tie-break: equal counts are broken by least total travel time', () => {
  const m = costMatrix(3, [10, 20, 30], 999);
  const nodes = lineNodes(3);
  // Budget 40 fits {10,30} (40) AND {10,20} (30) — equal counts, different
  // travel. The planner must prefer the cheaper {10,20}.
  const res = planTour(nodes, {
    candidates: [1, 2, 3], budget: { departureMin: 0, endMin: 40 },
    dwellPerStop: 0, durationMatrix: m,
  });
  assert.strictEqual(res.feasible, true);
  assert.deepStrictEqual(res.included.slice(1).sort((a, b) => a - b), [1, 2], 'least travel time wins');
  assert.deepStrictEqual(res.dropped, [3]);
});
ok('finish-by behind the start reads as the NEXT DAY (midnight wrap)', () => {
  const m = costMatrix(4, [10, 20, 30, 50], 999);
  const nodes = lineNodes(4);
  const dep = 23 * 60;                       // 23:00 start
  const end = wrapPastMidnight(dep, 40);     // 00:40 → next day = 100 min of budget
  const res = planTour(nodes, {
    candidates: [1, 2, 3, 4], budget: { departureMin: dep, endMin: end },
    dwellPerStop: 0, durationMatrix: m,
  });
  assert.strictEqual(res.feasible, true, 'the wrapped budget is 100 min, not a negative one');
  assert.deepStrictEqual(res.included.slice(1).sort((a, b) => a - b), [1, 2, 3],
    '10+20+30 = 60 ≤ 100, +50 would not fit');
});

console.log('v0.6 item 4: the preference memory in the OP drop choice');

ok('planTour: equal-cost insertion goes to the better-liked pub — tie-break only', () => {
  const m = costMatrix(3, [10, 10, 10], 999); // every arrival costs 10 min
  const nodes = lineNodes(3);
  const base = {
    candidates: [1, 2], budget: { departureMin: 0, endMin: 40 },
    dwellPerStop: 30, durationMatrix: m, // 10 + 30 dwell = 40: exactly ONE fits
  };
  // No memory: the first candidate wins the tie (the old behaviour).
  const none = planTour(nodes, base);
  assert.deepStrictEqual(none.included.slice(1), [1]);
  assert.deepStrictEqual(none.dropped, [2]);
  // Node 2 better-liked → it takes the slot, node 1 drops.
  const liked = planTour(nodes, { ...base, prefScores: [0, 0, 1] });
  assert.deepStrictEqual(liked.included.slice(1), [2], 'the better-liked pub wins the equal-cost slot');
  assert.deepStrictEqual(liked.dropped, [1]);
  // The objective never moves: same count, same feasibility.
  assert.strictEqual(liked.included.length, none.included.length);
  assert.strictEqual(liked.feasible, none.feasible);
  // Garbage scores fail neutral — the old behaviour stands.
  const junk = planTour(nodes, { ...base, prefScores: [0, 'x', null] });
  assert.deepStrictEqual(junk.included.slice(1), [1], 'garbage → neutral → first-found wins');
});

ok('planTour: the drop list is sorted best-first — the liked drop leads', () => {
  const m = costMatrix(4, [10, 10, 10, 10], 999);
  const nodes = lineNodes(4);
  // Budget fits exactly ONE pub (10 + 30 dwell = 40 ≤ 40 < 80). Candidates
  // A(+0.5), B(-0.5), C(0): A wins the tie; the drops sort C(0) ABOVE B(-0.5)
  // — best-first, not candidate order.
  const res = planTour(nodes, {
    candidates: [1, 2, 3], budget: { departureMin: 0, endMin: 40 },
    dwellPerStop: 30, durationMatrix: m, prefScores: [0, 0.5, -0.5, 0],
  });
  assert.deepStrictEqual(res.included.slice(1), [1], 'A (best-liked) takes the slot');
  assert.deepStrictEqual(res.dropped, [3, 2], 'C (0) above B (-0.5) — the liked drop leads');
});

console.log('store.js: v0.4.2 migration (pre-OP state)');
ok('pre-OP saves load: exclusions/endTime default, curated routeIds stay usable', () => {
  const out = migratePersisted({
    routeIds: ['a', 'b'],
    pois: [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }],
  });
  assert.deepStrictEqual(out.excludedIds, []);
  assert.strictEqual(out.endTime, null, 'missing endTime → the midnight default');
  assert.deepStrictEqual(out.routeIds, ['a', 'b'], 'a pre-first-plan route stays usable');
  const g = migratePersisted({ routeIds: [], excludedIds: 'garbage', endTime: 'noon' });
  assert.deepStrictEqual(g.excludedIds, []);
  assert.strictEqual(g.endTime, null);
  const kept = migratePersisted({ routeIds: [], excludedIds: ['a', 5, '', null], endTime: '23:30' });
  assert.deepStrictEqual(kept.excludedIds, ['a'], 'garbage entries are dropped');
  assert.strictEqual(kept.endTime, '23:30');
});

console.log('oncrawl.js: dinner slack + the planned tour (v0.4.2)');
ok('dinnerSlack: late / too early / on-track, with the slack amount', () => {
  assert.deepStrictEqual(dinnerSlack(218, 180, 210), { status: 'late', minutes: 8 }, '8 min past the reservation');
  assert.deepStrictEqual(dinnerSlack(170, 180, 210), { status: 'early', minutes: 10 }, '10 min before the window opens');
  assert.deepStrictEqual(dinnerSlack(195, 180, 210), { status: 'on', minutes: 15 }, 'on track, 15 min to spare');
  assert.deepStrictEqual(dinnerSlack(210, 180, 210), { status: 'on', minutes: 0 }, 'right at the bound: on track, no slack');
});
ok('on-crawl reads a planned tour: head is next, Go next re-fronts, pubs only count', () => {
  clearAll();
  state.pois = [{ id: 'a', lat: 51.5, lng: -0.1 }, { id: 'b', lat: 51.51, lng: -0.1 }, { id: 'c', lat: 51.52, lng: -0.1 }];
  state.routeIds = ['a', 'b', 'c']; // a Plan tour output — the depot is NOT in routeIds
  let vm = computeOncrawl(state);
  assert.strictEqual(vm.nextHop.id, 'a');
  assert.strictEqual(vm.totalCount, 3, 'S/F are endpoints, not stops — only pubs count');
  moveToFront('b'); // "Go next": crawl progression
  assert.deepStrictEqual(state.routeIds, ['b', 'a', 'c']);
  vm = computeOncrawl(state);
  assert.strictEqual(vm.nextHop.id, 'b');
  assert.deepStrictEqual(routeOrderFrom(vm.routePubs, 'c').map((p) => p.id), ['c', 'b', 'a'],
    'display re-rooting works on the planned tour');
});

console.log('\nv0.4.9: stale-message clearing, one dwell source, road-time suggestion, travel timer');

ok('item 1: the Find-pubs status line is re-queried after every plan — no stale verdict', () => {
  const fail = { feasible: false };
  // v0.4.10: the status line never says INFEASIBLE — the verdict lives ONLY at
  // the top of the Tour card; the line just points at the tour card.
  const failMsg = planFindMessage(5, 0, fail);
  assert.ok(!failMsg.includes('INFEASIBLE'), 'no verdict in the status line: ' + failMsg);
  assert.ok(failMsg.includes('needs attention') && failMsg.includes('tour card'), failMsg);
  // A SUCCESS clears it: the same pub count now reads "tour planned", never the old pointer.
  const msg = planFindMessage(5, 4, { feasible: true });
  assert.ok(!msg.includes('needs attention'), 'success clears the stale pointer: ' + msg);
  assert.ok(msg.includes('tour planned') && msg.includes('4 stops'), msg);
  // No pubs → the lookup hint, never a plan verdict.
  assert.ok(planFindMessage(0, 0, fail).includes('No pubs found'));
  // Never planned (lastPlan null) with pubs → the success-path text.
  assert.ok(planFindMessage(3, 2, null).includes('tour planned'));
});

ok('item 2: the check-in countdown reads state.dwellPerStop — one dwell source', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  st.checkIn = { id: 'a', at: t0 };
  st.dwellPerStop = 20;
  st.crawlSettings.stayAlarmMin = 5;
  const t = stayTimerText(st, t0 + 5 * 60000); // 5 min in
  assert.ok(t.txt.includes('5:00'), 'elapsed 5:00: ' + t.txt);
  assert.ok(t.txt.includes('15:00 left of 20 min'), 'counts down from dwellPerStop: ' + t.txt);
  assert.strictEqual(t.alarm, false, '15 min left is past the 5-min alarm');
  // dwellPerStop is THE source: change it and the countdown follows (crawlSettings.dwellMin is gone).
  st.dwellPerStop = 45;
  assert.ok(stayTimerText(st, t0 + 5 * 60000).txt.includes('40:00 left of 45 min'), 'follows dwellPerStop');
  // At the alarm threshold (<= stayAlarmMin left) → alarm.
  st.dwellPerStop = 20;
  assert.strictEqual(stayTimerText(st, t0 + 16 * 60000).alarm, true, 'alarm with 4 min left');
  // 0 dwell → elapsed only, no countdown, no alarm.
  st.dwellPerStop = 0;
  const z = stayTimerText(st, t0 + 5 * 60000);
  assert.strictEqual(z.alarm, false);
  assert.ok(z.txt.startsWith('In 5:00') && !z.txt.includes('left of'), 'no countdown at 0 dwell: ' + z.txt);
});

console.log('\nv0.5 item b: whole-crawl elapsed + the large per-stop timer');
ok('crawlStart stamps crawlStartedAt — the persisted elapsed source', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  assert.strictEqual(st.crawlStartedAt, undefined, 'not started yet');
  assert.strictEqual(crawlStart(st, 'a', t0), true);
  assert.strictEqual(st.crawlStartedAt, t0, 'Start stamps the elapsed clock');
  // A second press (wrong phase) must NOT re-base the clock.
  assert.strictEqual(crawlStart(st, 'a', t0 + 999), false);
  assert.strictEqual(st.crawlStartedAt, t0, 'the clock is not re-based');
});
ok('crawlElapsedText: derives from the persisted stamp, never an in-memory counter', () => {
  const t0 = 1_000_000;
  const e = crawlElapsedText({ crawlStartedAt: t0 }, t0 + 2 * 3600000 + 5 * 60000);
  assert.strictEqual(e.started, true);
  assert.ok(e.txt.includes('2:05'), 'elapsed 2h05m: ' + e.txt);
  // Missing / garbage stamp → hidden, never guessed.
  assert.strictEqual(crawlElapsedText({}, t0).started, false);
  assert.strictEqual(crawlElapsedText({ crawlStartedAt: null }, t0).started, false);
  assert.strictEqual(crawlElapsedText({ crawlStartedAt: 'x' }, t0).started, false);
  // A backwards clock clamps to zero (never negative).
  assert.ok(crawlElapsedText({ crawlStartedAt: t0 }, t0 - 1000).txt.startsWith('0:'));
});
ok('migrateV050: crawlStartedAt derived from the first stay evidence on old saves', () => {
  const t0 = 1_000_000;
  // Mid-crawl with an OPEN stay: the open check-in IS the first check-in
  // (crawlStart checks in at stop 1 immediately).
  const a = migratePersisted({ checkIn: { id: 'a', at: t0 }, visitLog: [] });
  assert.strictEqual(a.crawlStartedAt, t0);
  // Old save with only logged stays: the first logged `in`.
  const b = migratePersisted({ checkIn: null, visitLog: [{ id: 'a', in: t0, out: t0 + 60000 }] });
  assert.strictEqual(b.crawlStartedAt, t0);
  // No crawl evidence yet → null (the elapsed line hides until Start).
  assert.strictEqual(migratePersisted({}).crawlStartedAt, null);
  // A valid saved value stands; garbage is replaced by the derivation.
  assert.strictEqual(migratePersisted({ crawlStartedAt: t0 + 5, checkIn: { id: 'a', at: t0 } }).crawlStartedAt, t0 + 5);
  assert.strictEqual(migratePersisted({ crawlStartedAt: 'x', checkIn: { id: 'a', at: t0 } }).crawlStartedAt, t0);
  // clearAll resets it with the rest of the crawl progress.
  state.crawlStartedAt = t0;
  clearAll();
  assert.strictEqual(state.crawlStartedAt, null);
});

ok('item 3: suggestDrop solves on ROAD TIME when given a durations matrix', () => {
  const pos = { lat: 0, lng: 0 };
  const A = { id: 'A', lat: 0, lng: 0.001 };
  const B = { id: 'B', lat: 0, lng: 0.002 };
  const D = { id: 'D', lat: 0, lng: 0.003 }; // all close by crow (< 0.5 km apart)
  const pubs = [A, B, D];
  // Road: D is the detour — both its legs are an hour; A-B is a minute.
  const dur = [[0, 60, 3600], [60, 0, 3600], [3600, 3600, 0]];
  const res = suggestDrop(pos, pubs, dur);
  assert.strictEqual(res.unit, 'min', 'a durations matrix → road minutes');
  assert.strictEqual(res.pub, D, 'the road detour is D');
  assert.ok(res.cost >= 30, 'D costs ~60 road-minutes to reach, got ' + res.cost);
  // Crow on the SAME geometry sees no meaningful detour — proves the matrix drove this.
  const crow = suggestDrop(pos, pubs);
  assert.strictEqual(crow.unit, 'km');
  assert.ok(crow.cost < 0.5, 'crow sees a tiny detour, got ' + crow.cost);
});

ok('item 3: planFromPosition falls back to crow-driving on garbage duration cells', () => {
  const pos = { lat: 0, lng: 0 };
  const pubs = [{ lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 2, lng: 1 }];
  const road = planFromPosition(pos, pubs, [[0, 600, 600], [600, 0, 600], [600, 600, 0]]);
  assert.strictEqual(road.unit, 'min');
  assert.ok(Number.isFinite(road.length) && road.length > 0, 'road length in minutes');
  const bad = planFromPosition(pos, pubs, pubs.map(() => pubs.map(() => null)));
  assert.strictEqual(bad.unit, 'min');
  assert.ok(Number.isFinite(bad.length) && bad.length > 0, 'garbage cells fall back, not 0/NaN');
});

ok('item 3: computeOncrawl quotes road times when the caller hands a matrix', () => {
  clearAll();
  state.pois = [
    { id: 'A', lat: 0, lng: 0.001 },
    { id: 'B', lat: 0, lng: 0.002 },
    { id: 'D', lat: 0, lng: 0.003 },
  ];
  state.routeIds = ['A', 'B', 'D'];
  // v0.4.11: the suggestion is solved FROM THE CURRENT TOUR POSITION (vm.here),
  // never a GPS fix. Progress past A (visited, no open stay) so the suggestion
  // is not suppressed — pre-Start in degraded mode `here` IS the next hop.
  state.visitedIds = ['A'];
  // durationsFor hands a matrix aligned to the REMAINING stops [B, D].
  const dur = [[0, 3600], [3600, 0]]; // B–D: an hour apart
  const vmDrive = computeOncrawl(state, { durationsFor: () => dur });
  assert.ok(vmDrive.suggestion, 'a suggestion is made on road time');
  assert.strictEqual(vmDrive.suggestion.unit, 'min');
  assert.strictEqual(vmDrive.suggestion.pub.id, 'D', 'D costs the most detour from here');
  // No matrix → crow (km); on this tight geometry the detour is under the floor → null.
  const vmCrow = computeOncrawl(state, {});
  assert.ok(!vmCrow.suggestion || vmCrow.suggestion.unit === 'km', 'crow basis stays km');
});

ok('item 4: the travel-leg timer counts down to the SAME deadline the alarm reads', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  assert.strictEqual(travelTimerText(st, t0), null, 'no check-out yet → no timer');
  // An open stay hides it (you are AT a stop, not travelling).
  st.checkIn = { id: 'a', at: t0 };
  st.travelDue = { toId: 'b', at: t0 + 600000, leftAt: t0, min: 10 };
  assert.strictEqual(travelTimerText(st, t0), null, 'an open stay hides the travel timer');
  // Travel phase: checked out of a, heading to b, 10 min planned. 2 min in.
  st.checkIn = null;
  const t = travelTimerText(st, t0 + 120000);
  assert.ok(t, 'timer present');
  assert.ok(t.txt.includes('left of 10 min'), 'counts down the planned leg: ' + t.txt);
  assert.ok(t.txt.includes('2:00'), 'elapsed since leaving: ' + t.txt);
  assert.strictEqual(t.over, false);
  // Past the deadline → over (exactly when the late alarm fires: at = leftAt + min).
  const over = travelTimerText(st, t0 + 700000);
  assert.strictEqual(over.over, true);
  assert.ok(over.txt.includes('over'));
});

ok('item 4: a legacy travelDue (no leg time) hides the timer but keeps the alarm', () => {
  const st = crawlState();
  st.travelDue = { toId: 'b', at: 2_000_000 }; // v0.4.8 shape: no leftAt/min
  assert.strictEqual(travelTimerText(st, 1_500_000), null, 'no leg time → no timer');
  const vm = { nextHop: { id: 'b' } };
  assert.strictEqual(travelAlarm(st, vm, 2_500_000), true, 'the late alarm fires off `at` alone');
  assert.strictEqual(travelAlarm(st, vm, 1_500_000), false);
});

ok('item 4: measured travel = next.in − prev.out, null when a timestamp is missing', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  const MIN = 60000;
  st.visitLog = [
    { id: 'a', in: t0, out: t0 + 30 * MIN },
    { id: 'b', in: t0 + 45 * MIN, out: t0 + 70 * MIN },
  ];
  assert.strictEqual(travelBetweenLog(st, 'a', 'b'), 15, 'b.in − a.out = 15 min');
  // prev never checked out → no measured travel (never a guess).
  st.visitLog = [{ id: 'a', in: t0 }, { id: 'b', in: t0 + 45 * MIN, out: t0 + 70 * MIN }];
  assert.strictEqual(travelBetweenLog(st, 'a', 'b'), null, 'no check-out at a → null');
  // next never checked in → null.
  st.visitLog = [{ id: 'a', in: t0, out: t0 + 30 * MIN }, { id: 'b' }];
  assert.strictEqual(travelBetweenLog(st, 'a', 'b'), null, 'no check-in at b → null');
  // pair runs backwards → null.
  st.visitLog = [
    { id: 'a', in: t0, out: t0 + 60 * MIN },
    { id: 'b', in: t0 + 30 * MIN, out: t0 + 50 * MIN },
  ];
  assert.strictEqual(travelBetweenLog(st, 'a', 'b'), null, 'backwards pair → null');
  // an open stay at b does NOT block measuring a→b (b.in is what matters).
  st.visitLog = [{ id: 'a', in: t0, out: t0 + 30 * MIN }, { id: 'b', in: t0 + 45 * MIN }];
  assert.strictEqual(travelBetweenLog(st, 'a', 'b'), 15, 'open stay at b still measures a→b');
});

console.log('\nv0.4.11: the crawl machine (start pub is stop 1), TSP planner, OP fallback');

ok('machine: Start → Drinking@1 (no leg) → Hit the Road → Travelling → … → Finish!', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  const MIN = 60000;
  // Fresh crawl: the button is Start.
  assert.strictEqual(st.crawlPhase, 'start');
  assert.deepStrictEqual(crawlButton(st, computeOncrawl(st)), { label: 'Start', action: 'crawl-start' });
  // Start → Drinking@1: the start pub IS stop 1 — the stay opens THERE, stop 1
  // is marked visited, NO travel leg, NO deadline (the first leg arms on
  // "Hit the Road"). No startPoint set → stop 1 is the route's first stop.
  assert.strictEqual(crawlStart(st, 'a', t0), true);
  assert.strictEqual(st.crawlPhase, 'drinking');
  assert.deepStrictEqual(st.checkIn, { id: 'a', at: t0 });
  assert.deepStrictEqual(st.visitedIds, ['a'], 'stop 1 is visited from the first press');
  assert.strictEqual(st.travelDue, null, 'nothing to travel to yet');
  assert.deepStrictEqual(crawlButton(st, computeOncrawl(st)), { label: 'Hit the Road', action: 'crawl-hitroad' });
  // Hit the Road = check-out → Travelling: stay logged (30 min), next leg armed.
  const t2 = t0 + 30 * MIN;
  assert.strictEqual(crawlHitRoad(st, 'b', 15, t2), true);
  assert.strictEqual(st.crawlPhase, 'travelling');
  assert.strictEqual(st.checkIn, null);
  assert.deepStrictEqual(st.visitLog, [{ id: 'a', in: t0, out: t2 }], 'the stay at stop 1 is logged');
  assert.deepStrictEqual(st.travelDue, { toId: 'b', at: t2 + 15 * MIN, leftAt: t2, min: 15 });
  // …and the cycle repeats to the LAST stop.
  const t3 = t2 + 12 * MIN;
  crawlArrive(st, 'b', t3);
  const t4 = t3 + 20 * MIN;
  crawlHitRoad(st, 'c', 25, t4);
  const t5 = t4 + 22 * MIN;
  crawlArrive(st, 'c', t5);
  assert.strictEqual(st.crawlPhase, 'drinking');
  assert.strictEqual(computeOncrawl(st).nextHop, null, 'nothing left to crawl to');
  // Drinking at the LAST stop: Finish! — ONE press, terminal, stay logged.
  assert.deepStrictEqual(crawlButton(st, computeOncrawl(st)), { label: 'Finish!', action: 'crawl-finish' });
  const t6 = t5 + 40 * MIN;
  assert.strictEqual(crawlFinish(st, t6), true);
  assert.strictEqual(st.crawlPhase, 'done');
  assert.strictEqual(st.checkIn, null, 'Finish! closes the last stay (duration logged)');
  assert.deepStrictEqual(st.visitLog, [
    { id: 'a', in: t0, out: t2 },
    { id: 'b', in: t3, out: t4 },
    { id: 'c', in: t5, out: t6 },
  ]);
  assert.strictEqual(crawlButton(st, computeOncrawl(st)), null, 'done is terminal — no button');
  // Nothing moves a finished crawl.
  assert.strictEqual(crawlStart(st, 'a', t6), false);
  assert.strictEqual(crawlArrive(st, 'a', t6), false);
  assert.strictEqual(crawlHitRoad(st, 'a', 10, t6), false);
  assert.strictEqual(crawlFinish(st, t6), false);
});

ok('machine: wrong-phase moves are refused; Start needs a stop 1', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  // Arrived before Start, Hit the Road before Travelling, Finish before any move.
  assert.strictEqual(crawlArrive(st, 'a', t0), false);
  assert.strictEqual(crawlHitRoad(st, 'a', 10, t0), false);
  assert.strictEqual(crawlFinish(st, t0), false);
  assert.strictEqual(st.crawlPhase, 'start', 'nothing moved');
  // Start with no stop to crawl to: refused (the UI shows "Plan a tour first").
  const empty = crawlState();
  empty.routeIds = [];
  assert.strictEqual(crawlStart(empty, null, t0), false);
  assert.strictEqual(empty.crawlPhase, 'start');
  assert.strictEqual(crawlButton(empty, computeOncrawl(empty)), null, 'no route → no button');
});

ok('machine: a map-point start is stop 1 too (the START_ID pseudo-stop)', () => {
  const st = crawlState();
  st.startPoint = { lat: 51.49, lng: -0.11, poiId: null };
  const t0 = 1_000_000;
  assert.strictEqual(crawlStartStopId(st), '@start', 'a map-point start resolves to the pseudo-stop');
  assert.strictEqual(crawlStart(st, '@start', t0), true);
  assert.strictEqual(st.crawlPhase, 'drinking');
  assert.deepStrictEqual(st.checkIn, { id: '@start', at: t0 });
  const vm = computeOncrawl(st);
  assert.strictEqual(vm.startStop.id, '@start');
  assert.strictEqual(vm.stops[0].pub.name, 'Start (map point)');
  assert.strictEqual(vm.stops[0].num, 1, 'the map-point start leads the numbered list');
});

ok('machine: un-visiting stop 1 un-begins the crawl; another open stay returns to Travelling (item 3)', () => {
  const MIN = 60000;
  const t0 = 1_000_000;
  // Stop 1 = the start pub (a POI start, role-locked out of routeIds):
  // un-visiting it while its stay is open UN-BEGINS the crawl — phase 'start',
  // no open stay (otherwise the big button dead-ends).
  const st = crawlState();
  st.startPoint = { lat: 51.5, lng: -0.1, poiId: 'a' };
  st.routeIds = ['b', 'c']; // the start pub is not a route member
  assert.strictEqual(crawlStartStopId(st), 'a');
  crawlStart(st, 'a', t0);
  assert.strictEqual(st.crawlPhase, 'drinking');
  unvisit(st, 'a');
  assert.strictEqual(st.checkIn, null, 'the open stay goes with the un-visit');
  assert.strictEqual(st.crawlPhase, 'start', 'un-beginning: the machine returns to Start');
  assert.deepStrictEqual(st.visitedIds, [], 'stop 1 is not visited any more');
  // A DIFFERENT open stay: un-visiting it returns the machine to Travelling —
  // the stop is the next hop again, so "Arrived" is the way back.
  const st2 = crawlState();
  st2.startPoint = { lat: 51.5, lng: -0.1, poiId: 'a' };
  st2.routeIds = ['b', 'c'];
  crawlStart(st2, 'a', t0);
  crawlHitRoad(st2, 'b', 10, t0 + 30 * MIN);
  crawlArrive(st2, 'b', t0 + 40 * MIN);
  assert.strictEqual(st2.crawlPhase, 'drinking');
  unvisit(st2, 'b');
  assert.strictEqual(st2.checkIn, null);
  assert.strictEqual(st2.crawlPhase, 'travelling', 'the next hop is b again → Arrived is the way back');
  assert.strictEqual(computeOncrawl(st2).nextHop.id, 'b');
});

ok('machine: Travelling with nowhere to go (everything skipped en route) offers Finish!', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  crawlStart(st, 'a', t0);              // Drinking@1
  crawlHitRoad(st, 'b', 10, t0 + 1000); // Travelling → b
  st.skippedIds = ['b', 'c']; // the remaining stops got skipped mid-leg
  const vm = computeOncrawl(st);
  assert.strictEqual(vm.nextHop, null);
  assert.deepStrictEqual(crawlButton(st, vm), { label: 'Finish!', action: 'crawl-finish' });
  assert.strictEqual(crawlFinish(st, t0 + 2000), true, 'ends cleanly — no open stay to close');
  assert.strictEqual(st.crawlPhase, 'done');
  assert.strictEqual(st.checkIn, null);
  assert.strictEqual(st.travelDue, null, 'a finished crawl leaves no deadline to alarm on');
});

ok('machine: persistence across a simulated reload — the phase survives (migrateV0410)', () => {
  // A v0.4.10+ save JSON-round-trips through load(): the phase is left untouched.
  const st = crawlState();
  crawlStart(st, 'a', 1_000_000);        // Drinking@1
  crawlHitRoad(st, 'b', 10, 2_000_000);  // Travelling → b
  crawlArrive(st, 'b', 3_000_000);       // Drinking@2
  const saved = JSON.parse(JSON.stringify(st));
  const back = migratePersisted(saved);
  assert.strictEqual(back.crawlPhase, 'drinking', 'mid-crawl reload lands in Drinking');
  assert.deepStrictEqual(back.checkIn, { id: 'b', at: 3_000_000 });
  // A DONE crawl survives too (legacy saves never had done — only v0.4.10+ does).
  const done = crawlState();
  done.crawlPhase = 'done';
  assert.strictEqual(migratePersisted(JSON.parse(JSON.stringify(done))).crawlPhase, 'done');
  // Legacy (v0.4.8/9) saves WITHOUT crawlPhase: derived from the stay state.
  assert.strictEqual(migratePersisted({ checkIn: { id: 'a', at: 1 }, travelDue: null, visitedIds: ['a'] }).crawlPhase, 'drinking');
  assert.strictEqual(migratePersisted({ checkIn: null, travelDue: { toId: 'b', at: 2 }, visitedIds: ['a'] }).crawlPhase, 'travelling');
  assert.strictEqual(migratePersisted({ checkIn: null, travelDue: null, visitedIds: ['a'] }).crawlPhase, 'travelling');
  assert.strictEqual(migratePersisted({ checkIn: null, travelDue: null, visitedIds: [] }).crawlPhase, 'start');
  // Garbage phase re-derives (never trusted).
  assert.strictEqual(migratePersisted({ crawlPhase: 'banana', checkIn: null, travelDue: null, visitedIds: [] }).crawlPhase, 'start');
});

ok('clearAll resets the machine to Start (and drive/miles/solver with it)', () => {
  state.crawlPhase = 'drinking';
  state.solveBasis = 'crow';
  state.units = 'km';
  state.solver = 'op';
  clearAll();
  assert.strictEqual(state.crawlPhase, 'start');
  assert.strictEqual(state.solveBasis, 'drive');
  assert.strictEqual(state.units, 'mi');
  assert.strictEqual(state.solver, 'tsp', 'the full-tour planner is the default again');
});

// ---- v0.4.11: the TSP full-tour planner, the OP fallback, next-stop gating ----

// A fixed 6-node matrix (depot + 5 stops) so the planner tests are exact.
const TSP_M = [
  [0, 93, 34, 23, 9, 24],
  [51, 0, 8, 98, 63, 70],
  [77, 37, 0, 74, 88, 53],
  [75, 43, 50, 0, 74, 94],
  [98, 48, 35, 79, 0, 27],
  [76, 53, 35, 46, 2, 0],
];
const TSP_NODES = TSP_M.map((_, i) => ({ lat: 0, lng: i }));

console.log('v0.4.11: planFullTour (the TSP mode) and the OP fallback');

ok('TSP feasible: EVERY pool point in the circuit, budget checked at the last-pub departure', () => {
  const plan = planFullTour(TSP_NODES, {
    durationMatrix: TSP_M,
    budget: { departureMin: 0, endMin: 10_000 }, // generous — the tour fits
    dwellPerStop: 20,
  });
  assert.strictEqual(plan.feasible, true);
  assert.strictEqual(plan.reason, null);
  assert.deepStrictEqual(plan.dropped, [], 'TSP never drops a pub');
  assert.strictEqual(plan.order[0], 0, 'the tour leaves the depot');
  assert.deepStrictEqual([...plan.order].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5],
    'every node is in the tour');
  assert.strictEqual(plan.violation, 0, 'no window → no violation');
});

ok('TSP infeasible: a budget the all-points tour cannot beat → reason budget, nothing dropped', () => {
  const plan = planFullTour(TSP_NODES, {
    durationMatrix: TSP_M,
    budget: { departureMin: 0, endMin: 1 }, // 1 minute — nothing fits
    dwellPerStop: 20,
  });
  assert.strictEqual(plan.feasible, false);
  assert.strictEqual(plan.reason, 'budget', 'the OP fallback triggers on this');
  assert.deepStrictEqual(plan.dropped, [], 'TSP drops nothing — it either fits or fails');
  assert.strictEqual(plan.order.length, TSP_NODES.length, 'the attempt still visits all points');
});

ok('TSP no-time: end ≤ departure fails before any solving', () => {
  const plan = planFullTour(TSP_NODES.slice(0, 2), {
    budget: { departureMin: 600, endMin: 600 },
  });
  assert.strictEqual(plan.feasible, false);
  assert.strictEqual(plan.reason, 'no-time', 'shared with planTour — nothing is planned');
  assert.deepStrictEqual(plan.order, []);
});

ok('TSP dinner is SOFT: an out-of-window dinner stays in the tour, violation reported', () => {
  // A window NO order can reach (earliest a day out): the windowed passes
  // minimise the violation but can't kill it — dinner stays, and the violation
  // tells the caller how far off the arrival is ("keep dinner, warn").
  const win = {
    dinnerIndex: 3, earliestMin: 1e5, latestMin: 1e5 + 1,
    departureMin: 0, dwellPerStop: 20, matrix: TSP_M,
  };
  const plan = planFullTour(TSP_NODES, {
    durationMatrix: TSP_M,
    budget: { departureMin: 0, endMin: 10_000 }, // the budget is NOT the binding one
    dinnerIndex: 3,
    window: win,
    dwellPerStop: 20,
  });
  assert.strictEqual(plan.feasible, true, 'the window NEVER fails the TSP tour');
  assert.ok(plan.violation > 0, 'but the off-window dinner arrival is reported');
  assert.ok(plan.order.includes(3), 'dinner stays in the tour');
  assert.strictEqual(plan.order[0], 0);
});

ok('TSP fails → OP runs automatically: the OP plan fits what it can and lists the rest', () => {
  // The dispatch contract (runSelectedSolver in app.js): TSP 'budget' failure
  // → planTour over the SAME pool → its dropped list is what the UI shows.
  const budget = { departureMin: 0, endMin: 60 }; // tight: dwells alone eat it
  const tsp = planFullTour(TSP_NODES, { durationMatrix: TSP_M, budget, dwellPerStop: 20 });
  assert.strictEqual(tsp.feasible, false, 'the all-points tour cannot fit');
  assert.strictEqual(tsp.reason, 'budget');
  const op = planTour(TSP_NODES, {
    durationMatrix: TSP_M,
    budget,
    dwellPerStop: 20,
    candidates: [1, 2, 3, 4, 5],
  });
  assert.strictEqual(op.feasible, true, 'the OP plan fits SOMETHING');
  assert.ok(op.dropped.length > 0, 'and drops what does not fit');
  assert.ok(op.order.length < TSP_NODES.length, 'the OP tour is shorter than the full pool');
  // The dropped pubs are exactly the pool the OP tour left out.
  for (const d of op.dropped) assert.ok(!op.order.includes(d), `dropped ${d} must be out`);
});

console.log('v0.4.11: next-stop box gating data (the app.js branch reads this vm)');

ok('next-stop gating: a tour always exposes the next hop; no tour exposes none', () => {
  // The box gates on the TOUR (routeIds), never on a position flag (the old
  // bug: `if (!state.position)` hid the box while the tour existed). The vm
  // contract behind both branches: with a tour the next hop is always there
  // (until done); with no tour there is none → app.js says "Plan a tour to
  // see your next stop".
  clearAll();
  state.pois = [{ id: 'a', lat: 51.5, lng: -0.1 }, { id: 'b', lat: 51.51, lng: -0.1 }];
  state.routeIds = [];
  let vm = computeOncrawl(state);
  assert.strictEqual(vm.nextHop, null, 'no tour → nothing to show');
  assert.strictEqual(vm.done, true);
  state.routeIds = ['a', 'b'];
  vm = computeOncrawl(state);
  assert.strictEqual(vm.nextHop.id, 'a', 'a tour → the next stop is always there');
  assert.strictEqual(vm.done, false);
  state.visitedIds = ['a', 'b'];
  vm = computeOncrawl(state);
  assert.strictEqual(vm.nextHop, null, 'only the DONE crawl runs out of hops');
  assert.strictEqual(vm.done, true);
});

ok('current tour position (vm.here) is position-free: open stay → log → start → route head', () => {
  clearAll();
  state.pois = [
    { id: 'a', lat: 51.5, lng: -0.1 },
    { id: 'b', lat: 51.51, lng: -0.1 },
    { id: 'c', lat: 51.52, lng: -0.1 },
  ];
  state.routeIds = ['a', 'b', 'c'];
  // Nothing visited, no start: here = the route's first stop.
  assert.strictEqual(computeOncrawl(state).here.id, 'a');
  // A logged stay: here = the last logged pub.
  checkInStop(state, 'a', 1000);
  checkOutStop(state, 2000);
  assert.strictEqual(computeOncrawl(state).here.id, 'a', 'last logged stay');
  // An OPEN stay wins over the log.
  checkInStop(state, 'b', 3000);
  assert.strictEqual(computeOncrawl(state).here.id, 'b', 'the open stay is where you are');
  // A start stop leads when there is no stay yet.
  const st2 = crawlState();
  st2.routeIds = ['b', 'c'];
  st2.startPoint = { lat: 51.5, lng: -0.1, poiId: 'a' };
  assert.strictEqual(computeOncrawl(st2).here.id, 'a', 'the start pub is the position pre-Start');
});

console.log('\nv0.4.12: undrop pins (bug 2), visit-invariant route line (bug 6), SW install resilience');

ok('bug 2: togglePin pins and un-excludes; a second toggle unpins', () => {
  clearAll();
  state.pois = [{ id: 'x', lat: 51.5, lng: -0.1 }];
  excludePub('x');
  togglePin('x');
  assert.ok(isPinned('x'), 'pinned');
  assert.ok(!state.excludedIds.includes('x'), 'a pin beats an old exclusion (like a star)');
  togglePin('x');
  assert.ok(!isPinned('x'), 'the same button unpins');
});

ok('bug 2: excluding a pinned pub clears its pending pin — the last action wins', () => {
  clearAll();
  state.pois = [{ id: 'x', lat: 51.5, lng: -0.1 }];
  togglePin('x');
  excludePub('x');
  assert.ok(!isPinned('x'), 'exclusion beats the pending pin');
});

ok('bug 2: pinning is a planning edit (route goes stale) and dies with Clear all', () => {
  clearAll();
  state.pois = [{ id: 'x', lat: 51.5, lng: -0.1 }];
  state.routeIds = ['x'];
  state.routeSolved = true;
  togglePin('x');
  assert.strictEqual(state.routeSolved, false, 'a pin marks the route stale — re-plan to apply');
  clearAll();
  assert.deepStrictEqual(state.pinnedIds, [], 'Clear all spends the pins');
});

ok('bug 2: migratePersisted defaults pinnedIds for old saves', () => {
  const out = migratePersisted({ routeIds: ['a'] });
  assert.deepStrictEqual(out.pinnedIds, [], 'old saves get the empty pin list');
  assert.deepStrictEqual(migratePersisted({ pinnedIds: 'junk' }).pinnedIds, [], 'garbage → default');
});

ok('bug 6: the drawn route line (vm.routePubsAll) never changes with visits or skips', () => {
  // The oncrawl view draws its polyline from vm.routePubsAll (app.js
  // renderOncrawl) — the FULL planned tour. Visits/skips shrink vm.routePubs
  // (the "to go" counts) but must NOT touch the drawn line: the old bug drew
  // `remaining`, so every check-in visibly removed the pub from the route.
  const st = crawlState(); // routeIds ['a','b','c'], fresh crawl
  const drawnBefore = computeOncrawl(st).routePubsAll.map((p) => p.id);
  assert.deepStrictEqual(drawnBefore, ['a', 'b', 'c']);
  checkInStop(st, 'a', 1000); // marks 'a' visited (v0.4.8 semantics)
  checkOutStop(st, 2000);
  skipPub(st, 'b');
  const vm = computeOncrawl(st);
  assert.deepStrictEqual(vm.routePubsAll.map((p) => p.id), ['a', 'b', 'c'],
    'the full tour is what the polyline draws — visits/skips do not touch it');
  assert.deepStrictEqual(vm.routePubs.map((p) => p.id), ['c'],
    'the "to go" list still shrinks — a different thing from the drawn line');
});

// sw.js is a classic worker script (no exports) — drive its REAL install and
// activate handlers with stubbed globals. The handlers read `caches` at CALL
// time, so each test swaps the stub.
const swSrc = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const swCacheName = swSrc.match(/const CACHE = '([^']+)'/)[1];
const swHandlers = {};
let swSkipWaiting = 0;
let swClaimed = 0;
globalThis.self = {
  addEventListener: (type, fn) => { swHandlers[type] = fn; },
  skipWaiting: () => { swSkipWaiting++; },
  location: { origin: 'http://localhost:8080' },
  clients: { claim: () => { swClaimed++; return Promise.resolve(); } }, // worker-global: self.clients
};
globalThis.Request = class FakeRequest {
  constructor(url, opts) { this.url = String(url); this.opts = opts || {}; }
};
await import('../sw.js'); // registers the handlers on the stubs above

function swCacheStub(failPlan) {
  // failPlan: Map<url, n> — the first n add() calls for that url reject.
  const added = [];
  const deleted = [];
  return {
    added,
    deleted,
    open: async () => ({
      add: async (req) => {
        added.push(req.url);
        const left = failPlan.get(req.url) || 0;
        if (left > 0) { failPlan.set(req.url, left - 1); throw new Error('flaky network'); }
      },
    }),
    keys: async () => [swCacheName, 'stale-old-1', 'stale-old-2'],
    delete: async (k) => { deleted.push(k); return true; },
    match: async () => undefined,
  };
}

await okAsync('sw install: a flaky shell entry is retried once and never blocks the update', async () => {
  const cachesStub = swCacheStub(new Map([['./js/app.js', 1]])); // fails once, then succeeds
  globalThis.caches = cachesStub;
  swSkipWaiting = 0;
  let done;
  swHandlers.install({ waitUntil: (p) => { done = p; } });
  await done;
  assert.strictEqual(swSkipWaiting, 1, 'skipWaiting ran — the update is not blocked');
  const appJsAdds = cachesStub.added.filter((u) => u === './js/app.js').length;
  assert.strictEqual(appJsAdds, 2, 'the flaky entry was retried exactly once');
  assert.ok(cachesStub.added.includes('./index.html'), 'the rest of the shell cached');
});

await okAsync('sw install: an entry that fails twice is logged and does not block activation', async () => {
  const cachesStub = swCacheStub(new Map([['./icon.svg', 2]])); // fails forever
  globalThis.caches = cachesStub;
  swSkipWaiting = 0;
  let done;
  const origError = console.error;
  console.error = () => {}; // the dead-entry log is EXPECTED here — keep the run clean
  try {
    swHandlers.install({ waitUntil: (p) => { done = p; } });
    await done; // the OLD code rejected here — the update never landed
  } finally {
    console.error = origError;
  }
  assert.strictEqual(swSkipWaiting, 1, 'skipWaiting ran despite the dead entry');
});

await okAsync('sw activate: old caches are deleted, the current one survives, clients are claimed', async () => {
  const cachesStub = swCacheStub(new Map());
  globalThis.caches = cachesStub;
  swClaimed = 0;
  let done;
  swHandlers.activate({ waitUntil: (p) => { done = p; } });
  await done;
  assert.ok(cachesStub.deleted.includes('stale-old-1') && cachesStub.deleted.includes('stale-old-2'),
    'the old caches are deleted');
  assert.ok(!cachesStub.deleted.includes(swCacheName), 'the current cache survives');
  assert.strictEqual(swClaimed, 1, 'clients.claim ran — open pages get controllerchange (the one-reload update)');
});

// ---- v0.4.14: the hard pub cap (MAX_PLAN_PUBS) --------------------------------
// User report 2026-12-21: thousands of pubs froze the tab on Plan tour — the
// 2-opt passes are O(n³) (measured: 47 s at 2 000 nodes, >2 min at 3 000,
// synchronous on the main thread). The TSP planner now REFUSES an oversized
// pool with reason 'too-many-pubs' before any solving; the OP planner is NOT
// capped (budget-bound selection — verified to 10 000 candidates, no hang).

console.log('v0.4.14: the hard pub cap');

// depot + pubCount pubs, scattered deterministically over a ~2×4 km town
// (a realistic dense-city pool) — planFullTour/planTour's contract: nodes[0]
// is the depot, so the pub count is nodes.length - 1.
function capNodes(pubCount) {
  const nodes = [{ lat: 51.5, lng: -0.12 }];
  let seed = 42;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 1; i <= pubCount; i++) {
    nodes.push({ lat: 51.5 + (rnd() - 0.5) * 0.02, lng: -0.12 + (rnd() - 0.5) * 0.06 });
  }
  return nodes;
}

ok('the cap is the agreed 50 pubs', () => {
  assert.strictEqual(MAX_PLAN_PUBS, 50, 'single named constant in route.js — easy to tune');
});

ok('oversized pool: planFullTour refuses with too-many-pubs, no tour, nothing dropped', () => {
  const plan = planFullTour(capNodes(MAX_PLAN_PUBS + 1), {
    budget: { departureMin: 0, endMin: 10_000 },
  });
  assert.strictEqual(plan.reason, 'too-many-pubs');
  assert.strictEqual(plan.feasible, false, 'the refusal lands in the INFEASIBLE home');
  assert.deepStrictEqual(plan.order, [], 'no tour is produced');
  assert.deepStrictEqual(plan.included, []);
  assert.deepStrictEqual(plan.dropped, [], 'the cap REFUSES — it never silently drops pubs');
});

ok('exactly at the cap still plans (boundary: 50 pubs allowed, 51 refused)', () => {
  const at = planFullTour(capNodes(MAX_PLAN_PUBS), {
    budget: { departureMin: 0, endMin: 10_000 },
    dwellPerStop: 20,
  });
  assert.notStrictEqual(at.reason, 'too-many-pubs', '50 pubs is the allowed boundary');
  assert.strictEqual(at.order.length, MAX_PLAN_PUBS + 1, 'every node is in the tour (depot + 50)');
  const over = planFullTour(capNodes(MAX_PLAN_PUBS + 1), {
    budget: { departureMin: 0, endMin: 10_000 },
    dwellPerStop: 20,
  });
  assert.strictEqual(over.reason, 'too-many-pubs', '51 pubs is refused');
});

ok('oversized pool: the refusal is instant — no matrix, no 2-opt, no window passes', () => {
  // Solving 3 000 nodes takes >2 min (measured on this machine); the guard is
  // the first statement after the empty-pool check, so this returns in ~0 ms.
  // A 5 s budget keeps ≥24× headroom — any solve work would blow it.
  const t0 = Date.now();
  const plan = planFullTour(capNodes(3_000), {
    budget: { departureMin: 1200, endMin: 1200 + 8 * 60 },
  });
  const ms = Date.now() - t0;
  assert.strictEqual(plan.reason, 'too-many-pubs');
  assert.ok(ms < 5_000, `refusal took ${ms} ms — the solver must not run on an oversized pool`);
});

ok('verdict: OP (planTour) is NOT capped — thousands of candidates still plan', () => {
  // The report was the TSP path; planTour's selection is bounded by the
  // finish-by budget (measured: 373 ms at 2 000 candidates, 5.3 s at 10 000 —
  // no hang), and selecting the best tour from a big pool is OP's purpose.
  // Regression pin: a large candidate pool must plan, never refuse.
  const nodes = capNodes(2_000);
  const op = planTour(nodes, {
    budget: { departureMin: 1200, endMin: 1200 + 8 * 60 },
    dwellPerStop: 20,
    candidates: nodes.map((_, i) => i).slice(1),
  });
  assert.notStrictEqual(op.reason, 'too-many-pubs', 'OP has no cap');
  assert.strictEqual(op.feasible, true);
  assert.ok(op.order.length >= 2 && op.order.length < 40,
    `the OP tour stays budget-bound (got ${op.order.length} nodes)`);
  assert.ok(op.dropped.length > 1_000, 'the rest of the pool is dropped, with the reason');
});

// ---- v0.10.5: solveWithFallback — the TSP→OP hand-off (budget AND oversized) --
// The dead-end this release removes: TSP mode + a pool over MAX_PLAN_PUBS used
// to plan NOTHING (runSelectedSolver returned the 'too-many-pubs' refusal and
// the INFEASIBLE home spoke). The dispatch now hands BOTH failure triggers —
// 'budget' (v0.4.11) and 'too-many-pubs' (v0.10.5) — to the uncapped OP
// planner: "press Plan, get the best tour", pools of 20 or 200. The dispatch
// lives in route.js (app.js isn't Node-importable), so it is pinned HERE.

console.log('v0.10.5: solveWithFallback — the TSP→OP hand-off');

const allCandidates = (nodes) => nodes.map((_, i) => i).slice(1);

ok('TSP + ≤50 feasible → the full tour, no hand-off', () => {
  const nodes = capNodes(10);
  const out = solveWithFallback(nodes, {
    budget: { departureMin: 0, endMin: 10_000 }, // generous — the tour fits
    dwellPerStop: 20,
    candidates: allCandidates(nodes),
  }, 'tsp');
  assert.strictEqual(out.fellBack, false, 'no hand-off — TSP answered');
  assert.strictEqual(out.result.feasible, true);
  assert.strictEqual(out.result.reason, null);
  assert.strictEqual(out.result.order.length, nodes.length, 'every node in the tour');
  assert.strictEqual(out.result.order[0], 0, 'the depot leads');
});

ok('TSP + budget failure → OP result, fellBack budget (v0.4.11 pinned through the helper)', () => {
  const nodes = capNodes(6);
  const out = solveWithFallback(nodes, {
    budget: { departureMin: 0, endMin: 60 }, // tight: 6×20 dwells alone eat it
    dwellPerStop: 20,
    candidates: allCandidates(nodes),
  }, 'tsp');
  assert.strictEqual(out.fellBack, 'budget', 'fellBack names the trigger for the notice');
  assert.notStrictEqual(out.result.reason, 'budget', 'the OP result REPLACED the refusal');
  assert.strictEqual(out.result.feasible, true, 'OP fits what it can');
  assert.ok(out.result.dropped.length > 0, 'and drops the rest (the dropped list the UI shows)');
});

ok('TSP + oversized pool → OP result, fellBack too-many-pubs — no dead-end (v0.10.5)', () => {
  const nodes = capNodes(MAX_PLAN_PUBS + 5); // 55 pubs — over the cap
  const out = solveWithFallback(nodes, {
    budget: { departureMin: 1200, endMin: 1200 + 8 * 60 },
    dwellPerStop: 20,
    candidates: allCandidates(nodes),
  }, 'tsp');
  assert.strictEqual(out.fellBack, 'too-many-pubs');
  assert.notStrictEqual(out.result.reason, 'too-many-pubs', 'the refusal never reaches the UI');
  assert.strictEqual(out.result.feasible, true, 'OP plans an oversized pool (it is uncapped)');
  assert.ok(out.result.order.length >= 2 && out.result.order.length < 40,
    `the OP tour stays budget-bound (got ${out.result.order.length} nodes)`);
  assert.ok(out.result.dropped.length > 10, 'the rest of the pool is the dropped list');
  assert.strictEqual(out.result.order[0], 0, 'the depot leads the handed-off tour');
});

ok("TSP + 'no-time' → returned as-is, no hand-off", () => {
  const out = solveWithFallback(capNodes(3), {
    budget: { departureMin: 600, endMin: 600 }, // finish-by at the start
  }, 'tsp');
  assert.strictEqual(out.fellBack, false);
  assert.strictEqual(out.result.reason, 'no-time', 'shared with planTour — nothing is planned');
  assert.deepStrictEqual(out.result.order, []);
});

ok('OP mode → planTour as-is, no hand-off (even oversized)', () => {
  const nodes = capNodes(MAX_PLAN_PUBS + 5);
  const out = solveWithFallback(nodes, {
    budget: { departureMin: 1200, endMin: 1200 + 8 * 60 },
    dwellPerStop: 20,
    candidates: allCandidates(nodes),
  }, 'op');
  assert.strictEqual(out.fellBack, false, "OP mode never 'falls back' — it IS the fallback");
  assert.strictEqual(out.result.feasible, true);
  assert.notStrictEqual(out.result.reason, 'too-many-pubs');
});

ok('the hand-off honours the mandatory tier (starred/pinned stay in, shape only)', () => {
  // The SAME opts (mandatory tier included) go to planTour — its existing
  // mandatory machinery forces starred + pinned pubs in; the hand-off just
  // passes them through. Starred pub 3 must be in the tour, off the dropped
  // list. Budget 90: the 8-pub full tour (160+ dwell) still overruns → hand-off.
  const nodes = capNodes(8);
  const out = solveWithFallback(nodes, {
    budget: { departureMin: 0, endMin: 90 },
    dwellPerStop: 20,
    mandatory: [3],
    candidates: allCandidates(nodes),
  }, 'tsp');
  assert.strictEqual(out.fellBack, 'budget');
  assert.ok(out.result.order.includes(3), 'the starred pub is in the handed-off tour');
  assert.ok(!out.result.dropped.includes(3), 'and never on the dropped list');
});

// ---- v0.4.15: the journey log — stats from the ACTUAL stays/legs ----------

const J_MIN = 60000;
const J_T0 = 1_700_000_000_000;
function jState(log) {
  return {
    pois: [
      { id: 'a', name: 'The A', lat: 51.5, lng: -0.1 },
      { id: 'b', name: 'The B', lat: 51.51, lng: -0.1 },
      { id: 'c', name: 'The C', lat: 51.52, lng: -0.1 },
    ],
    startPoint: { lat: 51.49, lng: -0.11, poiId: null },
    dinner: { point: { lat: 51.48, lng: -0.09 } },
    visitLog: log,
  };
}

console.log('v0.4.15: journey log (items 1-2)');

ok('resolveStop: found pubs, both pseudo-stops, and unresolvable ids', () => {
  const st = jState([]);
  assert.deepStrictEqual(resolveStop(st, 'b'), { id: 'b', name: 'The B', lat: 51.51, lng: -0.1 });
  assert.strictEqual(resolveStop(st, '@dinner').name, 'Dinner (map point)');
  assert.strictEqual(resolveStop(st, '@start').name, 'Start (map point)');
  assert.strictEqual(resolveStop(st, '@start').lat, 51.49);
  const gone = resolveStop(st, 'zz'); // a pub a later Find removed
  assert.strictEqual(gone.id, 'zz');
  assert.strictEqual(gone.lat, null, 'the stay is real; the coords are not');
});

ok('journeyLog: ordered stops with dwell minutes, in log order', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  const log = journeyLog(st);
  assert.strictEqual(log.length, 2);
  assert.deepStrictEqual(log.map((s) => s.order), [1, 2]);
  assert.deepStrictEqual(log.map((s) => s.id), ['a', 'b']);
  assert.ok(Math.abs(log[0].durMin - 30) < 1e-9);
  assert.ok(Math.abs(log[1].durMin - 40) < 1e-9);
  assert.strictEqual(log[1].name, 'The B');
});

ok('crawlStats: empty log → null (the done card hides itself)', () => {
  assert.strictEqual(crawlStats([]), null);
  assert.strictEqual(crawlStats(null), null);
});

ok('crawlStats: ONE stop — no legs, mean = max = min, totals from the stay', () => {
  const st = jState([{ id: 'a', in: J_T0, out: J_T0 + 45 * J_MIN }]);
  const s = crawlStats(journeyLog(st));
  assert.strictEqual(s.pubsVisited, 1);
  assert.strictEqual(s.stays, 1);
  assert.strictEqual(s.totalMs, 45 * J_MIN);
  assert.strictEqual(s.travelMs, 0, 'no leg — nowhere travelled yet');
  assert.strictEqual(s.distKm, 0);
  assert.strictEqual(s.longestLeg, null);
  assert.strictEqual(s.shortestLeg, null);
  assert.ok(Math.abs(s.stayMeanMs / J_MIN - 45) < 1e-9);
  assert.strictEqual(s.stayMax.id, 'a');
  assert.strictEqual(s.stayMin.id, 'a');
});

ok('crawlStats: 3 stops — totals, mean/max/min stays, longest/shortest legs', () => {
  // a(30) →20min→ b(40) →15min→ c(45): legs a→b 20 min, b→c 15 min.
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
    { id: 'c', in: J_T0 + 105 * J_MIN, out: J_T0 + 150 * J_MIN },
  ]);
  const s = crawlStats(journeyLog(st));
  assert.strictEqual(s.pubsVisited, 3);
  assert.strictEqual(s.totalMs, 150 * J_MIN, 'first check-in → last check-out');
  assert.strictEqual(s.travelMs, 35 * J_MIN, '20 + 15 measured leg minutes');
  const legKm = haversine({ lat: 51.5, lng: -0.1 }, { lat: 51.51, lng: -0.1 });
  assert.ok(Math.abs(s.distKm - 2 * legKm) < 1e-9, 'both legs ~1.11 km each');
  assert.strictEqual(s.legsMissing, 0);
  assert.ok(Math.abs(s.stayMeanMs / J_MIN - 115 / 3) < 1e-9, '(30+40+45)/3');
  assert.strictEqual(s.stayMax.id, 'c', '45 min');
  assert.strictEqual(s.stayMin.id, 'a', '30 min');
  assert.strictEqual(s.longestLeg.fromId, 'a');
  assert.strictEqual(s.longestLeg.toId, 'b');
  assert.ok(Math.abs(s.longestLeg.min - 20) < 1e-9);
  assert.ok(s.longestLeg.km > 0, 'the stretch quotes its distance too');
  assert.strictEqual(s.shortestLeg.fromId, 'b');
  assert.ok(Math.abs(s.shortestLeg.min - 15) < 1e-9);
});

ok('crawlStats: revisits count as stays; pubsVisited counts DISTINCT stops', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 20 * J_MIN },
    { id: 'b', in: J_T0 + 30 * J_MIN, out: J_T0 + 50 * J_MIN },
    { id: 'a', in: J_T0 + 60 * J_MIN, out: J_T0 + 95 * J_MIN },
  ]);
  const s = crawlStats(journeyLog(st));
  assert.strictEqual(s.stays, 3);
  assert.strictEqual(s.pubsVisited, 2, 'a visited twice is one pub');
  assert.strictEqual(s.stayMax.id, 'a', 'the 35-min second visit wins');
});

ok('crawlStats: a leg with unknown coords is counted missing, never guessed', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 20 * J_MIN },
    { id: 'zz', in: J_T0 + 30 * J_MIN, out: J_T0 + 40 * J_MIN }, // pub gone
    { id: 'c', in: J_T0 + 60 * J_MIN, out: J_T0 + 80 * J_MIN },
  ]);
  const s = crawlStats(journeyLog(st));
  assert.strictEqual(s.legsMissing, 2, 'both legs through the unknown stop');
  assert.strictEqual(s.distKm, 0, 'no known leg — no distance, not a guess');
  assert.strictEqual(s.travelMs, 30 * J_MIN, 'the TIMES are still measured (10 + 20)');
  assert.strictEqual(s.longestLeg.km, null);
});

ok('crawlStats: a backwards leg (check-in before check-out) clamps to zero', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 25 * J_MIN, out: J_T0 + 60 * J_MIN }, // overlapping — legacy garbage
  ]);
  const s = crawlStats(journeyLog(st));
  assert.strictEqual(s.travelMs, 0);
  assert.ok(Math.abs(s.longestLeg.min) < 1e-9);
});

console.log('v0.4.15: journey exports (item 6)');

ok('buildJourneyJson: versioned, ordered stops with ISO times + durations, summary', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  st.visitedIds = ['a', 'b'];
  st.comparisons = [{ a: 'a', b: 'b', win: 'a', at: J_T0 }]; // a preferred over b
  const data = JSON.parse(buildJourneyJson(st));
  assert.strictEqual(data.app, 'tspiy');
  assert.strictEqual(data.kind, 'journey');
  assert.strictEqual(data.schema, 2, 'v0.6: ranking added');
  assert.strictEqual(data.stops.length, 2);
  assert.deepStrictEqual(data.stops.map((s) => s.order), [1, 2]);
  assert.strictEqual(data.stops[0].name, 'The A');
  assert.strictEqual(data.stops[0].checkIn, new Date(J_T0).toISOString());
  assert.strictEqual(data.stops[0].durationMin, 30);
  assert.strictEqual(data.stops[1].lat, 51.51);
  // v0.6 item 3: the ranking — derived order (a beat b) + the raw records.
  assert.deepStrictEqual(data.ranking.order, [{ id: 'a', name: 'The A' }, { id: 'b', name: 'The B' }]);
  assert.deepStrictEqual(data.ranking.comparisons, [{ a: 'a', b: 'b', win: 'a', at: J_T0 }]);
  assert.strictEqual(data.summary.pubsVisited, 2);
  assert.strictEqual(data.summary.totalTravelMin, 20);
  assert.ok(data.summary.totalDistKm > 0);
});

ok('buildJourneyJson: no comparisons → honest empty ranking (visit order, [] records)', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  st.visitedIds = ['b', 'a']; // visit order stands in
  const data = JSON.parse(buildJourneyJson(st));
  assert.deepStrictEqual(data.ranking.order.map((s) => s.id), ['b', 'a'], 'visit order, no signal invented');
  assert.deepStrictEqual(data.ranking.comparisons, []);
});

ok('rankedStops: resolves names, tolerates garbage, includes pseudo-stops', () => {
  const st = jState([]);
  st.visitedIds = ['a', '@dinner', 'b', 'gone-pub', 'a']; // dup + unknown id
  st.comparisons = [
    { a: 'a', b: '@dinner', win: 'a', at: 1 }, // pub over dinner
    null, // garbage dropped by deriveOrder
  ];
  const ranked = rankedStops(st);
  assert.deepStrictEqual(ranked.map((s) => s.id), ['a', 'b', 'gone-pub', '@dinner'],
    'a on top (beat dinner); b and the unvisited-neutral gone-pub in visit order; the known loser @dinner sinks last');
  assert.strictEqual(ranked[0].name, 'The A');
  assert.strictEqual(ranked[2].name, 'gone-pub', 'unresolvable keeps its id as the name');
  assert.strictEqual(ranked[3].id, '@dinner', 'pseudo-stops rank too when visited and compared');
  // garbage comparisons never crash the view
  st.comparisons = 'not-an-array';
  assert.ok(Array.isArray(rankedStops(st)), 'still an array');
});

ok('buildJourneyJson: an unresolvable stop is kept (null coords), never dropped', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 20 * J_MIN },
    { id: 'zz', in: J_T0 + 30 * J_MIN, out: J_T0 + 40 * J_MIN },
  ]);
  const data = JSON.parse(buildJourneyJson(st));
  assert.strictEqual(data.stops.length, 2, 'the stay happened — the export records it');
  assert.strictEqual(data.stops[1].lat, null);
});

ok('buildJourneyGpx: valid GPX 1.1 shape — wpt per stop, name/desc/time/extensions', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  const gpx = buildJourneyGpx(st);
  assert.ok(gpx.startsWith('<?xml'), 'XML declaration first');
  assert.ok(gpx.includes('<gpx version="1.1" creator="TSPIY" xmlns="http://www.topografix.com/GPX/1/1">'));
  assert.strictEqual((gpx.match(/<wpt /g) || []).length, 2, 'one waypoint per logged stop');
  assert.ok(gpx.includes('<name>The A</name>'), 'waypoint names');
  assert.ok(gpx.includes(`<time>${new Date(J_T0).toISOString()}</time>`), 'check-in time');
  assert.ok(gpx.includes('<order>1</order>') && gpx.includes('<order>2</order>'), 'order in extensions');
  assert.ok(gpx.includes('<durationMin>30</durationMin>'), 'duration in extensions');
  assert.ok(gpx.includes('Stop 1'), 'human desc quotes the stop number');
  assert.ok(gpx.trimEnd().endsWith('</gpx>'), 'closes cleanly');
  // Element order inside <wpt> follows the GPX 1.1 schema: name, desc, time, extensions.
  const wpt = gpx.slice(gpx.indexOf('<wpt '), gpx.indexOf('</wpt>'));
  assert.ok(wpt.indexOf('<name>') < wpt.indexOf('<desc>')
    && wpt.indexOf('<desc>') < wpt.indexOf('<time>')
    && wpt.indexOf('<time>') < wpt.indexOf('<extensions>'), 'schema element order');
});

ok('buildJourneyGpx: names are XML-escaped; coordless stops are skipped', () => {
  const st = jState([{ id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN }]);
  st.pois[0].name = 'The A & "Bar" <co>';
  const gpx = buildJourneyGpx(st);
  assert.ok(gpx.includes('<name>The A &amp; &quot;Bar&quot; &lt;co&gt;</name>'), 'escaped');
  const st2 = jState([
    { id: 'a', in: J_T0, out: J_T0 + 20 * J_MIN },
    { id: 'zz', in: J_T0 + 30 * J_MIN, out: J_T0 + 40 * J_MIN }, // coords gone
  ]);
  const gpx2 = buildJourneyGpx(st2);
  assert.strictEqual((gpx2.match(/<wpt /g) || []).length, 1,
    'a <wpt> without lat/lon is invalid GPX — the coordless stop is skipped');
});

ok('v0.8.0: journey exports carry the matched placeId — JSON key + GPX <placeId>', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  st.pois[0].placeId = 'ChIJabc123'; // 'a' matched on Google; 'b' did not
  const data = JSON.parse(buildJourneyJson(st));
  assert.strictEqual(data.stops[0].placeId, 'ChIJabc123');
  assert.ok(!('placeId' in data.stops[1]), 'an unmatched stop carries no placeId key');
  const gpx = buildJourneyGpx(st);
  assert.match(gpx, /<placeId>ChIJabc123<\/placeId>/);
  assert.strictEqual((gpx.match(/<placeId>/g) || []).length, 1, 'only the matched stop');
});

ok('v0.8.0: no placeIds → exports are byte-unchanged (no empty keys)', () => {
  const st = jState([{ id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN }]);
  const data = JSON.parse(buildJourneyJson(st));
  assert.ok(!('placeId' in data.stops[0]));
  assert.ok(!buildJourneyGpx(st).includes('placeId'));
});

console.log('v0.4.16: travelled-edge darkening (the dark-yellow progress overlay)');

ok('travelledLegs: consecutive logged pairs, in order, with resolved coords', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
    { id: 'c', in: J_T0 + 105 * J_MIN, out: J_T0 + 150 * J_MIN },
  ]);
  const legs = travelledLegs(st);
  assert.strictEqual(legs.length, 2, 'one leg per consecutive pair');
  assert.deepStrictEqual(legs[0], { from: { lat: 51.5, lng: -0.1 }, to: { lat: 51.51, lng: -0.1 } });
  assert.deepStrictEqual(legs[1], { from: { lat: 51.51, lng: -0.1 }, to: { lat: 51.52, lng: -0.1 } });
});

ok('travelledLegs: an OPEN stay darkens its leg on ARRIVAL — the last leg IS travelled', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  st.checkIn = { id: 'c', at: J_T0 + 100 * J_MIN }; // arrived at c, stay still open
  const legs = travelledLegs(st);
  assert.strictEqual(legs.length, 2, 'a→b AND b→c — the open stay is the sequence\'s last stop');
  assert.deepStrictEqual(legs[1], { from: { lat: 51.51, lng: -0.1 }, to: { lat: 51.52, lng: -0.1 } });
});

ok('travelledLegs: legs through an unresolvable stop are skipped, never shortcut', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 20 * J_MIN },
    { id: 'zz', in: J_T0 + 30 * J_MIN, out: J_T0 + 40 * J_MIN }, // pub gone — null coords
    { id: 'c', in: J_T0 + 60 * J_MIN, out: J_T0 + 80 * J_MIN },
  ]);
  const legs = travelledLegs(st);
  assert.deepStrictEqual(legs, [], 'both legs touch zz — neither draws, and a→c is NOT a pair');
});

ok('travelledLegs: before Start and a single stay (logged or open) → no legs', () => {
  assert.deepStrictEqual(travelledLegs(jState([])), []);
  assert.deepStrictEqual(
    travelledLegs(jState([{ id: 'a', in: J_T0, out: J_T0 + 45 * J_MIN }])), []);
  // Start: the open stay ALONE is the whole sequence — one stop, no pairs.
  const st = jState([]);
  st.checkIn = { id: 'a', at: J_T0 };
  assert.deepStrictEqual(travelledLegs(st), []);
});

ok('travelledLegs: pseudo-stops resolve — a map-point start logs its leg like a pub', () => {
  const st = jState([
    { id: '@start', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'a', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  const legs = travelledLegs(st);
  assert.strictEqual(legs.length, 1);
  assert.deepStrictEqual(legs[0], { from: { lat: 51.49, lng: -0.11 }, to: { lat: 51.5, lng: -0.1 } });
});

console.log('v0.4.18: the walk home darkens on Finish! (phase done)');

ok('travelledLegs: DONE phase adds the WALK HOME — last stop → depot, and stays pure', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
    { id: 'c', in: J_T0 + 105 * J_MIN, out: J_T0 + 150 * J_MIN },
  ]);
  st.crawlPhase = 'done';
  const before = JSON.stringify(st);
  const legs = travelledLegs(st);
  assert.strictEqual(legs.length, 3, 'the two logged legs + the walk home, depot leg LAST');
  assert.deepStrictEqual(legs[2], { from: { lat: 51.52, lng: -0.1 }, to: { lat: 51.49, lng: -0.11 } });
  assert.strictEqual(JSON.stringify(st), before,
    'pure: no visitLog/stats pollution — the depot leg is display-only travel');
});

ok('travelledLegs: the walk home stays YELLOW before Finish (travelling/drinking)', () => {
  const log = [
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ];
  const travelling = jState(log);
  travelling.crawlPhase = 'travelling';
  assert.strictEqual(travelledLegs(travelling).length, 1, 'only the logged leg — the depot leg is not yet walked');
  const drinking = jState(log);
  drinking.crawlPhase = 'drinking';
  assert.strictEqual(travelledLegs(drinking).length, 1);
  const start = jState(log);
  start.crawlPhase = 'start';
  assert.strictEqual(travelledLegs(start).length, 1);
});

ok('travelledLegs: done phase with an UNRESOLVABLE depot → the walk home is skipped', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'b', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  st.crawlPhase = 'done';
  st.startPoint = null; // degraded mode: no depot at all
  assert.strictEqual(travelledLegs(st).length, 1, 'logged legs only — no crash, no shortcut line');
  st.startPoint = { lat: null, lng: null, poiId: null }; // garbage coords
  assert.strictEqual(travelledLegs(st).length, 1, 'unresolvable coords skipped too');
});

ok('travelledLegs: depot == last stop (degenerate) → no walk-home leg', () => {
  const st = jState([
    { id: 'a', in: J_T0, out: J_T0 + 30 * J_MIN },
    { id: 'c', in: J_T0 + 50 * J_MIN, out: J_T0 + 90 * J_MIN },
  ]);
  st.crawlPhase = 'done';
  st.startPoint = { lat: 51.52, lng: -0.1, poiId: 'c' }; // the depot IS the last stop
  assert.strictEqual(travelledLegs(st).length, 1, 'a→c only — no zero-length walk home');
});

// ---- v0.4.15 item 7: the tour plan's JSON round-trip -------------------------

function tourState() {
  return {
    pois: [
      { id: 'a', name: 'The A', lat: 51.5, lng: -0.1, amenity: 'pub' },
      { id: 'b', name: 'The B & Co', lat: 51.51, lng: -0.1 },
      { id: 'c', name: 'The C', lat: 51.52, lng: -0.1 },
      { id: 'x', name: 'Unused pub', lat: 51.6, lng: -0.2 }, // referenced by nothing
    ],
    routeIds: ['c'],
    starredIds: ['c'],
    excludedIds: [],
    startPoint: { lat: 51.49, lng: -0.11, poiId: 'a' }, // a found pub as the start
    startPlan: { targetTime: '19:30', dwell: 15 },
    dwellPerStop: 25,
    endTime: '23:59',
    dinner: { poiId: 'b', point: null, timeMode: 'fixed', targetTime: '21:00', rangeStart: null, rangeEnd: null, dwellDinner: 90 },
    solveBasis: 'drive',
    solver: 'tsp',
    units: 'km',
    routeSolved: true,
    // crawl progress that MUST NOT survive an import (it belongs to the old tour)
    visitedIds: ['c'], skippedIds: [], visitLog: [{ id: 'c', in: 1, out: 2 }],
    checkIn: { id: 'c', at: 1 }, travelDue: { toId: 'a', at: 2 }, crawlPhase: 'drinking',
  };
}

function freshTarget() {
  return {
    pois: [], routeIds: [], starredIds: [], excludedIds: [],
    startPoint: null, startPlan: null, dwellPerStop: 20, endTime: null, dinner: null,
    solveBasis: 'drive', solver: 'tsp', units: 'mi', routeSolved: false,
    visitedIds: [], skippedIds: [], visitLog: [], checkIn: null, travelDue: null, crawlPhase: 'start',
  };
}

console.log('v0.4.15: tour export/import (item 7)');

ok('round-trip: export → parse → apply reproduces the tour on a fresh state', () => {
  const src = tourState();
  const text = JSON.stringify(buildTourExport(src));
  const parsed = parseTourImport(text, []); // a FRESH session knows no pubs — the file carries them
  assert.strictEqual(parsed.ok, true, parsed.error);
  const target = freshTarget();
  applyTourImport(target, parsed);
  assert.deepStrictEqual(target.routeIds, src.routeIds);
  assert.deepStrictEqual(target.starredIds, src.starredIds);
  assert.deepStrictEqual(target.startPoint, src.startPoint);
  assert.deepStrictEqual(target.startPlan, src.startPlan);
  assert.strictEqual(target.dwellPerStop, 25);
  assert.strictEqual(target.endTime, '23:59');
  assert.deepStrictEqual(target.dinner, src.dinner);
  assert.strictEqual(target.solveBasis, 'drive');
  assert.strictEqual(target.units, 'km');
  assert.strictEqual(target.routeSolved, true);
  // the embedded pubs came across; the unreferenced one did not
  assert.deepStrictEqual(target.pois.map((p) => p.id).sort(), ['a', 'b', 'c']);
  assert.strictEqual(target.pois.find((p) => p.id === 'b').name, 'The B & Co');
  // crawl progress resets with the replaced tour
  assert.deepStrictEqual(target.visitLog, []);
  assert.strictEqual(target.checkIn, null);
  assert.strictEqual(target.crawlPhase, 'start');
  assert.deepStrictEqual(target.visitedIds, []);
});

ok('v0.8.0: tour file round-trips the placeId; ratings/Google data never ride', () => {
  const src = tourState();
  const pa = src.pois.find((p) => p.id === 'a');
  pa.placeId = 'ChIJxyz';
  pa.rating = 4.5; // session-only — must NOT reach the file
  const file = buildTourExport(src);
  const exported = file.pubs.find((p) => p.id === 'a');
  assert.strictEqual(exported.placeId, 'ChIJxyz');
  assert.ok(!('rating' in exported), 'ratings are session-only (TOS) — never in the file');
  // Round-trip: the parsed file carries the placeId onto the merged pub.
  const parsed = parseTourImport(JSON.stringify(file), []);
  assert.strictEqual(parsed.ok, true, parsed.error);
  assert.strictEqual(parsed.pubs.find((p) => p.id === 'a').placeId, 'ChIJxyz');
  // A pub without a placeId exports no key at all (byte-clean, like amenity).
  assert.ok(!('placeId' in file.pubs.find((p) => p.id === 'c')));
  // Garbage placeId is dropped (house idiom), never rejected — the tour is
  // still valid without it.
  const bad = JSON.parse(JSON.stringify(file));
  bad.pubs.find((p) => p.id === 'a').placeId = 42;
  const parsed2 = parseTourImport(JSON.stringify(bad), []);
  assert.strictEqual(parsed2.ok, true, parsed2.error);
  assert.ok(!('placeId' in parsed2.pubs.find((p) => p.id === 'a')));
});

ok('round-trip: a hand-picked dinner point (DINNER_ID) rides without a pub', () => {
  const src = tourState();
  src.dinner = { poiId: null, point: { lat: 51.48, lng: -0.09 }, timeMode: 'range', targetTime: null, rangeStart: '20:00', rangeEnd: '22:00', dwellDinner: 60 };
  src.routeIds = ['c', '@dinner'];
  const parsed = parseTourImport(JSON.stringify(buildTourExport(src)), []);
  assert.strictEqual(parsed.ok, true, parsed.error);
  const target = freshTarget();
  applyTourImport(target, parsed);
  assert.deepStrictEqual(target.routeIds, ['c', '@dinner']);
  assert.deepStrictEqual(target.dinner.point, { lat: 51.48, lng: -0.09 });
  assert.strictEqual(target.dinner.timeMode, 'range');
});

ok('export embeds only REFERENCED pubs (the pool does not travel with the file)', () => {
  const data = buildTourExport(tourState());
  assert.deepStrictEqual(data.pubs.map((p) => p.id).sort(), ['a', 'b', 'c'],
    'start pub + dinner pub + route stop; the unused pub stays home');
  assert.strictEqual(data.app, 'tspiy');
  assert.strictEqual(data.kind, 'tour');
  assert.strictEqual(data.schema, TOUR_SCHEMA);
});

ok('import refuses garbage with a clear, actionable reason — state untouched', () => {
  const bad = [
    ['not json at all', /not valid JSON/],
    [JSON.stringify({ app: 'other', kind: 'tour', schema: 1 }), /not a TSPIY tour export/],
    [JSON.stringify({ app: 'tspiy', kind: 'journey', schema: 1 }), /not a TSPIY tour export/],
    [JSON.stringify({ app: 'tspiy', kind: 'tour', schema: TOUR_SCHEMA + 1, tour: {} }), /unsupported file version/],
    [JSON.stringify({ app: 'tspiy', kind: 'tour', schema: TOUR_SCHEMA }), /no tour object/],
    [JSON.stringify({ app: 'tspiy', kind: 'tour', schema: TOUR_SCHEMA, tour: { routeIds: [1, 2] }, pubs: [] }), /routeIds/],
    [JSON.stringify({
      app: 'tspiy', kind: 'tour', schema: TOUR_SCHEMA,
      tour: { routeIds: ['a'], starredIds: [], excludedIds: [], dwellPerStop: 'lots', endTime: null, solveBasis: 'drive', solver: 'tsp', units: 'mi', routeSolved: true, startPoint: null, startPlan: null, dinner: null },
      pubs: [{ id: 'a', lat: 999, lng: 0 }],
    }), /coordinates/],
  ];
  for (const [text, re] of bad) {
    const r = parseTourImport(text, []);
    assert.strictEqual(r.ok, false, `should refuse: ${text.slice(0, 60)}`);
    assert.match(r.error, re, `error should say: ${re}`);
  }
});

ok('import refuses dangling references — unknown pub in the tour, the start or the dinner', () => {
  const base = { routeIds: ['a'], starredIds: [], excludedIds: [], dwellPerStop: 20, endTime: null, solveBasis: 'drive', solver: 'tsp', units: 'mi', routeSolved: true, startPoint: null, startPlan: null, dinner: null };
  const mk = (tour) => JSON.stringify({ app: 'tspiy', kind: 'tour', schema: TOUR_SCHEMA, tour, pubs: [{ id: 'a', name: 'A', lat: 0, lng: 0 }] });
  let r = parseTourImport(mk({ ...base, routeIds: ['a', 'ghost'] }), []);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /ghost/, 'the reason names the missing pub');
  r = parseTourImport(mk({ ...base, startPoint: { lat: 0, lng: 0, poiId: 'ghost' } }), []);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /start point references unknown pub/);
  r = parseTourImport(mk({ ...base, dinner: { poiId: 'ghost', point: null, timeMode: 'fixed', targetTime: null, rangeStart: null, rangeEnd: null, dwellDinner: 90 } }), []);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /dinner reservation references unknown pub/);
  // …but an id known to the IMPORTER's pool resolves without the file carrying it
  r = parseTourImport(mk({ ...base, routeIds: ['a', 'local'] }), [{ id: 'local', lat: 1, lng: 1 }]);
  assert.strictEqual(r.ok, true, r.error);
});

ok('import merges pubs by id — a colliding id takes the file\'s record', () => {
  const src = tourState();
  src.pois[0].name = 'The A (renamed)';
  const parsed = parseTourImport(JSON.stringify(buildTourExport(src)), []);
  const target = freshTarget();
  target.pois = [{ id: 'a', name: 'stale local record', lat: 0, lng: 0 }];
  applyTourImport(target, parsed);
  assert.strictEqual(target.pois.find((p) => p.id === 'a').name, 'The A (renamed)');
  assert.strictEqual(target.pois.length, 3, 'merged, not duplicated');
});

ok('export self-heals legacy gaps — missing dwells export as the defaults and re-validate', () => {
  const src = tourState();
  delete src.dwellPerStop;
  src.startPlan = null;
  src.dinner = null;
  const parsed = parseTourImport(JSON.stringify(buildTourExport(src)), []);
  assert.strictEqual(parsed.ok, true, parsed.error);
  assert.strictEqual(parsed.tour.dwellPerStop, DEFAULT_DWELL_PER_STOP);
  assert.strictEqual(parsed.tour.startPlan, null);
});

console.log('\nv0.5 item c: "Give me more time" — extend the open stay');

ok('simulateRoute: dwellExtra shifts every LATER arrival, never the order', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }];
  const m = [
    [0, 600, 1200, 1800], [600, 0, 600, 1200],
    [1200, 600, 0, 600], [1800, 1200, 600, 0],
  ];
  const opts = { matrix: m, dwellPerStop: 20, startMinutes: 18 * 60 };
  const base = simulateRoute(nodes, [0, 1, 2, 3], opts);
  // +15 min at node 1 (the FIRST stop): it is still reached on time; every
  // arrival AFTER it shifts by 15 — the order never changes (no re-solve).
  const ext = simulateRoute(nodes, [0, 1, 2, 3], { ...opts, dwellExtra: { index: 1, min: 15 } });
  assert.strictEqual(ext.arrivalsMin[0], base.arrivalsMin[0], 'the extended stop is reached on time');
  assert.strictEqual(ext.arrivalsMin[1], base.arrivalsMin[1] + 15);
  assert.strictEqual(ext.arrivalsMin[2], base.arrivalsMin[2] + 15);
  assert.strictEqual(ext.lastDepartMin, base.lastDepartMin + 15, 'the finish-by bound moves with it');
  assert.strictEqual(ext.arrivalsMin.length, base.arrivalsMin.length);
});

ok('simulateRoute: dwellExtra stacks on the dinner dwell; garbage ignored', () => {
  const nodes = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }];
  const m = [
    [0, 600, 1200, 1800], [600, 0, 600, 1200],
    [1200, 600, 0, 600], [1800, 1200, 600, 0],
  ];
  const opts = { matrix: m, dwellPerStop: 20, dwellDinner: 90, dinnerIndex: 3, startMinutes: 18 * 60 };
  const base = simulateRoute(nodes, [0, 1, 2, 3], opts);
  const ext = simulateRoute(nodes, [0, 1, 2, 3], { ...opts, dwellExtra: { index: 3, min: 15 } });
  assert.strictEqual(ext.dinnerArrivalMin, base.dinnerArrivalMin, 'dinner is reached on time');
  assert.strictEqual(ext.lastDepartMin, base.lastDepartMin + 15, 'the extra dinner dwell pushes the departure');
  // Garbage: negative min, non-integer index, null — all ignored.
  assert.deepStrictEqual(simulateRoute(nodes, [0, 1, 2, 3], { ...opts, dwellExtra: { index: 1, min: -5 } }).arrivalsMin, base.arrivalsMin);
  assert.deepStrictEqual(simulateRoute(nodes, [0, 1, 2, 3], { ...opts, dwellExtra: { index: 1.5, min: 5 } }).arrivalsMin, base.arrivalsMin);
  assert.deepStrictEqual(simulateRoute(nodes, [0, 1, 2, 3], { ...opts, dwellExtra: null }).arrivalsMin, base.arrivalsMin);
});

ok("stayTimerText: the open stay's extraMin extends the countdown", () => {
  const st = crawlState();
  const t0 = 1_000_000;
  st.checkIn = { id: 'a', at: t0, extraMin: 15 };
  st.dwellPerStop = 20;
  st.crawlSettings.stayAlarmMin = 5;
  const t = stayTimerText(st, t0 + 5 * 60000);
  assert.ok(t.txt.includes('30:00 left of 35 min'), '20 + 15 = 35 min dwell: ' + t.txt);
  // The alarm threshold reads the EXTENDED dwell.
  assert.strictEqual(stayTimerText(st, t0 + 30 * 60000).alarm, true, '5 min left of the extended dwell');
  assert.strictEqual(stayTimerText(st, t0 + 29 * 60000).alarm, false, '6 min left is past the alarm');
  // No extension → the v0.4.9 behaviour stands.
  st.checkIn = { id: 'a', at: t0 };
  assert.ok(stayTimerText(st, t0 + 5 * 60000).txt.includes('15:00 left of 20 min'));
});

ok('the extension rides the OPEN stay — never into the log or the next stop', () => {
  const st = crawlState();
  const t0 = 1_000_000;
  checkInStop(st, 'a', t0);
  st.checkIn.extraMin = 15;
  const closed = checkOutStop(st, t0 + 30 * 60000);
  assert.deepStrictEqual(closed, { id: 'a', in: t0, out: t0 + 30 * 60000 }, 'the log keeps the REAL times');
  assert.ok(!('extraMin' in st.visitLog[0]), 'no extension in the log');
  checkInStop(st, 'b', t0 + 40 * 60000);
  assert.strictEqual(st.checkIn.extraMin, undefined, 'the next stop starts fresh');
});

ok('migrate: checkIn.extraMin survives a reload (validated, capped)', () => {
  const t0 = 1_000_000;
  const a = migratePersisted({ checkIn: { id: 'a', at: t0, extraMin: 15 } });
  assert.strictEqual(a.checkIn.extraMin, 15);
  const b = migratePersisted({ checkIn: { id: 'a', at: t0, extraMin: 999 } });
  assert.strictEqual(b.checkIn.extraMin, 240, 'capped at 240');
  const c = migratePersisted({ checkIn: { id: 'a', at: t0, extraMin: 'x' } });
  assert.ok(!('extraMin' in c.checkIn), 'garbage drops');
  const d = migratePersisted({ checkIn: { id: 'a', at: t0 } });
  assert.ok(!('extraMin' in d.checkIn), 'absent stays absent');
});

ok('extensionWarning: loud + specific when a bound is busted; null when clean', () => {
  // Dinner window [20:30, 21:00]; finish-by 22:00.
  const win = { earliestMin: 20 * 60 + 30, latestMin: 21 * 60 };
  const clean = { dinnerArrivalMin: 20 * 60 + 50, lastDepartMin: 21 * 60 + 30 };
  assert.strictEqual(extensionWarning(clean, win, 22 * 60, 15), null, 'inside both bounds');
  // Dinner pushed past the window's latest bound — names the pushed-to time.
  const lateDinner = extensionWarning(
    { dinnerArrivalMin: 21 * 60 + 47, lastDepartMin: 21 * 60 + 30 }, win, 22 * 60, 15);
  assert.ok(lateDinner.includes('21:47'), 'names the pushed-to time: ' + lateDinner);
  assert.ok(lateDinner.includes('past your window'), lateDinner);
  assert.ok(lateDinner.includes('The extension stands'), 'never blocks — the warning says so');
  // Finish-by busted with NO dinner (win null) — the check still stands.
  const bustEnd = extensionWarning(
    { dinnerArrivalMin: null, lastDepartMin: 23 * 60 + 5 }, null, 22 * 60, 30);
  assert.ok(bustEnd.includes('23:05') && bustEnd.includes('finish-by'), bustEnd);
  // Both at once.
  const both = extensionWarning(
    { dinnerArrivalMin: 21 * 60 + 47, lastDepartMin: 23 * 60 + 5 }, win, 22 * 60, 15);
  assert.ok(both.includes('21:47') && both.includes('23:05'), both);
});

console.log('\nv0.6 item 1: the ranking engine (js/ranking.js)');

ok('pairKey: order-independent', () => {
  assert.strictEqual(pairKey('a', 'b'), pairKey('b', 'a'));
  assert.notStrictEqual(pairKey('a', 'b'), pairKey('a', 'c'));
});

ok('validComparison: shape gate (self-compare / garbage win fail closed)', () => {
  assert.ok(validComparison({ a: 'x', b: 'y', win: 'a' }));
  assert.ok(validComparison({ a: 'x', b: 'y', win: 'tie' }));
  assert.ok(!validComparison({ a: 'x', b: 'x', win: 'a' }), 'self-comparison');
  assert.ok(!validComparison({ a: 'x', b: 'y', win: 'maybe' }), 'bad win');
  assert.ok(!validComparison({ a: '', b: 'y', win: 'a' }), 'empty id');
  assert.ok(!validComparison(null) && !validComparison('x') && !validComparison({}), 'garbage');
});

ok('deriveOrder: empty / single / garbage ids', () => {
  assert.deepStrictEqual(deriveOrder([], []), []);
  assert.deepStrictEqual(deriveOrder(null, null), []);
  assert.deepStrictEqual(deriveOrder(['a'], []), ['a']);
  assert.deepStrictEqual(deriveOrder(['a', 'a', 5, null, '', 'b'], []), ['a', 'b'], 'deduped, garbage dropped');
});

ok('deriveOrder: a beat chain orders A > B > C', () => {
  const ids = ['A', 'B', 'C'];
  const comps = [{ a: 'A', b: 'B', win: 'a' }, { a: 'B', b: 'C', win: 'a' }];
  assert.deepStrictEqual(deriveOrder(ids, comps), ['A', 'B', 'C']);
});

ok('deriveOrder: comparisons naming unknown ids are ignored', () => {
  const comps = [{ a: 'A', b: 'ZZZ', win: 'a' }, { a: 'junk', b: 'A', win: 'b' }];
  assert.deepStrictEqual(deriveOrder(['A', 'B'], comps), ['A', 'B'], 'visit order stands');
});

ok('deriveOrder: ties place no constraint — visit order breaks them (deterministic)', () => {
  const tie = [{ a: 'A', b: 'B', win: 'tie' }];
  assert.deepStrictEqual(deriveOrder(['A', 'B'], tie), ['A', 'B']);
  assert.deepStrictEqual(deriveOrder(['B', 'A'], tie), ['B', 'A'], 'visit order decides, same rule both ways');
});

ok('deriveOrder: a repeated pair counts once — the LAST answer wins', () => {
  const comps = [{ a: 'A', b: 'B', win: 'a' }, { a: 'A', b: 'B', win: 'b' }];
  assert.deepStrictEqual(deriveOrder(['A', 'B'], comps), ['B', 'A']);
});

ok('deriveOrder: net wins rank above neutral, known losers sink below neutral', () => {
  // A beat B; C never compared. C (neutral) sits ABOVE B (known worse), A on top.
  const comps = [{ a: 'A', b: 'B', win: 'a' }];
  assert.deepStrictEqual(deriveOrder(['A', 'B', 'C'], comps), ['A', 'C', 'B']);
});

ok('deriveOrder: contradictory answers (cycle) — deterministic, every id present', () => {
  const comps = [
    { a: 'A', b: 'B', win: 'a' }, { a: 'B', b: 'C', win: 'a' }, { a: 'C', b: 'A', win: 'a' },
  ];
  const once = deriveOrder(['A', 'B', 'C'], comps);
  const twice = deriveOrder(['A', 'B', 'C'], comps);
  assert.deepStrictEqual(once, twice, 'same comparisons → same order');
  assert.deepStrictEqual([...once].sort(), ['A', 'B', 'C'], 'all ids present');
  assert.deepStrictEqual(once, ['A', 'B', 'C'], 'cycle resolved by the documented priority (net, visit order)');
});

ok('deriveOrder: determinism — repeated calls agree', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const comps = [
    { a: 'p2', b: 'p1', win: 'a' }, { a: 'p3', b: 'p2', win: 'b' },
    { a: 'p4', b: 'p3', win: 'a' }, { a: 'p1', b: 'p4', win: 'b' },
  ];
  assert.deepStrictEqual(deriveOrder(ids, comps), deriveOrder(ids, comps));
});

ok('recordComparison: validates, records, folds pubPrefs; pseudo-stops stay out of pubPrefs', () => {
  const st = { comparisons: [], pubPrefs: {} };
  assert.strictEqual(recordComparison(st, 'a', 'a', 'a', 1), null, 'self-comparison refused');
  assert.strictEqual(recordComparison(st, 'a', 'b', 'x', 1), null, 'bad win refused');
  assert.strictEqual(recordComparison(st, '', 'b', 'a', 1), null, 'empty id refused');
  assert.strictEqual(st.comparisons.length, 0, 'nothing recorded on refusal');
  const rec = recordComparison(st, 'a', 'b', 'a', 1234);
  assert.deepStrictEqual(rec, { a: 'a', b: 'b', win: 'a', at: 1234 });
  assert.deepStrictEqual(st.pubPrefs.a, { w: 1, l: 0, t: 0 });
  assert.deepStrictEqual(st.pubPrefs.b, { w: 0, l: 1, t: 0 });
  recordComparison(st, 'c', 'd', 'tie', 2);
  assert.deepStrictEqual(st.pubPrefs.c, { w: 0, l: 0, t: 1 });
  assert.deepStrictEqual(st.pubPrefs.d, { w: 0, l: 0, t: 1 });
  recordComparison(st, '@dinner', 'a', 'b', 3); // pseudo-stop: this crawl only
  assert.strictEqual(st.comparisons.length, 3, 'still recorded for the crawl order');
  assert.ok(!('@dinner' in st.pubPrefs), 'pseudo-stop excluded from cross-crawl prefs');
  const noTime = recordComparison(st, 'e', 'f', 'a');
  assert.ok(Number.isFinite(noTime.at) && noTime.at > 0, 'missing timestamp falls back to now');
});

ok('undoComparison — removes the last record and reverses its pubPrefs fold', () => {
  const st = { comparisons: [], pubPrefs: {} };
  recordComparison(st, 'a', 'b', 'a', 1);   // index 0: a beats b
  recordComparison(st, 'c', 'd', 'tie', 2); // index 1: c–d tie
  assert.strictEqual(undoComparison(st), true, 'the LAST record (the c–d tie) is removed');
  assert.strictEqual(st.comparisons.length, 1);
  assert.deepStrictEqual(st.comparisons[0], { a: 'a', b: 'b', win: 'a', at: 1 },
    'the a–b win remains');
  assert.deepStrictEqual(st.pubPrefs.a, { w: 1, l: 0, t: 0 }, "a's win is untouched");
  assert.deepStrictEqual(st.pubPrefs.b, { w: 0, l: 1, t: 0 }, "b's loss is untouched");
  assert.strictEqual(st.pubPrefs.c, undefined, "the undone tie's fold is reversed");
  assert.strictEqual(st.pubPrefs.d, undefined);
});

ok('undoComparison — by index; out of range and empty are no-ops', () => {
  const st = { comparisons: [], pubPrefs: {} };
  recordComparison(st, 'a', 'b', 'a', 1);
  recordComparison(st, 'a', 'b', 'a', 2); // a second win for a
  assert.deepStrictEqual(st.pubPrefs.a, { w: 2, l: 0, t: 0 });
  // Undo the FIRST record (index 0): a drops to one win, b to one loss.
  assert.strictEqual(undoComparison(st, 0), true);
  assert.deepStrictEqual(st.pubPrefs.a, { w: 1, l: 0, t: 0 }, "one of a's two wins reversed");
  assert.deepStrictEqual(st.pubPrefs.b, { w: 0, l: 1, t: 0 });
  assert.strictEqual(st.comparisons.length, 1);
  assert.strictEqual(undoComparison(st, 5), false, 'index past the end');
  assert.strictEqual(undoComparison(st, -5), false, 'index before the start');
  assert.strictEqual(undoComparison({ comparisons: [], pubPrefs: {} }), false, 'nothing to undo');
  assert.strictEqual(undoComparison(null), false, 'no state');
});

ok('undoComparison — cross-crawl pubPrefs entries survive (the fold is subtractive)', () => {
  // pubPrefs is CROSS-CRAWL memory: an earlier crawl's entry must NOT be
  // rebuilt away when this crawl's record is undone.
  const st = { comparisons: [], pubPrefs: { z: { w: 3, l: 0, t: 0 } } };
  recordComparison(st, 'a', 'b', 'a', 1);
  assert.deepStrictEqual(st.pubPrefs.z, { w: 3, l: 0, t: 0 }, 'the old entry stands before the undo');
  undoComparison(st);
  assert.deepStrictEqual(st.pubPrefs.z, { w: 3, l: 0, t: 0 },
    'the old entry SURVIVES — undo subtracts only its own record');
  assert.strictEqual(st.pubPrefs.a, undefined);
});

ok('undoComparison — ties and pseudo-stop records undo cleanly', () => {
  const st = { comparisons: [], pubPrefs: {} };
  recordComparison(st, '@dinner', 'a', 'a', 1); // pseudo-stop beats a → a's loss folds
  assert.deepStrictEqual(st.pubPrefs.a, { w: 0, l: 1, t: 0 });
  assert.ok(!('@dinner' in st.pubPrefs), 'the pseudo-stop was never folded');
  assert.strictEqual(undoComparison(st), true);
  assert.strictEqual(st.pubPrefs.a, undefined, "a's loss reversed");
  recordComparison(st, 'x', 'y', 'tie', 2); // a tie folds t on both sides
  undoComparison(st);
  assert.strictEqual(st.pubPrefs.x, undefined);
  assert.strictEqual(st.pubPrefs.y, undefined);
});

ok('prefScore: net wins over comparisons, ties pull to neutral', () => {
  assert.strictEqual(prefScore(null), 0);
  assert.strictEqual(prefScore({}), 0);
  assert.strictEqual(prefScore({ w: 2, l: 0, t: 0 }), 1);
  assert.strictEqual(prefScore({ w: 0, l: 2, t: 0 }), -1);
  assert.strictEqual(prefScore({ w: 1, l: 1, t: 1 }), 0);
  assert.strictEqual(prefScore({ w: 3, l: 1, t: 0 }), 0.5);
});

ok('nextPair: null when there is nothing to ask', () => {
  assert.strictEqual(nextPair([], [], 'a'), null, 'no ids');
  assert.strictEqual(nextPair(null, null, 'a'), null, 'garbage');
  assert.strictEqual(nextPair(['a'], [], 'a'), null, 'single pub — no others');
  assert.strictEqual(nextPair(['a', 'b'], [], 'z'), null, 'current not among ids');
  assert.strictEqual(nextPair(['a', 'b', 'c'], [], ''), null, 'empty currentId');
});

ok('nextPair: first question is the midpoint of the ordered others', () => {
  // others ordered [A, B, C, D] (no comparisons → visit order): window 0..4,
  // middle slot 2 → ask about C, the midpoint pub.
  const p = nextPair(['A', 'B', 'C', 'D', 'E'], [], 'E');
  assert.deepStrictEqual(p, { a: 'E', b: 'C' });
});

ok('nextPair: answers narrow the window (binary insertion)', () => {
  const ids = ['A', 'B', 'C', 'D', 'E'];
  // E beats C → C sinks in the others' order, window becomes gaps 0..3,
  // middle slot 1 → next question is about B.
  const comps = [{ a: 'E', b: 'C', win: 'a' }];
  assert.deepStrictEqual(nextPair(ids, comps, 'E'), { a: 'E', b: 'B' });
  // E also loses to A → window gaps 1..3, middle 2 → next question is about D.
  const comps2 = comps.concat([{ a: 'E', b: 'A', win: 'b' }]);
  assert.deepStrictEqual(nextPair(ids, comps2, 'E'), { a: 'E', b: 'D' });
});

ok('nextPair: asked pairs are never re-asked; all asked → null', () => {
  const ids = ['A', 'B', 'E'];
  const comps = [{ a: 'E', b: 'B', win: 'a' }, { a: 'E', b: 'A', win: 'a' }];
  assert.strictEqual(nextPair(ids, comps, 'E'), null, 'every other visited pub compared');
});

ok('nextPair: a tie narrows like a loss (conservative)', () => {
  // E ties A (the only other) → treated as "not above A" → window pinned past
  // A → nothing left to ask.
  const comps = [{ a: 'E', b: 'A', win: 'tie' }];
  assert.strictEqual(nextPair(['A', 'E'], comps, 'E'), null);
});

ok('nextPair: contradictory answers reset the window and keep asking', () => {
  // Cycle A>C, C>E, E>A plus an unasked D: the window for E is contradictory
  // (loses to C → gaps ≥ 3, beats A → gaps ≤ 1). The reset keeps asking — the
  // midpoint pub D — instead of pinning or giving up.
  const comps = [
    { a: 'A', b: 'C', win: 'a' }, { a: 'E', b: 'C', win: 'b' }, { a: 'E', b: 'A', win: 'a' },
  ];
  assert.deepStrictEqual(nextPair(['A', 'C', 'D', 'E'], comps, 'E'), { a: 'E', b: 'D' });
});

ok('nextPair: garbage comparisons never crash the chooser', () => {
  const junk = [null, 'x', { a: 'E', b: 'E', win: 'a' }, { a: 'E', win: 'a' }, { a: 'E', b: 'A', win: 'zzz' }];
  const p = nextPair(['A', 'E'], junk, 'E');
  assert.deepStrictEqual(p, { a: 'E', b: 'A' }, 'the one valid pair is still asked');
});

// ---- v0.10.4 item 2: skipKeys + autoFillPair — the Rank tab's A/B auto-fill ----

ok('nextPair: skipKeys excludes a skipped pair and asks the next-nearest unasked', () => {
  const ids = ['A', 'B', 'C', 'D', 'E'];
  // No skips → the midpoint pub C (matches the test above).
  assert.deepStrictEqual(nextPair(ids, [], 'E'), { a: 'E', b: 'C' });
  // Skip C → the next-nearest unasked to the middle slot is B (index 1, dist 1)
  // over D (index 3, dist 1) — ties go to the lower index.
  const skipC = new Set([pairKey('E', 'C')]);
  assert.deepStrictEqual(nextPair(ids, [], 'E', skipC), { a: 'E', b: 'B' });
  // A skip narrows NO window: with an answer that pins the window, skipKeys still
  // only steers the candidate choice. E beats B → hi = 1, middle slot 0 → the
  // nearest unasked unskipped pub to that slot is A.
  const comps = [{ a: 'E', b: 'B', win: 'a' }]; // E beats B → hi = 1
  assert.deepStrictEqual(nextPair(ids, comps, 'E', skipC), { a: 'E', b: 'A' });
});

ok('nextPair: skipKeys=null / absent is byte-for-byte the v0.7.0 behaviour', () => {
  const ids = ['A', 'B', 'C', 'D', 'E'];
  const comps = [{ a: 'E', b: 'C', win: 'a' }];
  assert.deepStrictEqual(nextPair(ids, comps, 'E', null), nextPair(ids, comps, 'E'));
  assert.deepStrictEqual(nextPair(ids, [], 'E', null), { a: 'E', b: 'C' });
});

ok('nextPair: skipping every remaining candidate → null (nothing left to suggest)', () => {
  const ids = ['A', 'E'];
  const skipAll = new Set([pairKey('E', 'A')]);
  assert.strictEqual(nextPair(ids, [], 'E', skipAll), null);
});

ok('autoFillPair: a valid existing selection is KEPT (manual pick survives)', () => {
  const ids = ['A', 'B', 'C'];
  // Both set and both still in the universe → null (leave A/B alone), even though
  // nextPair would suggest something else.
  assert.strictEqual(autoFillPair(ids, [], 'C', 'A', 'B'), null);
  assert.strictEqual(autoFillPair(ids, [], 'C', 'B', 'A'), null);
});

ok('autoFillPair: empty / half-set / STALE selection → the suggested pair', () => {
  const ids = ['A', 'B', 'C'];
  // Empty → nextPair(ids, [], 'C') asks the midpoint of [A,B] → A? order=[A,B],
  // window 0..2, middle slot 1 → B. So { a:'C', b:'B' }.
  assert.deepStrictEqual(autoFillPair(ids, [], 'C', null, null), { a: 'C', b: 'B' });
  // Half-set (only A) → re-populate from the suggestion.
  assert.deepStrictEqual(autoFillPair(ids, [], 'C', 'A', null), { a: 'C', b: 'B' });
  // STALE — rankB names a pub no longer in the universe → re-populate.
  assert.deepStrictEqual(autoFillPair(ids, [], 'C', 'A', 'GONE'), { a: 'C', b: 'B' });
});

ok('autoFillPair: nothing to suggest → null (the caller shows "✓ order confirmed")', () => {
  // Single pub — no others to compare.
  assert.strictEqual(autoFillPair(['A'], [], 'A', null, null), null);
  // currentId not among the ids → null.
  assert.strictEqual(autoFillPair(['A', 'B'], [], 'Z', null, null), null);
  // Every other pub already compared with currentId → the engine is done.
  const comps = [{ a: 'C', b: 'A', win: 'a' }, { a: 'C', b: 'B', win: 'a' }];
  assert.strictEqual(autoFillPair(['A', 'B', 'C'], comps, 'C', null, null), null);
  // Garbage universe → fails closed to null.
  assert.strictEqual(autoFillPair(null, null, 'C', null, null), null);
});

ok('autoFillPair: skipKeys pass-through — a skipped suggestion is not re-loaded', () => {
  const ids = ['A', 'B', 'C'];
  // Without a skip the suggestion is { a:'C', b:'B' }; skip B → next-nearest is A.
  assert.deepStrictEqual(autoFillPair(ids, [], 'C', null, null), { a: 'C', b: 'B' });
  const skipB = new Set([pairKey('C', 'B')]);
  assert.deepStrictEqual(autoFillPair(ids, [], 'C', null, null, skipB), { a: 'C', b: 'A' });
  // Skip BOTH → nothing to suggest → null.
  const skipAll = new Set([pairKey('C', 'B'), pairKey('C', 'A')]);
  assert.strictEqual(autoFillPair(ids, [], 'C', null, null, skipAll), null);
});

ok('v0.10.4 auto-fill run: answer → next suggestion → … until the engine says done', () => {
  // The user's button-only workflow, engine-side: autoFillPair suggests, the
  // answer is recorded, autoFillPair suggests the NEXT pair … until nextPair has
  // nothing left. Truth = visit order; each stop is placed against the others.
  const truth = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const st = { comparisons: [], pubPrefs: {} };
  const skipped = new Set();
  let answered = 0;
  for (const cur of truth) {
    for (;;) {
      const pair = autoFillPair(truth, st.comparisons, cur, null, null, skipped);
      if (!pair) break; // engine: nothing left for this stop → "✓ order confirmed"
      const win = truth.indexOf(pair.a) < truth.indexOf(pair.b) ? 'a' : 'b';
      assert.ok(recordComparison(st, pair.a, pair.b, win, 1000 + answered));
      answered++;
      skipped.clear(); // v0.10.4: skips last "until the next answer"
      assert.ok(answered < 30, 'the run terminates');
    }
  }
  assert.ok(answered >= 1, 'the run actually asked something');
  assert.deepStrictEqual(deriveOrder(truth, st.comparisons), truth, 'button-only run → exact order');
  assert.strictEqual(
    autoFillPair(truth, st.comparisons, 'p5', null, null, skipped),
    null, 'done → null → the "✓ order confirmed" empty state');
});

// ---- v0.7.0 item 1: the ranking graph layer (js/rankinggraph.js) -----------
// Bands + pair locks ON TOP of the unchanged comparison engine.

ok('rankinggraph: pairLocks — empty and garbage in, empty out', () => {
  assert.deepStrictEqual(pairLocks([]), []);
  assert.deepStrictEqual(pairLocks(null), []);
  assert.deepStrictEqual(
    pairLocks([null, 'x', { a: 'a', b: 'a', win: 'a' }, { a: 'a', b: 'b', win: 'zzz' }]),
    [], 'malformed records are ignored');
});

ok('rankinggraph: pairLocks — aggregates every record of a pair (a/b sorted, wins per side)', () => {
  const locks = pairLocks([
    { a: 'a', b: 'b', win: 'a' },   // a wins (a listed first)
    { a: 'b', b: 'a', win: 'a' },   // b wins (b listed first — same unordered pair)
    { a: 'a', b: 'b', win: 'tie' },
  ]);
  assert.strictEqual(locks.length, 1, 'one pair, three records');
  const e = locks[0];
  assert.strictEqual(e.a, 'a');
  assert.strictEqual(e.b, 'b', 'ids sorted a < b');
  assert.strictEqual(e.w, 1, "a's wins");
  assert.strictEqual(e.l, 1, "b's wins");
  assert.strictEqual(e.t, 1);
  assert.strictEqual(e.winner, null, 'even → no winner');
  assert.strictEqual(e.locked, false);
});

ok('rankinggraph: pairLocks — margin ≥ LOCK_MARGIN locks; 1–0, 2–1 and ties do not', () => {
  assert.strictEqual(LOCK_MARGIN, 2);
  const margin = (comps) => pairLocks(comps)[0];
  const locked20 = margin([{ a: 'x', b: 'y', win: 'a' }, { a: 'y', b: 'x', win: 'b' }]);
  assert.ok(locked20.locked, 'x wins 2–0 → locked');
  assert.strictEqual(locked20.winner, 'x');
  assert.strictEqual(margin([{ a: 'x', b: 'y', win: 'a' }]).locked, false, '1–0 → not locked');
  const m21 = margin([
    { a: 'x', b: 'y', win: 'a' }, { a: 'x', b: 'y', win: 'b' }, { a: 'x', b: 'y', win: 'a' },
  ]);
  assert.strictEqual(m21.w, 2);
  assert.strictEqual(m21.l, 1);
  assert.strictEqual(m21.locked, false, '2–1 → margin 1, not locked');
  assert.strictEqual(m21.winner, 'x');
  const m31 = margin([
    { a: 'x', b: 'y', win: 'a' }, { a: 'x', b: 'y', win: 'a' },
    { a: 'x', b: 'y', win: 'b' }, { a: 'x', b: 'y', win: 'a' },
  ]);
  assert.ok(m31.locked, '3–1 → margin 2 → locked');
  const ties = margin([{ a: 'x', b: 'y', win: 'tie' }, { a: 'x', b: 'y', win: 'tie' }]);
  assert.strictEqual(ties.winner, null, 'all ties → no winner');
  assert.strictEqual(ties.locked, false);
  assert.strictEqual(ties.t, 2);
});

ok('rankinggraph: pubStats — per-pub records across every comparison', () => {
  const comps = [
    { a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'c', win: 'a' }, { a: 'b', b: 'c', win: 'tie' },
  ];
  assert.deepStrictEqual(pubStats(comps, 'a'), { w: 2, l: 0, t: 0 });
  assert.deepStrictEqual(pubStats(comps, 'b'), { w: 0, l: 1, t: 1 });
  assert.deepStrictEqual(pubStats(comps, 'z'), { w: 0, l: 0, t: 0 }, 'unknown pub → zeros');
  assert.deepStrictEqual(pubStats(null, ''), { w: 0, l: 0, t: 0 }, 'garbage id → zeros');
});

ok('rankinggraph: bands — empty everything → no bands', () => {
  assert.deepStrictEqual(bands([], []), []);
  assert.deepStrictEqual(bands(null, null), []);
  assert.deepStrictEqual(bands([], ['a', 'b']), [{ pubs: ['a', 'b'], unranked: true }],
    'ids without comparisons wait in the one unranked band, order kept');
});

ok('rankinggraph: bands — locked wins define the boundaries (a strong chain → singleton bands)', () => {
  const comps = [
    { a: 'a', b: 'b', win: 'a' }, { a: 'b', b: 'a', win: 'b' },  // a 2–0 b → locked
    { a: 'b', b: 'c', win: 'a' }, { a: 'c', b: 'b', win: 'b' },  // b 2–0 c → locked
  ];
  assert.deepStrictEqual(bands(comps, ['a', 'b', 'c']), [
    { pubs: ['a'], unranked: false },
    { pubs: ['b'], unranked: false },
    { pubs: ['c'], unranked: false },
  ]);
});

ok('rankinggraph: bands — weak evidence alone never splits; the unranked pub waits last', () => {
  const comps = [
    { a: 'a', b: 'b', win: 'a' },   // a 1–0 b: weak
    { a: 'b', b: 'c', win: 'a' },   // b 1–0 c: weak
  ];
  assert.deepStrictEqual(bands(comps, ['a', 'b', 'c']), [
    { pubs: ['a', 'b', 'c'], unranked: false },
  ], 'no locks → no boundaries, one band in total order');
  const mixed = bands([{ a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'b', win: 'a' },
    { a: 'b', b: 'c', win: 'a' }], ['a', 'b', 'c', 'd']);
  assert.deepStrictEqual(mixed, [
    { pubs: ['a'], unranked: false },      // a 2–0 b → locked: splits a off
    { pubs: ['b', 'c'], unranked: false }, // b 1–0 c → weak: they stay together
    { pubs: ['d'], unranked: true },       // never compared
  ]);
});

ok('rankinggraph: bands — comparisons naming ids outside the universe are ignored', () => {
  const comps = [{ a: 'a', b: 'z', win: 'a' }, { a: 'a', b: 'z', win: 'a' }];
  assert.deepStrictEqual(bands(comps, ['a', 'b']), [{ pubs: ['a', 'b'], unranked: true }],
    'the a–z records give the universe [a, b] nothing');
  assert.deepStrictEqual(bands(comps), [
    { pubs: ['a'], unranked: false },
    { pubs: ['z'], unranked: false },
  ], 'without ids the universe is the comparisons');
});

ok('rankinggraph: bands — ties never lock; a tie-only history stays one band', () => {
  const comps = [{ a: 'a', b: 'b', win: 'tie' }, { a: 'a', b: 'b', win: 'tie' }];
  assert.deepStrictEqual(bands(comps, ['a', 'b']), [{ pubs: ['a', 'b'], unranked: false }]);
});

ok('rankinggraph: bands — deterministic, garbage-safe, a clean partition', () => {
  const comps = [null, 'x', 5, { a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'b', win: 'a' }];
  const ids = ['a', 'b', null, '', 'c'];
  const b1 = bands(comps, ids);
  const b2 = bands(comps, ids);
  assert.deepStrictEqual(b1, b2, 'deterministic');
  assert.deepStrictEqual(b1, [
    { pubs: ['a'], unranked: false },
    { pubs: ['b'], unranked: false },  // 2–0 locked
    { pubs: ['c'], unranked: true },
  ]);
});

ok('rankinggraph: bands — the flattened ranked pubs are exactly deriveOrder’s total order', () => {
  const comps = [
    { a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'b', win: 'a' },  // a 2–0 b
    { a: 'b', b: 'c', win: 'a' }, { a: 'b', b: 'c', win: 'a' },  // b 2–0 c
  ];
  const ids = ['a', 'b', 'c'];
  const flat = bands(comps, ids).filter((x) => !x.unranked).flatMap((x) => x.pubs);
  assert.deepStrictEqual(flat, deriveOrder(ids, comps), 'bands are deriveOrder’s order, cut at the locks');
  // …and with weak-only evidence the single band IS the total order (over the
  // compared pubs — unranked pubs are set aside by design, not interleaved).
  const weak = [{ a: 'a', b: 'b', win: 'a' }];
  const weakIds = ['a', 'b']; // both compared — no unranked pub to set aside
  assert.deepStrictEqual(bands(weak, weakIds).flatMap((x) => x.pubs), deriveOrder(weakIds, weak));
});

ok('rankinggraph: bands — contradictory locked answers (a cycle) stay deterministic', () => {
  const comps = [
    { a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'b', win: 'a' },  // a 2–0 b
    { a: 'b', b: 'a', win: 'a' }, { a: 'b', b: 'a', win: 'a' },  // b 2–0 a — both locked
  ];
  const b1 = bands(comps, ['a', 'b']);
  assert.deepStrictEqual(b1, bands(comps, ['a', 'b']), 'deterministic');
  const flat = b1.flatMap((x) => x.pubs).sort();
  assert.deepStrictEqual(flat, ['a', 'b'], 'a clean partition of both ids');
});

// ---- v0.7.0: the chart's arrows (js/rankinggraph.js winArrows) --------------
// Confirmed design: EVERY win is an arrow between ANY two bands; a tie places
// no arrow; a win that contradicts the consensus order (a later answer
// overrode it, or a cycle-break loser) is flagged dashed.

ok('rankinggraph: winArrows — empty and garbage in, no arrows out', () => {
  assert.deepStrictEqual(winArrows([], []), []);
  assert.deepStrictEqual(winArrows(null, null), []);
  // A tie is the only record → no arrow (ties carry no direction).
  assert.deepStrictEqual(winArrows([{ a: 'a', b: 'b', win: 'tie' }], ['a', 'b']), []);
});

ok('rankinggraph: winArrows — a single win is one solid arrow between the bands', () => {
  const arrows = winArrows([{ a: 'a', b: 'b', win: 'a' }], ['a', 'b']);
  assert.deepStrictEqual(arrows, [
    { a: 'a', b: 'b', winner: 'a', from: 0, to: 0, dashed: false },
  ], 'one band so far → from === to; the win agrees with the order → solid');
});

ok('rankinggraph: winArrows — an overruled answer is dashed, the last one solid', () => {
  // a beats b, then b beats a: the LAST answer wins the order, so the first
  // record contradicts it (dashed) and the second agrees (solid).
  const arrows = winArrows([
    { a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'b', win: 'b' },
  ], ['a', 'b']);
  assert.deepStrictEqual(arrows, [
    { a: 'a', b: 'b', winner: 'a', from: 0, to: 0, dashed: true },
    { a: 'a', b: 'b', winner: 'b', from: 0, to: 0, dashed: false },
  ]);
});

ok('rankinggraph: winArrows — a cycle-break loser is dashed, the rest solid', () => {
  // a>b, b>c, c>a: a 3-cycle. deriveOrder appends by priority → [a,b,c];
  // c>a contradicts it (a sits above c) → dashed; a>b and b>c agree.
  const arrows = winArrows([
    { a: 'a', b: 'b', win: 'a' }, { a: 'b', b: 'c', win: 'a' }, { a: 'c', b: 'a', win: 'a' },
  ], ['a', 'b', 'c']);
  assert.deepStrictEqual(arrows.map((x) => [x.winner, x.dashed]),
    [['a', false], ['b', false], ['c', true]]);
});

ok('rankinggraph: winArrows — every win is an arrow, ANY two bands (not just adjacent)', () => {
  // a 2–0 b and b 2–0 c lock the bands [a],[b],[c]; a 1–0 win of a over c then
  // draws an arrow spanning TWO bands (0 → 2), and the chain stays consistent.
  const arrows = winArrows([
    { a: 'a', b: 'b', win: 'a' }, { a: 'a', b: 'b', win: 'a' },
    { a: 'b', b: 'c', win: 'a' }, { a: 'b', b: 'c', win: 'a' },
    { a: 'a', b: 'c', win: 'a' },
  ], ['a', 'b', 'c']);
  assert.ok(arrows.some((x) => x.from === 0 && x.to === 2),
    'the a-beats-c arrow spans two bands (0 → 2)');
  assert.ok(arrows.every((x) => !x.dashed), 'a consistent chain draws nothing dashed');
  assert.strictEqual(arrows.length, 5, 'one arrow per win record');
});

ok('rankinggraph: winArrows — a record naming a stranger to the universe draws no arrow', () => {
  const arrows = winArrows([{ a: 'a', b: 'b', win: 'a' }], ['a']);
  assert.deepStrictEqual(arrows, [], 'b is outside the universe → no arrow');
});

ok('simulation: adaptive sessions build the hidden total order within a small budget', () => {
  // Hidden truth (best first). At each stop's alarm the session answers up to
  // BUDGET adaptive questions; with ⌈log₂⌉-scale budget the total order still
  // comes out EXACT — 6 pubs in ≤ 11 questions instead of all 15 pairs.
  const truth = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const BUDGET = 3;
  const st = { comparisons: [], pubPrefs: {}, visitedIds: [] };
  let questions = 0;
  for (const pub of truth) {
    st.visitedIds.push(pub);
    let asked = 0;
    while (asked < BUDGET) {
      const pair = nextPair(st.visitedIds, st.comparisons, pub);
      if (!pair) break;
      const win = truth.indexOf(pair.a) < truth.indexOf(pair.b) ? 'a' : 'b';
      recordComparison(st, pair.a, pair.b, win, 1000 + questions);
      questions++;
      asked++;
    }
  }
  assert.deepStrictEqual(deriveOrder(st.visitedIds, st.comparisons), truth, 'exact total order from ≤3 questions per alarm');
  assert.ok(questions <= 11, 'question count ' + questions + ' — adaptive, not brute force');
});

// ---- v0.10.0 item 2: bandSlots — the d3 graph's slot geometry (pure) ---------
console.log('rankinggraph.js: v0.10.0 bandSlots — slot targets for the d3 force graph');
ok('bandSlots — empty and garbage bands → empty nodes and columns', () => {
  assert.deepStrictEqual(bandSlots([], 640, 400), { nodes: [], bandX: [] });
  assert.deepStrictEqual(bandSlots(null, 640, 400), { nodes: [], bandX: [] });
});
ok('bandSlots — one entry per pub, in band order; band index + unranked flag ride along', () => {
  const bs = [
    { pubs: ['a', 'b'], unranked: false },
    { pubs: ['c'], unranked: false },
    { pubs: ['d', 'e'], unranked: true },
  ];
  const { nodes } = bandSlots(bs, 640, 400);
  assert.deepStrictEqual(nodes.map((n) => n.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepStrictEqual(nodes.map((n) => n.band), [0, 0, 1, 2, 2]);
  assert.deepStrictEqual(nodes.map((n) => n.unranked), [false, false, false, true, true]);
});
ok('bandSlots — columns strictly increase (best left); a single band centres the plot', () => {
  const bs = [
    { pubs: ['a'], unranked: false },
    { pubs: ['b'], unranked: false },
    { pubs: ['c'], unranked: false },
  ];
  const { bandX } = bandSlots(bs, 640, 400);
  assert.ok(bandX[0] < bandX[1] && bandX[1] < bandX[2], 'columns increase left → right');
  const one = bandSlots([{ pubs: ['a'], unranked: false }], 640, 400);
  assert.strictEqual(one.bandX.length, 1);
  assert.ok(Math.abs(one.bandX[0] - 320) < 1e-9, 'a single band centres');
});
ok('bandSlots — fan slots evenly spaced top → bottom, every node inside the padding', () => {
  const { nodes } = bandSlots([{ pubs: ['a', 'b', 'c', 'd'], unranked: false }], 640, 400);
  const ys = nodes.map((n) => n.y);
  assert.ok(ys.every((y, i) => i === 0 || y > ys[i - 1]), 'top → bottom in pub order');
  const gaps = ys.slice(1).map((y, i) => y - ys[i]);
  assert.ok(gaps.every((g) => Math.abs(g - gaps[0]) < 1e-9), 'even spacing');
  for (const n of nodes) {
    assert.ok(n.x >= 40 && n.x <= 600, `x ${n.x} inside padding`);
    assert.ok(n.y >= 24 && n.y <= 356, `y ${n.y} inside padding`);
  }
});
ok('bandSlots — custom padding respected; deterministic; feeds end-to-end from bands()', () => {
  const bs = [{ pubs: ['a', 'b'], unranked: false }];
  const pad = { left: 100, right: 100, top: 50, bottom: 50 };
  const r1 = bandSlots(bs, 800, 500, pad);
  assert.deepStrictEqual(r1, bandSlots(bs, 800, 500, pad), 'deterministic');
  assert.ok(r1.nodes.every((n) => n.x >= 100 && n.x <= 700 && n.y >= 50 && n.y <= 450));
  // end to end: one weak win (no lock) → both compared pubs share band 0;
  // the never-compared pub waits, muted, in the trailing unranked band.
  const comparisons = [{ a: 'p1', b: 'p2', win: 'a' }];
  const layout = bandSlots(bands(comparisons, ['p1', 'p2', 'p3']), 640, 400);
  assert.strictEqual(layout.nodes.length, 3);
  assert.strictEqual(layout.nodes.find((n) => n.id === 'p3').unranked, true);
  assert.strictEqual(layout.nodes.find((n) => n.id === 'p3').band, 1, 'unranked rides last');
  assert.ok(layout.nodes.filter((n) => !n.unranked).every((n) => n.band === 0));
  assert.ok(layout.bandX[0] < layout.bandX[1], 'ranked column left of the unranked one');
});

console.log('placematch.js: v0.8.0 pub↔candidate matching (pure)');

const CAND = (name, extra = {}) => ({ placeId: `pid-${name}`, name, ...extra });

ok('placematch: normalisation — case, punctuation, "&"→and, standalone "the" dropped', () => {
  assert.deepStrictEqual(tokenizeName('The Rose & Crown!'), ['rose', 'and', 'crown']);
  assert.deepStrictEqual(tokenizeName('  THE FALCON  '), ['falcon']);
  assert.deepStrictEqual(tokenizeName('Kelly\'s Arms'), ['kellys', 'arms'], 'apostrophes drop, both sides alike');
  assert.deepStrictEqual(tokenizeName(null), [], 'null → no tokens');
  assert.deepStrictEqual(tokenizeName('   '), []);
  // "theme" keeps its "the" — only the STANDALONE token drops.
  assert.deepStrictEqual(tokenizeName('The Theme Pub'), ['theme', 'pub']);
});

ok('placematch: exact match (case/punctuation-insensitive) scores 1 and wins', () => {
  const pub = { id: 'p1', name: 'The Falcon' };
  const cands = [CAND('falcon pub ltd'), CAND('THE FALCON')];
  const m = matchCandidate(pub, true, cands);
  assert.strictEqual(m, cands[1], 'the exact canonical match wins');
  assert.strictEqual(nameScore('The Falcon', 'THE FALCON'), 1);
});

ok('placematch: fuzzy containment — "The Rose" matches "Rose & Crown" (the spec case)', () => {
  const pub = { id: 'p1', name: 'The Rose' };
  const cands = [CAND('Rose & Crown'), CAND('The King\'s Head')];
  const m = matchCandidate(pub, true, cands);
  assert.strictEqual(m, cands[0], 'the pub name is contained in the candidate name');
  // "&" ≡ "and" — the same pub matches both spellings.
  assert.ok(nameScore('The Rose', 'Rose & Crown') >= MIN_SCORE);
  assert.ok(nameScore('The Rose', 'Rose and Crown') >= MIN_SCORE);
  assert.strictEqual(nameScore('The Rose', 'Rose & Crown'), nameScore('The Rose', 'Rose and Crown'),
    '& and "and" normalise alike');
  // The classic variant: "The Old Bell" ⊆ "Old Bell Inn".
  assert.ok(matchCandidate({ name: 'The Old Bell' }, true, [CAND('Old Bell Inn')]));
});

ok('placematch: wrong-town rejection — found=false rejects even a perfect name', () => {
  const pub = { id: 'p1', name: 'The Rose' };
  const cands = [CAND('The Rose', { rating: 4.9 })];
  assert.strictEqual(matchCandidate(pub, false, cands), null,
    'nothing within 2 km (the Worker\'s gate) → no match, whatever the name says');
  // found undefined (older contract) → no gate, name matching proceeds.
  assert.ok(matchCandidate(pub, undefined, cands), 'a missing found flag does not block a name match');
});

ok('placematch: null/garbage candidates and names → null, never a crash', () => {
  assert.strictEqual(matchCandidate({ name: 'The Rose' }, true, []), null, 'empty list');
  assert.strictEqual(matchCandidate({ name: 'The Rose' }, true, null), null, 'null list');
  assert.strictEqual(matchCandidate({ name: 'The Rose' }, true, 'nope'), null, 'non-array');
  const garbage = [null, undefined, 42, 'The Rose', { noName: 1 }, { name: null }, { name: '   ' }];
  assert.strictEqual(matchCandidate({ name: 'The Rose' }, true, garbage), null, 'all-garbage list');
  // A garbage entry sitting BEFORE the real match is skipped, not fatal.
  const m = matchCandidate({ name: 'The Rose' }, true, [null, 7, CAND('The Rose')]);
  assert.ok(m, 'the valid candidate after garbage still matches');
  // A pub with no usable name never matches.
  assert.strictEqual(matchCandidate({ name: null }, true, [CAND('The Rose')]), null);
  assert.strictEqual(matchCandidate(null, true, [CAND('The Rose')]), null);
});

ok('placematch: below-threshold names → null (no confident match)', () => {
  assert.strictEqual(matchCandidate({ name: 'The Rose' }, true, [CAND('Falcon Hotel')]), null);
  // The blend case: one shared token + edit distance — "Red Lion" vs "Red Line
  // Hotel" scores ≈0.375 (0.5·⅓ Jaccard + 0.5·~0.5 edit), under 0.55.
  assert.strictEqual(matchCandidate({ name: 'The Red Lion' }, true, [CAND('Red Line Hotel')]), null);
});

ok('placematch: best-of — the strongest candidate wins over weaker ones', () => {
  const pub = { name: 'The Falcon' };
  const weak = CAND('Falcon & Dragon');
  const strong = CAND('The Falcon');
  const m = matchCandidate(pub, true, [weak, strong]);
  assert.strictEqual(m, strong, 'the exact match beats the partial one');
});

ok('placematch: deterministic tie-break — equal scores keep the FIRST candidate, repeatable', () => {
  const pub = { name: 'The Falcon' };
  const first = CAND('The Falcon', { placeId: 'first' });
  const second = CAND('The Falcon', { placeId: 'second' });
  const cands = [first, second];
  assert.strictEqual(matchCandidate(pub, true, cands), first, 'ties keep the Worker\'s order');
  // Same input twice → same answer (no randomness, no clocks).
  assert.strictEqual(matchCandidate(pub, true, cands), matchCandidate(pub, true, cands));
  // Reversed order → the other one wins (order matters, deterministically).
  assert.strictEqual(matchCandidate(pub, true, [second, first]), second);
});

console.log('placeratings.js: v0.8.0 session cache + fetch orchestration (injectable)');

const R_PUB = { id: 'node/1', name: 'The Falcon', lat: 51.5, lng: -0.1 };
const rFakeSession = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
};
const rCand = (name, extra = {}) => ({
  placeId: `pid-${name}`, name, rating: 4.3, userRatingsTotal: 1234,
  businessStatus: 'OPERATIONAL', mapsUrl: 'https://maps.google.com/?x', ...extra,
});
const rRes = (data, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => data });

await okAsync('placeratings: match flow — fetches, narrows to display fields, caches; second call is free', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; return rRes({ found: true, candidates: [rCand('The Falcon')] }); };
  const e1 = await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e1.status, 'match');
  assert.strictEqual(e1.match.placeId, 'pid-The Falcon');
  assert.strictEqual(e1.match.rating, 4.3);
  assert.strictEqual(e1.match.userRatingsTotal, 1234);
  assert.strictEqual(e1.match.mapsUrl, 'https://maps.google.com/?x');
  assert.ok(Number.isFinite(e1.at), 'the entry carries its timestamp');
  // TOS surface: Google's name/address are NOT kept in the cached match.
  assert.ok(!('name' in e1.match) && !('address' in e1.match), 'name/address dropped — minimal surface');
  const e2 = await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e2, e1, 'the cached entry comes back');
  assert.strictEqual(calls, 1, 'no second request');
});

await okAsync('placeratings: wire shape — POST JSON, lon (never lng) on the wire, address when present', async () => {
  resetRatingsStore();
  let url = null;
  let init = null;
  const fetchImpl = async (u, i) => { url = u; init = i; return rRes({ found: true, candidates: [rCand('The Falcon')] }); };
  await ensureRatings({ ...R_PUB, address: '1 High St' }, 'https://w.dev/lookup', { fetchImpl });
  assert.strictEqual(url, 'https://w.dev/lookup');
  assert.strictEqual(init.method, 'POST');
  assert.strictEqual(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body);
  assert.deepStrictEqual(body, { name: 'The Falcon', lat: 51.5, lon: -0.1, address: '1 High St' });
  assert.ok(!('lng' in body), 'lon on the wire — never lng');
});

await okAsync('placeratings: no name match → notFound, cached (no retry)', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; return rRes({ found: true, candidates: [rCand('Completely Different')] }); };
  const e1 = await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e1.status, 'notFound');
  assert.strictEqual(e1.match, null);
  await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(calls, 1, 'the notFound is cached for the session');
});

await okAsync('placeratings: found=false → notFound even with a perfect name (Worker distance gate)', async () => {
  resetRatingsStore();
  const fetchImpl = async () => rRes({ found: false, candidates: [rCand('The Falcon', { rating: 4.9 })] });
  const e = await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e.status, 'notFound', 'wrong town — nothing within 2 km');
});

await okAsync('placeratings: network failure → error entry, cached for the session (no retry storm)', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('network down'); };
  const e1 = await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e1.status, 'error', 'infra failure ≠ notFound');
  const e2 = await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e2.status, 'error');
  assert.strictEqual(calls, 1, 'a failed fetch is never retried within the session');
});

await okAsync('placeratings: HTTP error (429/500) → error entry, cached', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; return rRes({ error: 'daily call limit reached' }, false); };
  const e1 = await ensureRatings({ id: 'node/2', name: 'The Rose', lat: 51.5, lng: -0.1 }, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e1.status, 'error');
  await ensureRatings({ id: 'node/2', name: 'The Rose', lat: 51.5, lng: -0.1 }, 'https://w.dev', { fetchImpl });
  assert.strictEqual(calls, 1, 'the failure sticks for the session');
});

await okAsync('placeratings: garbage response body → error (not notFound), cached', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; return rRes({ nonsense: true }); };
  const e1 = await ensureRatings({ id: 'node/3', name: 'The Rose', lat: 51.5, lng: -0.1 }, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e1.status, 'error', 'a body without candidates is infra trouble, not a verdict');
  await ensureRatings({ id: 'node/3', name: 'The Rose', lat: 51.5, lng: -0.1 }, 'https://w.dev', { fetchImpl });
  assert.strictEqual(calls, 1);
});

await okAsync('placeratings: dedupe — concurrent calls for one pub share ONE request', async () => {
  resetRatingsStore();
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetchImpl = async () => { calls++; await gate; return rRes({ found: true, candidates: [rCand('The Falcon')] }); };
  const p1 = ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  const p2 = ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  release();
  const [e1, e2] = await Promise.all([p1, p2]);
  assert.strictEqual(calls, 1, 'one in-flight request per pub');
  assert.strictEqual(e1, e2, 'both callers get the same entry');
});

await okAsync('placeratings: nameless pub → notFound WITHOUT spending a call', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; return rRes({ found: true, candidates: [] }); };
  const e = await ensureRatings({ id: 'node/4', name: null, lat: 51.5, lng: -0.1 }, 'https://w.dev', { fetchImpl });
  assert.strictEqual(e.status, 'notFound', 'an unnamed pub can never match');
  assert.strictEqual(calls, 0, 'no Worker call for a pub that cannot match');
});

await okAsync('placeratings: workerUrl empty → null, no fetch (feature off is structural)', async () => {
  resetRatingsStore();
  let calls = 0;
  const fetchImpl = async () => { calls++; return rRes({ found: true, candidates: [] }); };
  assert.strictEqual(await ensureRatings(R_PUB, '', { fetchImpl }), null);
  assert.strictEqual(await ensureRatings(R_PUB, null, { fetchImpl }), null);
  assert.strictEqual(calls, 0);
});

await okAsync('placeratings: session persistence — entries survive a simulated reload via sessionStorage', async () => {
  resetRatingsStore();
  globalThis.sessionStorage = rFakeSession();
  const fetchImpl = async () => rRes({ found: true, candidates: [rCand('The Falcon')] });
  await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  assert.ok(globalThis.sessionStorage.getItem('tspiy.ratings.v1'), 'written to sessionStorage (not localStorage)');
  dropRatingsCache(); // "page reload" — the in-memory cache goes, the session does not
  const e = ratingsEntry(R_PUB.id);
  assert.ok(e && e.status === 'match', 'the session result comes back after a reload');
  // In-memory fallback (no sessionStorage — Node / private mode): the entry
  // lives only in the Map and is gone on "reload".
  delete globalThis.sessionStorage;
  resetRatingsStore();
  await ensureRatings(R_PUB, 'https://w.dev', { fetchImpl });
  dropRatingsCache();
  assert.strictEqual(ratingsEntry(R_PUB.id), null, 'memory-only entries do not survive a reload');
});

await okAsync('placeratings: garbage sessionStorage entries are dropped on load (trust boundary)', async () => {
  resetRatingsStore();
  globalThis.sessionStorage = rFakeSession();
  globalThis.sessionStorage.setItem('tspiy.ratings.v1', JSON.stringify({
    'node/1': { status: 'banana', at: 1 },          // unknown status
    'node/2': { status: 'notFound', at: 'x' },     // garbage timestamp
    'node/3': 'not-an-entry',                      // garbage value
    'node/4': { status: 'error', at: 5 },          // the only valid one
  }));
  dropRatingsCache();
  assert.strictEqual(ratingsEntry('node/1'), null);
  assert.strictEqual(ratingsEntry('node/2'), null);
  assert.strictEqual(ratingsEntry('node/3'), null);
  assert.strictEqual(ratingsEntry('node/4').status, 'error');
  delete globalThis.sessionStorage;
  resetRatingsStore();
});

console.log('abbr.js: v0.9.0 deterministic pub abbreviation codes (item 1)');

ok('abbr: the standard — articles dropped, first two letters of the first two words', () => {
  assert.strictEqual(abbrCode('The Dun Cow'), 'DuCo');
  assert.strictEqual(abbrCode('Kings Arms'), 'KiAr');
  assert.strictEqual(abbrCode('The Old Bell'), 'OlBe');
  assert.strictEqual(abbrCode('A Kings Head'), 'KiHe'); // leading 'A' is an article too
  assert.strictEqual(abbrCode('The Duck & Dog'), 'DuDo');
});

ok('abbr: one word → its first two letters', () => {
  assert.strictEqual(abbrCode('Anchor'), 'An');
  assert.strictEqual(abbrCode('Ol'), 'Ol');
});

ok('abbr: punctuation is a separator', () => {
  assert.strictEqual(abbrCode("St. James's"), 'StJa'); // → [st, james, s]
  assert.strictEqual(abbrCode('The Duck & Dog'), 'DuDo');
});

ok('abbr: zero clean words → the RAW name’s first letters; none → P+hash(id)', () => {
  assert.strictEqual(abbrCode('The'), 'Th'); // article-only name
  assert.strictEqual(abbrCode('A'), 'A');
  assert.strictEqual(abbrCode('The A'), 'Th'); // all articles dropped → raw 'The A'
  const c = abbrCode('!!!', 'node/42');
  assert.match(c, /^P[a-z0-9]+$/, 'the id fallback is P + base36 digits');
  assert.strictEqual(c, abbrCode('— ??', 'node/42'), 'the fallback derives from the ID, not the name');
  assert.notStrictEqual(c, abbrCode('!!!', 'node/43'), 'different ids → different fallbacks');
});

ok('abbr ladder: v2 rescues the second pub on a shared v1 base', () => {
  const m = codesForPubs([
    { id: '1', name: 'Dunk Cow' },
    { id: '2', name: 'The Dun Cow' },
  ]);
  // alphabetical by FULL name: 'dunk cow' < 'the dun cow' → Dunk Cow keeps v1
  assert.strictEqual(m.get('1'), 'DuCo');
  // The Dun Cow walks to v2: w1[0:2] + w2[1:3] = Du + Ow
  assert.strictEqual(m.get('2'), 'DuOw');
});

ok('abbr ladder: v3 when v2 is unavailable (second word < 3 letters)', () => {
  const m = codesForPubs([
    { id: 'a', name: 'Dun Co' },
    { id: 'b', name: 'Dunk Co' },
  ]);
  assert.strictEqual(m.get('a'), 'DuCo');
  assert.strictEqual(m.get('b'), 'UnCo'); // v3 = w1[1:3] + w2[0:2]
});

ok('abbr ladder: v4 = v1 + alphabetical ordinal when v1–v3 are all taken', () => {
  const m = codesForPubs([
    { id: 'x', name: 'Dunk Co' },
    { id: 'y', name: 'Dun Co' },
    { id: 'z', name: 'Dunce Co' },
  ]);
  // alphabetical: 'Dun Co' < 'Dunce Co' < 'Dunk Co'
  assert.strictEqual(m.get('y'), 'DuCo');  // first keeps the standard code
  assert.strictEqual(m.get('z'), 'UnCo'); // second takes v3
  assert.strictEqual(m.get('x'), 'DuCo3'); // third: v1–v3 taken → v1 + ordinal 3
});

ok('abbr: codes are order-independent, unique, and cover pseudo-stop names', () => {
  const pubs = [
    { id: '1', name: 'The Dun Cow' },
    { id: '2', name: 'Dunk Cow' },
    { id: '3', name: 'Kings Arms' },
    { id: '4', name: 'The Kings Arms' }, // same v1 base as 3 → the ladder runs
    { id: '5', name: 'Anchor' },
    { id: '6', name: 'The Old Bell, est. 1899' },
    { id: '7', name: '!!!' },
    { id: '@dinner', name: 'Dinner (map point)' },
    { id: '@start', name: 'Start' },
  ];
  const m1 = codesForPubs(pubs);
  const m2 = codesForPubs([...pubs].reverse());
  assert.deepStrictEqual([...m1.entries()].sort(), [...m2.entries()].sort(),
    'the same map whatever the input order');
  const codes = [...m1.values()];
  assert.strictEqual(new Set(codes).size, codes.length, 'every code unique');
  assert.strictEqual(m1.get('3'), 'KiAr'); // 'kings arms' sorts before 'the kings arms'
  assert.strictEqual(m1.get('@start'), 'St');
  assert.strictEqual(m1.get('@dinner'), 'DiMa');
  assert.strictEqual(m1.get('6'), 'OlBe');
  assert.match(m1.get('7'), /^P/);
});

ok('abbr: degenerate inputs — empty set, missing/non-string names', () => {
  assert.strictEqual(codesForPubs([]).size, 0);
  const m = codesForPubs([{ id: 'q', name: null }, { id: 'r' }]);
  assert.match(m.get('q'), /^P/, 'a null name falls to the id fallback');
  assert.match(m.get('r'), /^P/, 'a missing name falls to the id fallback');
});

console.log('v0.9.0: the Find chain + off-route visibility (item 3)');

ok('migrate: offRouteView — saved values survive, garbage/missing → show', () => {
  assert.strictEqual(migratePersisted({}).offRouteView, 'show', 'old saves → the default');
  assert.strictEqual(migratePersisted({ offRouteView: 'dim' }).offRouteView, 'dim');
  assert.strictEqual(migratePersisted({ offRouteView: 'hide' }).offRouteView, 'hide');
  assert.strictEqual(migratePersisted({ offRouteView: 'banana' }).offRouteView, 'show', 'garbage → default');
  assert.strictEqual(migratePersisted({ offRouteView: null }).offRouteView, 'show');
});

ok('refindPool: stars + placeIds ride along by id; un-found ids lose them', () => {
  const oldPois = [
    { id: 'a', name: 'The A', placeId: 'pla_A' },
    { id: 'b', name: 'The B' },
    { id: 'c', name: 'The C', placeId: 'pla_C' },
  ];
  // The SAME area re-found: Overpass returns the same pubs WITHOUT placeIds.
  const fresh = [
    { id: 'a', name: 'The A' },
    { id: 'b', name: 'The B' },
    { id: 'c', name: 'The C' },
    { id: 'd', name: 'The D' }, // new in the pool
  ];
  const { pois, starredIds } = refindPool(fresh, oldPois, ['a', 'c', 'zz']);
  assert.deepStrictEqual(starredIds, ['a', 'c'], 'stars survive; the un-found id is dropped');
  assert.strictEqual(pois.find((p) => p.id === 'a').placeId, 'pla_A', 'the placeId rides along');
  assert.strictEqual(pois.find((p) => p.id === 'b').placeId, undefined, 'no placeId invented');
  assert.strictEqual(pois.find((p) => p.id === 'd').placeId, undefined, 'a new pub starts clean');
  // A DIFFERENT area: none of the old ids come back.
  const other = refindPool([{ id: 'x', name: 'The X' }], oldPois, ['a', 'c']);
  assert.deepStrictEqual(other.starredIds, [], 'a new area keeps no stars');
  assert.strictEqual(other.pois[0].placeId, undefined);
});

ok('refindPool: degenerate inputs', () => {
  assert.deepStrictEqual(refindPool([], null, null), { pois: [], starredIds: [] });
  const r = refindPool(
    [{ id: 'a', name: 'A', placeId: 'keep' }],
    [{ id: 'a', name: 'A', placeId: 'old' }],
    ['a'],
  );
  assert.strictEqual(r.pois[0].placeId, 'keep', 'a placeId the search DID return wins');
  assert.deepStrictEqual(r.starredIds, ['a']);
});

ok('chain v0.9.0: import → star → re-Find → plan — stars survive and the plan honours them', () => {
  // 1. A session stars its must-visits; pub 'a' carries a Google placeId;
  //    export the tour (the file embeds every referenced pub).
  clearAll();
  Object.assign(state, freshTarget());
  state.pois = [
    { id: 'a', name: 'The A', lat: 51.5, lng: -0.1, placeId: 'pla_A' },
    { id: 'b', name: 'The B', lat: 51.51, lng: -0.1 },
    { id: 'c', name: 'The C', lat: 51.52, lng: -0.1 },
  ];
  state.routeIds = ['b'];
  toggleStar('a');
  toggleStar('c');
  const text = JSON.stringify(buildTourExport(state));
  // 2. A fresh session imports the tour — stars and placeId come across.
  clearAll();
  Object.assign(state, freshTarget());
  const parsed = parseTourImport(text, []);
  assert.strictEqual(parsed.ok, true, parsed.error);
  applyTourImport(state, parsed);
  assert.deepStrictEqual(state.starredIds, ['a', 'c']);
  assert.strictEqual(state.pois.find((p) => p.id === 'a').placeId, 'pla_A',
    'the placeId came across in the file');
  // 3. Find re-runs in the SAME area: Overpass returns the same pubs, no
  //    placeIds (the v0.8.0 wrinkle). The stars and the placeId must ride
  //    along — the old doFindPubs wiped the stars wholesale (app.js:1412).
  const overpass = [
    { id: 'a', name: 'The A', lat: 51.5, lng: -0.1 },
    { id: 'b', name: 'The B', lat: 51.51, lng: -0.1 },
    { id: 'c', name: 'The C', lat: 51.52, lng: -0.1 },
  ];
  const adopted = refindPool(overpass, state.pois, state.starredIds);
  state.pois = adopted.pois;
  state.starredIds = adopted.starredIds;
  assert.deepStrictEqual(state.starredIds, ['a', 'c'], 'the stars survive the re-Find');
  assert.strictEqual(state.pois.find((p) => p.id === 'a').placeId, 'pla_A',
    'the ratings identity survives too');
  // 4. Plan: the starred pubs form the mandatory tier (planningSet's rule).
  //    A tight budget would drop 'c' on merit (40 min) — the star forces it
  //    in, and the non-starred 'b' is what gets dropped instead.
  const nodes = [{ id: 's', lat: 51.49, lng: -0.11 }, ...state.pois]; // depot leads
  const idx = (id) => nodes.findIndex((p) => p.id === id);
  const mandatory = state.starredIds.map(idx);
  const candidates = nodes.map((_, i) => i).filter((i) => i > 0 && !mandatory.includes(i));
  assert.deepStrictEqual(mandatory, [1, 3], 'a and c are the mandatory tier');
  assert.deepStrictEqual(candidates, [2], 'b is the only free candidate');
  const res = planTour(nodes, {
    mandatory, candidates,
    budget: { departureMin: 0, endMin: 55 }, dwellPerStop: 0,
    durationMatrix: costMatrix(3, [10, 10, 40], 999), // a=10, b=10, c=40 min
  });
  assert.strictEqual(res.feasible, true, 'the mandatory core (depot+a+c = 50) fits');
  assert.ok(res.included.includes(1) && res.included.includes(3), 'both stars are in the tour');
  assert.ok(!res.included.includes(2), 'the non-starred b is what gets dropped');
  assert.deepStrictEqual(res.dropped, [2]);
});

console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));