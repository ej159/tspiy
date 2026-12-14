// Solver/geo sanity checks. Run: node test/solver.test.mjs
import assert from 'node:assert';
import {
  haversine, formatDistance, formatTime, circleToPolygon, KM_PER_MI,
} from '../js/geo.js';
import {
  distanceMatrix, planRoute, planFromPosition, suggestDrop, tourLength,
  prepMatrix, UNROUTABLE,
} from '../js/route.js';
import {
  validateRoadResponse, pubSetKey, getRoadMatrix, MAX_STOPS,
} from '../js/matrix.js';
import {
  state, migratePersisted, clearAll, toggleStar, removeFromRoute, addPubToRoute, moveToFront,
} from '../js/store.js';
import { computeOncrawl } from '../js/oncrawl.js';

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
  assert.ok(res.costKm > 1, 'D should cost a lot to reach, got ' + res.costKm);
});
ok('closely-packed pubs -> no meaningful detour', () => {
  const pos = { lat: 0, lng: 0 };
  const pubs = [
    { lat: 0, lng: 0.0004 }, { lat: 0, lng: 0.0008 }, { lat: 0, lng: 0.0012 },
  ];
  const res = suggestDrop(pos, pubs);
  assert.ok(res.costKm < 0.1, 'expected tiny detour, got ' + res.costKm);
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

console.log('store.js: stars + route mutations');
ok('starred pub cannot be removed until un-starred, then re-adds', () => {
  state.pois = [{ id: 'a', lat: 0, lng: 0 }, { id: 'b', lat: 1, lng: 1 }];
  state.routeIds = ['a', 'b'];
  state.starredIds = [];
  state.routeSolved = true;
  toggleStar('a');
  assert.ok(state.starredIds.includes('a'));
  assert.strictEqual(state.routeSolved, false, 'star toggle is a planning edit -> stale');
  assert.strictEqual(removeFromRoute('a'), false, 'removal must be refused while starred');
  assert.deepStrictEqual(state.routeIds, ['a', 'b']);
  toggleStar('a'); // un-star
  assert.strictEqual(removeFromRoute('a'), true);
  assert.deepStrictEqual(state.routeIds, ['b']);
  addPubToRoute('a'); // re-add from the dropdown
  assert.deepStrictEqual(state.routeIds, ['b', 'a']);
});
ok('edits mark stale; Go next (moveToFront) does not', () => {
  state.routeIds = ['a', 'b'];
  state.starredIds = [];
  state.routeSolved = true;
  moveToFront('b'); // "Go next": crawl progression, not a planning edit
  assert.deepStrictEqual(state.routeIds, ['b', 'a']);
  assert.strictEqual(state.routeSolved, true, 'Go next must not light up Solve');
  addPubToRoute('c'); // a real edit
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
  assert.strictEqual(out.solveBasis, 'crow');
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
ok('units: defaults to km, mi preserved, garbage → km; clearAll resets', () => {
  assert.strictEqual(migratePersisted({}).units, 'km');
  assert.strictEqual(migratePersisted({ units: 'mi' }).units, 'mi');
  assert.strictEqual(migratePersisted({ units: 'furlongs' }).units, 'km');
  state.units = 'mi';
  clearAll();
  assert.strictEqual(state.units, 'km');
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
    position: null,
  };
  const vm = computeOncrawl(st);
  assert.strictEqual(vm.visitedCount, 1, 'a removed pub must not inflate the progress counter');
  assert.strictEqual(vm.totalCount, 3);
  assert.strictEqual(vm.nextHop.id, 'b', 'visited head of the route is skipped');
  assert.strictEqual(vm.done, false);
});

console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));