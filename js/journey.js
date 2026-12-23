// journey.js — the crawl's JOURNEY LOG: what actually happened, in order.
// v0.4.15 items 1/2/6. The log is `state.visitLog` — one entry per CLOSED
// stay {id, in, out} (v0.4.8 check-in/check-out; the crawl machine logs every
// stay: Start opens stop 1's stay, Hit the Road closes it, Arrived opens the
// next, Finish! closes the last). Travel legs are DERIVED, never recorded
// separately (no GPS): leg i runs from log[i].out to log[i+1].in — the gap
// between leaving one stop and arriving at the next. Distance is straight-line
// between the stops' coordinates (the walked path is not tracked).
//
// Everything here is PURE (no DOM) so the stats screen, the JSON/GPX exports
// and the unit tests share one source of truth.

import { haversine } from './geo.js';
import { DINNER_ID, START_ID } from './store.js';
import { deriveOrder } from './ranking.js';

// Resolve a logged stop id to {id, name, lat, lng} — found pubs by id, the two
// pseudo-stops (a hand-picked dinner point / map-point start) from their
// reservation. An id that no longer resolves (a pub removed by a later Find)
// keeps its id as the name and null coords: the stay is still real, the
// distance legs through it are simply unknown (counted in `legsMissing`).
export function resolveStop(state, id) {
  if (id === DINNER_ID) {
    const p = state.dinner && state.dinner.point;
    return p && Number.isFinite(p.lat) && Number.isFinite(p.lng)
      ? { id, name: 'Dinner (map point)', lat: p.lat, lng: p.lng }
      : { id, name: 'Dinner', lat: null, lng: null };
  }
  if (id === START_ID) {
    const sp = state.startPoint;
    return sp && Number.isFinite(sp.lat) && Number.isFinite(sp.lng)
      ? { id, name: 'Start (map point)', lat: sp.lat, lng: sp.lng }
      : { id, name: 'Start', lat: null, lng: null };
  }
  const pub = (state.pois || []).find((p) => p && p.id === id);
  if (pub) {
    const out = { id, name: pub.name || 'Unnamed pub', lat: pub.lat, lng: pub.lng };
    // v0.8.0: the Google place ID (the TOS-exempt keeper — ratings/names/
    // addresses never persist) rides through to the journey exports when the
    // pub has a matched one. Pseudo-stops never carry one.
    if (typeof pub.placeId === 'string' && pub.placeId) out.placeId = pub.placeId;
    return out;
  }
  return { id, name: id, lat: null, lng: null };
}

// The journey log as ordered stops: visitLog entries (chronological by
// construction — every entry is appended when a stay closes) with their
// resolved names/coords and dwell minutes. Pure — testable.
export function journeyLog(state) {
  return (state.visitLog || []).map((e, i) => ({
    order: i + 1,
    ...resolveStop(state, e.id),
    in: e.in,
    out: e.out,
    durMin: (e.out - e.in) / 60000,
  }));
}

// v0.4.16: the TRAVELLED legs — which consecutive-stop pairs count as
// travelled, for the map's dark-yellow progress overlay. A leg runs between
// CONSECUTIVE stops and counts as travelled as soon as its DESTINATION exists
// (its `in` is set = arrived), regardless of whether the destination's stay
// has closed: the OPEN stay (state.checkIn) joins the sequence as its last
// stop, so the leg INTO it darkens on ARRIVAL — matching the visited markers,
// which darken on check-in too (lead decision, v0.4.16). The leg stays dark
// when the stay closes (Hit the Road) and the next green leg arms on top. A
// pair whose stops don't BOTH resolve to coords (a pub removed by a later
// Find, a mid-crawl re-plan) is SKIPPED — never guessed, never a shortcut
// across the gap. Pure — testable.
// v0.4.18: in the DONE phase the WALK HOME joins the overlay — the circuit's
// final segment (last stop → the depot, state.startPoint: the coords the
// yellow line closes back to) is TRAVEL the crawl machine never logs, so
// Finish! darkens it too (user request). DISPLAY-ONLY: it is NOT a visitLog
// entry — crawlStats and the journey exports stay untouched. Skipped when the
// depot doesn't resolve or the last stop IS the depot (a degenerate
// single-stop crawl has nothing to walk home from).
export function travelledLegs(state) {
  const stops = journeyLog(state);
  // The open stay IS the next stop: arrived (its `in` is set), stay unclosed.
  if (state.checkIn) stops.push(resolveStop(state, state.checkIn.id));
  const legs = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (!Number.isFinite(a.lat) || !Number.isFinite(a.lng)
      || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) continue;
    legs.push({ from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng } });
  }
  if (state.crawlPhase === 'done' && stops.length) {
    const last = stops[stops.length - 1];
    const sp = state.startPoint;
    if (sp && Number.isFinite(sp.lat) && Number.isFinite(sp.lng)
      && Number.isFinite(last.lat) && Number.isFinite(last.lng)
      && !(last.lat === sp.lat && last.lng === sp.lng)) {
      legs.push({ from: { lat: last.lat, lng: last.lng }, to: { lat: sp.lat, lng: sp.lng } });
    }
  }
  return legs;
}

// v0.4.15 item 2: the crawl's STATS — pure arithmetic over the ordered stops
// (journeyLog output). Null when there is nothing logged.
//
//   stays        one per log entry; durMin = out − in (the logged duration)
//   legs         between CONSECUTIVE stops: travel minutes = next check-in −
//                previous check-out (the v0.4.9 measured-travel rule — the
//                machine closes a stay before the next opens, so legs never
//                run backwards; clamped at 0 anyway), km = straight-line
//                between the two stops' coords (null when either is unknown)
//   totals       totalMs = first check-in → last check-out; travelMs = sum of
//                leg minutes; distKm = sum of the KNOWN legs (legsMissing says
//                how many legs had no coords — the UI prefixes "~" then)
//   extremes     stay mean/max/min; longest/shortest leg (by time, with the
//                leg's distance alongside — "longest stretch" is quoted both
//                ways when the coords allow it)
export function crawlStats(stops) {
  if (!Array.isArray(stops) || stops.length === 0) return null;
  const stays = stops.map((s) => ({ id: s.id, name: s.name, durMin: s.durMin }));
  const legs = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const min = Math.max(0, (b.in - a.out) / 60000);
    const known = Number.isFinite(a.lat) && Number.isFinite(a.lng)
      && Number.isFinite(b.lat) && Number.isFinite(b.lng);
    legs.push({
      fromId: a.id, toId: b.id, fromName: a.name, toName: b.name,
      min, km: known ? haversine(a, b) : null,
    });
  }
  let staySum = 0;
  for (const s of stays) staySum += s.durMin;
  let travelMin = 0;
  let distKm = 0;
  let legsMissing = 0;
  for (const l of legs) {
    travelMin += l.min;
    if (l.km == null) legsMissing++;
    else distKm += l.km;
  }
  const byDur = (dir) => stays.reduce((best, s) =>
    (dir * s.durMin > dir * best.durMin ? s : best), stays[0]);
  const byTime = (dir) => legs.length
    ? legs.reduce((best, l) => (dir * l.min > dir * best.min ? l : best), legs[0])
    : null;
  return {
    pubsVisited: new Set(stops.map((s) => s.id)).size,
    stays: stays.length,
    totalMs: stops[stops.length - 1].out - stops[0].in,
    travelMs: travelMin * 60000,
    distKm,
    legsMissing,
    stayMeanMs: (staySum / stays.length) * 60000,
    stayMax: byDur(1),
    stayMin: byDur(-1),
    longestLeg: byTime(1),
    shortestLeg: byTime(-1),
  };
}

// ---- exports (v0.4.15 item 6) ---------------------------------------------

function iso(ms) {
  return new Date(ms).toISOString();
}

function escXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// The journey log as JSON — visited stops IN ORDER with times/durations
// (item 1's data) plus a summary. Blob + object URL download happens in
// app.js (DOM side); this stays pure.
// v0.6 item 3: the RANKED stops — the total order of everything visited this
// crawl (best first; js/ranking.js deriveOrder), each resolved to
// {id, name, lat, lng}. No comparisons → visit order (the engine's neutral
// rule); pseudo-stops (@dinner / @start) rank too if visited and compared.
// Pure — testable; shared by the ratings views and the JSON export.
export function rankedStops(state) {
  return deriveOrder(state.visitedIds || [], state.comparisons || [])
    .map((id) => resolveStop(state, id));
}

export function buildJourneyJson(state) {
  const stops = journeyLog(state);
  const stats = crawlStats(stops);
  return JSON.stringify({
    app: 'tspiy',
    kind: 'journey',
    schema: 2, // v0.6: + ranking (schema 1 had no ranking section)
    exportedAt: new Date().toISOString(),
    stops: stops.map((s) => ({
      order: s.order,
      id: s.id,
      name: s.name,
      lat: s.lat,
      lng: s.lng,
      // v0.8.0: the matched Google place ID, when the stop has one (only —
      // ratings/Google names/addresses are session-only and never exported).
      ...(s.placeId ? { placeId: s.placeId } : {}),
      checkIn: iso(s.in),
      checkOut: iso(s.out),
      durationMin: Math.round(s.durMin),
    })),
    // v0.6 item 3: the pairwise RANKING — the derived total order (best first,
    // names included so the file reads on its own) AND the raw comparison
    // records it came from (ties and timestamps survive for re-derivation).
    // No comparisons → order = visit order, comparisons = [] (honest empty).
    ranking: {
      order: rankedStops(state).map((s) => ({ id: s.id, name: s.name })),
      comparisons: Array.isArray(state.comparisons) ? state.comparisons : [],
    },
    summary: stats ? {
      pubsVisited: stats.pubsVisited,
      totalCrawlMin: Math.round(stats.totalMs / 60000),
      totalTravelMin: Math.round(stats.travelMs / 60000),
      totalDistKm: Math.round(stats.distKm * 100) / 100,
    } : null,
  }, null, 2);
}

// The journey log as GPX 1.1 — one <wpt> per logged stop, in order: name,
// human desc (stop number + dwell), the check-in <time>, and machine-readable
// order/duration in <extensions>. Stops whose coords no longer resolve are
// skipped (a <wpt> without lat/lon is invalid GPX). Pure — testable.
export function buildJourneyGpx(state) {
  const stops = journeyLog(state).filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  const wpts = stops.map((s) => `  <wpt lat="${s.lat}" lon="${s.lng}">
    <name>${escXml(s.name)}</name>
    <desc>Stop ${s.order}${s.durMin > 0 ? ` · ${Math.round(s.durMin)} min at this stop` : ''}</desc>
    <time>${iso(s.in)}</time>
    <extensions>
      <tspiy>
        <order>${s.order}</order>
        <durationMin>${Math.round(s.durMin)}</durationMin>${s.placeId ? `\n        <placeId>${escXml(s.placeId)}</placeId>` : ''}
      </tspiy>
    </extensions>
  </wpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TSPIY" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>Bar crawl — TSPIY journey</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
${wpts}
</gpx>
`;
}