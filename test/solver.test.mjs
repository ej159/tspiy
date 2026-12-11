// Solver/geo sanity checks. Run: node test/solver.test.mjs
import assert from 'node:assert';
import {
  haversine, formatDistance, formatTime, circleToPolygon,
} from '../js/geo.js';
import {
  distanceMatrix, planRoute, planFromPosition, suggestDrop, tourLength,
} from '../js/route.js';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  PASS', name); }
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

console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));