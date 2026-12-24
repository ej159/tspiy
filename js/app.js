// app.js — wires state, map, routing and the two screens together.
// `routeIds` (store.js) is the single source of truth for THE TOUR. v0.4.2:
// the planner is an ORIENTEERING planner — "Plan tour" SELECTS the max-count
// subset of the candidate pool (found − excluded − role-locked) that fits the
// start→finish-by budget and writes the tour into routeIds. v0.4.10: Drive is
// the default kind of distance — the Plan tour button tries the OSRM road
// matrix first and falls back to crow. v0.4.11: the TSP full-tour planner is
// the DEFAULT solver (OP one tap away); GPS/position is gone — the current
// tour stop IS the location. v0.4.12: Find fills the pool only — no route
// until Plan tour; dropped pubs get per-row undrop/star actions.

import {
  state, save, load, clearAll, pubById, refindPool,
  isStarred, toggleStar, isPinned, togglePin, includePub, excludePub, moveToFront, markRouteStale,
  DINNER_ID, START_ID, DEFAULT_DWELL_START, DEFAULT_DWELL_DINNER,
  setStartPoint, clearStartPoint, setStartPlan, setEndTime, setDinner, removeDinner,
  isDinnerStopId, isRoleLocked, startPoiId, planFindMessage,
} from './store.js';
import { findPubs } from './overpass.js';
import { planRoute, solveWithFallback, simulateRoute, MAX_PLAN_PUBS } from './route.js';
import { getRoadMatrix, cachedMatrixFor, projectedMatrixFor } from './matrix.js';
import { routeGeomKey, cachedRouteGeometry, fetchRouteGeometry, matchRoadLeg } from './geometry.js';
import {
  haversine, travelMinutes, formatDistance, formatTime, formatClock, parseClock,
  wrapPastMidnight, circleToPolygon, pointInPolygon, geoHref,
} from './geo.js';
import {
  computeOncrawl, routeOrderFrom, skipPub, unskipPub, dinnerSlack,
  unvisit, travelAlarm,
  stayTimerText, travelTimerText, travelBetweenLog, crawlElapsedText,
  extensionWarning,
  crawlButton, crawlStart, crawlArrive, crawlHitRoad, crawlFinish,
} from './oncrawl.js';
import { journeyLog, crawlStats, travelledLegs, buildJourneyJson, buildJourneyGpx, resolveStop, rankedStops } from './journey.js';
import {
  recordComparison, undoComparison, deriveOrder, nextPair, pairKey, validComparison, prefScore,
  autoFillPair, // v0.10.4 item 2: the A/B auto-fill decision (pure, unit-tested)
} from './ranking.js';
import { bands, winArrows, pubStats, bandSlots } from './rankinggraph.js'; // v0.7.0: the ranking graph layer (bands + win arrows over the engine); v0.10.0: bandSlots — the d3 graph's deterministic slot targets
import { codesForPubs } from './abbr.js'; // v0.9.0: deterministic pub codes for the Rank tab's matrix axes + graph nodes
import { ensureRatings, ratingsEntry } from './placeratings.js'; // v0.8.0: Google ratings — session cache + lazy fetch
import { launchConfetti } from './confetti.js';
import { buildTourExport, parseTourImport, applyTourImport } from './tourfile.js';
import {
  initMap, setDraft, clearDraft, showArea, renderPois, renderRoute, renderSpecial,
  renderSelection, renderTravelLeg, renderTravelledLegs, fitArea, fitPubs, resetView,
} from './map.js';

const $ = (s) => document.querySelector(s);

// ---- transient UI state (not persisted) ---------------------------------
let drawMode = null;        // null | 'polygon' | 'circle'
let draftPoints = [];       // {lat,lng} while drawing a polygon
let draftCenter = null;     // {lat,lng} while drawing a radius
let draftRadius = 500;      // metres
let loading = false;
let findMessage = '';
let markerKey = '';         // skip marker re-render when nothing changed
let pubFilter = '';         // search-bar filter for the pub dropdown (transient)
let clearArmed = false;     // "clear all": first click arms, second click confirms
let clearArmTimer = null;
let endArmed = false;       // v0.5 item f: "end crawl": first click arms, second confirms
let endArmTimer = null;
let flashTimer = null;
let pickStart = false;      // planner: next map tap sets the start point
let pickDinner = false;     // planner: next map tap sets a hand-picked dinner point
let dinnerFormOpen = false; // planner: dinner card shows the picker even with no reservation yet
let solving = false;        // a Drive solve is in flight
let solvePhase = null;      // v0.10.0: live phase text while a plan runs (null = idle)
let matrixHint = null;      // visible "OSRM slow — using straight-line estimate" hint
let selectedPoiId = null;   // on-crawl: pub picked for the Location card
let rankA = null;           // v0.7.0: the pending comparison's LEFT pub (or null). v0.10.4 item 1: no picker — tap-to-load only.
let rankB = null;           // v0.7.0: the pending comparison's RIGHT pub (or null)
// v0.10.4 item 2: pairKeys the user SKIPPED ("not this pair") — excluded from
// the next suggestion (nextPair's skipKeys) and from the matrix's dashed
// outline. Transient; cleared by the next answer ("until the next answer") and
// by a view switch (the same transient session as A/B resets).
let rankSkipped = new Set();
// v0.10.0 item 2: the d3 ranking graph's live state — { sim, sig, svgSel, zoom,
// posById } while a chart is drawn, null otherwise. ONE simulation at a time:
// every redraw stops the previous one (no leaked timers). sig = the structural
// fingerprint (bands + arrows) — it changes on a new answer (reheat) and not
// on an A/B toggle (dormant). rankLastDragEnd: d3 suppresses the click that
// follows a MOUSE drag itself, but a TOUCH drag can still fire one — the click
// handler ignores any click this close after a drag ends (tap-to-load guard).
let rankChart = null;
let rankLastDragEnd = 0;
let crawlStartMinutes = nowMinutes(); // crawl start time (default: now, editable)
let lastPlan = null;        // v0.4.2: the last Plan tour's report (transient):
                            // { droppedIds, reason, violation, feasible, fellBack } —
                            // what was dropped, why a plan is infeasible, and the
                            // TSP→OP hand-off trigger if one fired ('budget' |
                            // 'too-many-pubs'; v0.4.11, v0.10.5). Not
                            // persisted: re-planning regenerates it.

function nowMinutes() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

// ---- boot ---------------------------------------------------------------

load();
// The start's target time (startPlan.targetTime — which absorbed the old
// crawl-start-time input in v0.4.1) wins over "now" on reload.
if (state.startPlan && state.startPlan.targetTime) {
  const m = parseClock(state.startPlan.targetTime);
  if (m != null) crawlStartMinutes = m;
}

initMap($('#map'), {
  onMapClick: (latlng) => {
    if (pickStart) {
      pickStart = false;
      setStartPoint(latlng.lat, latlng.lng);
      save();
      render();
    } else if (pickDinner) {
      pickDinner = false;
      setDinner(null, { lat: latlng.lat, lng: latlng.lng });
      save();
      render();
    } else if (drawMode === 'polygon') {
      draftPoints.push({ lat: latlng.lat, lng: latlng.lng });
      setDraft({ mode: 'polygon', points: draftPoints });
      render();
    } else if (drawMode === 'circle') {
      draftCenter = { lat: latlng.lat, lng: latlng.lng };
      setDraft({ mode: 'circle', center: draftCenter, radius: draftRadius });
      render();
    }
  },
  // Draft-shape handles moved: panel text may need updating.
  onDraftChanged: () => render(),
  onDraftRadiusEnd: (radiusM) => {
    draftRadius = radiusM;
    render();
  },
  // Confirmed-area handles moved: geometry already mutated state.area in place.
  onAreaEdit: () => {
    if (!state.area) return;
    const dropped = pruneRouteToArea();
    save();
    render();
    if (dropped) {
      flashHint(`${dropped} stop${dropped === 1 ? '' : 's'} outside the new area — dropped from the route.`);
    }
  },
});

if (state.area) {
  fitArea(state.area);
} else if (state.pois.length) {
  fitPubs(state.pois);
}

$('#panel').addEventListener('click', onPanelClick);
$('#radius-slider').addEventListener('input', (e) => {
  draftRadius = Number(e.target.value);
  $('#radius-label').textContent = formatRadius(draftRadius);
  if (drawMode === 'circle' && draftCenter) {
    setDraft({ mode: 'circle', center: draftCenter, radius: draftRadius });
  }
});
$('#mode-planner').addEventListener('click', () => setMode('planner'));
$('#mode-oncrawl').addEventListener('click', () => setMode('oncrawl'));
$('#mode-rank').addEventListener('click', () => setMode('rank')); // v0.7.0 item 1: the always-available Rank tab
// v0.10.0 item 2: the graph's canvas is now PIXEL-sized (d3-zoom's pointer maths
// is exact only at 1:1), so a resize re-renders while the Rank view is up —
// debounced. Node positions seed from the previous layout (elastic continuity)
// and the zoom transform lives on the svg element, so both survive the redraw.
let rankResizeTimer = null;
window.addEventListener('resize', () => {
  if (state.mode !== 'rank' || !rankChart) return;
  clearTimeout(rankResizeTimer);
  rankResizeTimer = setTimeout(() => { render(); }, 250);
});
$('#pub-search').addEventListener('input', (e) => {
  pubFilter = e.target.value;
  render();
});

// ---- start + dinner card inputs (static shells live in index.html) ----

const clampDwell = (n) => (Number.isFinite(n) ? Math.min(600, Math.max(0, Math.round(n))) : 0);

// Start spot: a found pub from the list (v0.4.1 — mirrors the dinner picker).
$('#start-poi').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!v) return;
  const pub = pubById(v);
  if (!pub) return;
  if (!setStartPoint(pub.lat, pub.lng, pub.id)) {
    flashHint('That pub is already the dinner spot — one pub, one role.');
  }
  save();
  render();
});
// Start target time: absorbs the old crawl-start-time input (v0.4.1). The
// simulation departs the start at this time + the start dwell.
$('#start-target-time').addEventListener('change', (e) => {
  setStartPlan({ targetTime: e.target.value || null });
  const m = parseClock(e.target.value);
  if (m != null) crawlStartMinutes = m;
  save();
  render();
});
// Finish-by (v0.4.2): you must be able to DEPART the last pub by then — travel
// + every dwell counted up to that point (the walk home is untimed but still
// minimised). Default midnight; a time behind the start is read as the next day
// (midnight-wrap-safe, like the dinner window).
$('#end-time').addEventListener('change', (e) => {
  setEndTime(e.target.value || null);
  save();
  render();
});
$('#start-dwell-slider').addEventListener('input', (e) => {
  setStartPlan({ dwell: Number(e.target.value) });
  save();
  renderStartCard();
});
$('#start-dwell-num').addEventListener('change', (e) => {
  setStartPlan({ dwell: clampDwell(Number(e.target.value)) });
  save();
  render();
});

$('#dinner-poi').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!v) return;
  if (!setDinner(v, null)) { // a found pub as the dinner spot
    flashHint('That pub is already the start point — one pub, one role.');
    return;
  }
  save();
  render();
});
// v0.4.3: the map popup's role buttons (▶️ / 🍽️ — wired in map.js) take the
// SAME role-assignment path as the list pickers above: same guards, same
// flash feedback, same pool exclusion. A role the pub already holds acts as
// clear (toggle off), matching the star toggle pattern. The v0.4.5 ☆/★ star
// button takes the same path as the list's star (the 'toggle-star' action):
// toggleStar + save + render, nothing else.
function popupRoleAction(pub, role) {
  if (role === 'start') {
    if (startPoiId() === pub.id) {
      clearStartPoint();
    } else if (!setStartPoint(pub.lat, pub.lng, pub.id)) {
      flashHint('That pub is already the dinner spot — one pub, one role.');
    }
  } else if (role === 'dinner') {
    if (isDinnerStopId(pub.id)) {
      removeDinner();
    } else if (!setDinner(pub.id, null)) {
      flashHint('That pub is already the start point — one pub, one role.');
    }
  } else if (role === 'star') {
    toggleStar(pub.id);
  }
  save();
  render();
}
$('#dinner-target-time').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.targetTime = e.target.value || null;
  save();
  renderDinnerCard();
});
$('#dinner-range-start').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.rangeStart = e.target.value || null;
  save();
  renderDinnerCard();
});
$('#dinner-range-end').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.rangeEnd = e.target.value || null;
  save();
  renderDinnerCard();
});
// v0.4.9 item 2: "Per stop" — THE per-stop dwell. It lives at the bottom of
// the start card now (one input, one source: state.dwellPerStop) and is BOTH
// the plan's budget dwell AND the check-in countdown's planned time. The
// dinner card no longer owns it (it was dinner-only, editable only with a
// reservation — now always visible and always the same value everywhere).
$('#dwell-stop-slider').addEventListener('input', (e) => {
  state.dwellPerStop = Number(e.target.value);
  save();
  renderStartCard();
});
$('#dwell-stop-num').addEventListener('change', (e) => {
  state.dwellPerStop = clampDwell(Number(e.target.value));
  save();
  render();
});
$('#dwell-dinner-slider').addEventListener('input', (e) => {
  if (!state.dinner) return;
  state.dinner.dwellDinner = Number(e.target.value);
  save();
  renderDinnerCard();
});
$('#dwell-dinner-num').addEventListener('change', (e) => {
  if (!state.dinner) return;
  state.dinner.dwellDinner = clampDwell(Number(e.target.value));
  save();
  render();
});

// v0.4.8: crawl settings — the minimal surface (stay alarm threshold). No
// framework: clamped inline, persisted with the rest of the state. v0.4.9:
// the "Planned dwell" input is GONE from here — the check-in countdown reads
// state.dwellPerStop (the start card's "Per stop" input). v0.4.11: GPS auto
// check-in is GONE with GPS — the manual big button is the only way in.
$('#set-stayalarm').addEventListener('change', (e) => {
  const n = Number(e.target.value);
  state.crawlSettings.stayAlarmMin = Number.isFinite(n) ? Math.min(60, Math.max(1, Math.round(n))) : 5;
  save();
  render();
});

// v0.8.0 item 1: the Google-ratings Worker URL (Plan pane → "Google ratings ▾").
// Trimmed on save; '' = the feature is fully off. A change re-renders so the
// badges and the "Google Maps" credits appear/disappear with it. The input is
// synced from state in renderPlanner (setInput never clobbers a focused field).
$('#set-worker-url').addEventListener('change', (e) => {
  state.ratingsWorkerUrl = e.target.value.trim();
  save();
  render();
});

// v0.4.15 item 7: tour import — file picker → parse + validate (version,
// shape, pub references) → apply ONLY a fully-valid file, so a bad or
// mismatched file is refused with a clear reason and NEVER corrupts state
// halfway. A valid file REPLACES the tour (pubs merge by id; crawl progress
// resets with the old tour).
$('#import-tour-file').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  let text;
  try {
    text = await file.text();
  } catch (err) {
    flashHint(`Import refused — could not read that file (${err.message}).`);
    return;
  }
  const result = parseTourImport(text, state.pois);
  if (!result.ok) {
    flashHint(`Import refused — ${result.error}.`);
    return;
  }
  applyTourImport(state, result);
  selectedPoiId = null;
  lastPlan = null;
  markerKey = '';
  save();
  render();
  const routePubs = state.routeIds.map((id) => pubById(id)).filter(Boolean);
  if (routePubs.length) fitPubs(routePubs); // the imported tour may be elsewhere on the map
  flashHint(`Tour imported — ${state.routeIds.length} stop${state.routeIds.length === 1 ? '' : 's'}. Plan tour re-solves it against your current pubs whenever you like.`);
});

render();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js')
      // v0.4.12: check for an update on EVERY load (the browser throttles its
      // own checks to ~24 h — a tab open for days would miss deploys).
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => { /* offline shell is best-effort */ });
  });
  // v0.4.12: ONE reload serves a new shell. The SW skips waiting and claims
  // clients, so an update takes control of this page mid-session — reload ONCE
  // so the fresh index.html/app.js are actually served (before, the user had
  // to know to reload, and a failed install meant reloading never helped).
  // Guarded: only a real UPDATE reloads (a controller must have existed at
  // load — the first install claims too, but its shell is already fresh), and
  // only once per page load.
  const hadController = !!navigator.serviceWorker.controller;
  let updateReloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || updateReloaded) return;
    updateReloaded = true;
    location.reload();
  });
}

// v0.4.8: the dwell timer ticks live while a stay is open (countdown +
// elapsed; the "drink up" alarm class flips when the threshold is crossed).
// v0.4.9: the travel-leg timer ticks the same way while no stay is open
// (elapsed since check-out + the planned-leg countdown). The LATE alarm is
// time-triggered too, so the tick fires ONE render when the travel deadline
// crosses unmet (the flag stops per-second re-renders; any user action
// re-renders anyway).
let alarmFiredFor = 0;
// v0.5 item b: the stay-alarm sound — ONE short beep per alarm ONSET (the
// false→true transition, tracked here), never per second. WebAudio, lazily
// created and mobile-safe: no autoplay — the context is created/resumed inside
// the beep, and by alarm time the user has tapped Start / Hit the Road, so the
// browser allows it to run; if it still refuses, the beep is silently skipped
// (the red pulsing visual is the required minimum). Threshold logic stays in
// stayTimerText (pure, tested).
let alarmCtx = null;
let prevStayAlarm = false;
function beepAlarm() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    alarmCtx = alarmCtx || new AC();
    if (alarmCtx.state === 'suspended') alarmCtx.resume();
    const t0 = alarmCtx.currentTime;
    const osc = alarmCtx.createOscillator();
    const gain = alarmCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.25);
    osc.connect(gain);
    gain.connect(alarmCtx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.3);
  } catch (e) { /* no sound allowed — the visual alarm stands */ }
}
setInterval(() => {
  const el = document.querySelector('#checkin-timer');
  if (el && state.checkIn) {
    const t = stayTimerText(state, Date.now());
    el.textContent = (t.alarm ? '🍻 ' : '') + t.txt;
    el.classList.toggle('alarm', t.alarm);
    if (t.alarm && !prevStayAlarm) {
      beepAlarm(); // onset only, once per alarm
      // v0.7.0 item 3: the v0.6 alarm-onset ranking prompt is retired — the
      // Rank tab carries comparisons any time. The beep and the red pulse
      // (the .alarm class above) stay: they ARE the stay alarm.
    }
    prevStayAlarm = t.alarm;
  } else {
    prevStayAlarm = false;
  }
  // v0.5 item b: the whole-crawl elapsed line ticks too (persisted source).
  const cel = document.querySelector('#crawl-elapsed');
  if (cel && state.crawlStartedAt) {
    const e = crawlElapsedText(state, Date.now());
    if (e.started) cel.textContent = `Crawl elapsed ${e.txt}`;
  }
  const tel = document.querySelector('#travel-timer');
  if (tel && !state.checkIn && state.travelDue) {
    const t = travelTimerText(state, Date.now());
    if (t) {
      tel.textContent = t.txt;
      tel.classList.toggle('warn', t.over);
    }
  }
  const td = state.travelDue;
  const met = td && state.checkIn && state.checkIn.id === td.toId;
  if (td && !met && Date.now() > td.at && alarmFiredFor !== td.at) {
    alarmFiredFor = td.at;
    render();
  }
}, 1000);

// ---- mode switching ------------------------------------------------------

function setMode(mode) {
  if (mode === state.mode) return;
  disarmClear();
  disarmEnd(); // v0.5 item f: switching views cancels a pending end-crawl arm
  pickStart = false;
  pickDinner = false;
  rankA = null; // v0.7.0: a half-done comparison does not survive a view switch
  rankB = null;
  rankSkipped.clear(); // v0.10.4 item 2: the skip marks belong to the same transient session
  // v0.7.0 item 1: 'rank' is NOT gated on the tour — the Rank tab is reachable
  // with an empty route (nothing to rank → it says so). Only On the crawl needs
  // a route.
  if (mode === 'oncrawl' && state.routeIds.length === 0) {
    findMessage = '';
    render();
    flashHint('Add at least one pub to the route first.');
    return;
  }
  state.mode = mode;
  if (mode !== 'oncrawl') {
    // Planner: only the on-crawl UI state goes away (v0.4.11: no GPS watch —
    // there is no position to follow any more).
    selectedPoiId = null;
    renderRoute([]);
  }
  save();
  render();
}

// ---- planner route -------------------------------------------------------

// The route as stop objects, in routeIds order. A hand-picked dinner resolves
// from state.dinner.point under DINNER_ID; dangling ids filter out.
function routeStops() {
  return state.routeIds.map((id) => {
    if (id === DINNER_ID) {
      const pt = state.dinner && state.dinner.point;
      return pt ? { id: DINNER_ID, name: 'Dinner', lat: pt.lat, lng: pt.lng, synthetic: true } : null;
    }
    return pubById(id);
  }).filter(Boolean);
}

// The resolved start (depot) as a matrix node, or null when no start is set.
// v0.4.11: GPS is gone — there is no "follow my current location" default any
// more; null → degraded open-path mode (no depot, no budget, no S/F rows).
function startNode() {
  const pt = state.startPoint;
  return pt ? { id: START_ID, name: 'Start', lat: pt.lat, lng: pt.lng } : null;
}

// Nodes for solving / matrix / stats: [depot?, ...stops]. The depot leads so
// the circuit closes start → stops → … → start. With no resolvable start the
// nodes are just the stops (the route stays an open path — degraded mode).
function circuitNodes() {
  const stops = routeStops();
  const s = startNode();
  return s ? [s, ...stops] : stops;
}

// Index of the dinner node in `nodes`, or -1 when there is no dinner reservation.
function dinnerNodeIndex(nodes) {
  if (!state.dinner) return -1;
  const poiId = state.dinner.poiId;
  return nodes.findIndex((p) => p.id === DINNER_ID || (!!poiId && p.id === poiId));
}

/**
 * The node set for a Plan tour (v0.4.2 OP planner): the depot (when
 * resolvable) + every CANDIDATE pub — found − manually excluded − role-locked
 * — + the dinner node (a POI dinner or the hand-picked point; the dinner POI
 * is role-locked out of the pool but is still a node, v0.4.1). Returns
 * { nodes, mandatory, candidates, dinnerIdx }: mandatory = starred nodes,
 * candidates = the rest; dinnerIdx names the reserved dinner node, which
 * planTour forces in (charging its dwell) whether or not a window is set.
 */
function planningSet() {
  const s = startNode();
  const nodes = s ? [s] : [];
  for (const p of state.pois) {
    if (isRoleLocked(p.id)) continue; // the start/dinner pubs serve their role
    if (state.excludedIds.includes(p.id)) continue;
    nodes.push(p);
  }
  if (state.dinner && state.dinner.poiId) {
    const p = pubById(state.dinner.poiId); // a POI dinner joins as the dinner node
    if (p && !nodes.some((x) => x.id === p.id)) nodes.push(p);
  }
  if (state.dinner && !state.dinner.poiId && state.dinner.point) {
    const pt = state.dinner.point;
    nodes.push({ id: DINNER_ID, name: 'Dinner', lat: pt.lat, lng: pt.lng, synthetic: true });
  }
  const dinnerIdx = dinnerNodeIndex(nodes);
  const mandatory = [];
  const candidates = [];
  nodes.forEach((p, i) => {
    if (i === 0) return; // the depot is never a candidate
    // v0.4.12: pinned ("undropped") pubs join the mandatory tier — never
    // dropped by the next plan; doPlanTour spends the pins after it runs.
    if (isStarred(p.id) || isPinned(p.id)) mandatory.push(i);
    else candidates.push(i);
  });
  return { nodes, mandatory, candidates, dinnerIdx };
}

// ---- time anchors and the dinner window (v0.4.1) ----------------------------

// The crawl's start anchor in minutes: the start's target time when set (it
// absorbed the old crawl-start-time input), else the boot-time "now" snapshot.
function startTargetMinutes() {
  if (state.startPlan && state.startPlan.targetTime != null) {
    const m = parseClock(state.startPlan.targetTime);
    if (m != null) return m;
  }
  return crawlStartMinutes;
}

// Minutes spent at the start before departure (v0.4.1; no dwell on the return).
function startDwellMinutes() {
  return state.startPlan && Number.isFinite(state.startPlan.dwell) ? state.startPlan.dwell : 0;
}

// The simulation/solver depart the start at its target time + start dwell.
function departureMinutes() {
  return startTargetMinutes() + startDwellMinutes();
}

/**
 * The "finish by" bound in ABSOLUTE minutes (v0.4.2). Default: midnight.
 * A bound behind the start is read across midnight — the v0.4.1 wrap rule
 * extended to the whole-tour budget (crawls run late). The budget ends at
 * the LAST PUB: departure from the last stop (arrival + its dwell) must beat
 * it; the walk home is untimed. Equal to the start ⇒ zero budget: planTour
 * flags it INFEASIBLE ('no-time').
 */
function endByMinutes() {
  const raw = state.endTime != null ? parseClock(state.endTime) : 0; // null → midnight
  if (raw == null) return startTargetMinutes(); // garbage → no bound (degraded)
  return wrapPastMidnight(startTargetMinutes(), raw);
}

/**
 * The dinner time window for the CURRENT settings, in absolute minutes, or
 * null when no constraint is set (fixed mode without a target, range mode
 * without a usable range). Fixed mode: [T−30, T] — by the reservation, up to
 * 30 minutes early; a target behind the crawl start is read across midnight
 * (v0.4 rule). Range mode: the user's [earliest, latest]; a latest bound
 * behind the crawl start is read across midnight.
 */
function dinnerWindow() {
  const d = state.dinner;
  if (!d) return null;
  const startMin = startTargetMinutes();
  let earliest = null;
  let latest = null;
  if (d.timeMode === 'range') {
    const e = parseClock(d.rangeStart);
    const l = parseClock(d.rangeEnd);
    if (e != null && l != null) {
      earliest = e;
      latest = l < startMin ? l + 1440 : l;
      if (earliest > latest) return null; // inverted range — no usable window
    }
  } else if (d.targetTime) {
    let t = parseClock(d.targetTime);
    if (t != null) {
      if (t < startMin) t += 1440;
      earliest = t - 30;
      latest = t;
    }
  }
  if (earliest == null) return null;
  return {
    earliestMin: earliest,
    latestMin: latest,
    departureMin: departureMinutes(),
    dwellPerStop: state.dwellPerStop,
  };
}

// Forward simulation of the CURRENT route order on the ACTIVE basis (v0.4.1):
// depart the start at its target + dwell, add travel per leg (OSRM road times
// when the Drive basis has a matrix for this exact node set, else crow), dwell
// per stop (+ the dinner dwell at dinner), and check the dinner arrival
// against the window. Returns { sim, road } or null when there is nothing to
// simulate (no reservation, no route, dinner stop missing).
function simulateCurrent() {
  if (!state.dinner) return null;
  const nodes = circuitNodes();
  if (nodes.length < 2) return null;
  const pinned = dinnerNodeIndex(nodes);
  if (pinned < 0) return null; // dinner stop missing from the route
  const d = state.dinner;
  let matrix = null;
  if (state.solveBasis === 'drive') {
    const hit = cachedMatrixFor(nodes);
    if (hit && hit.durations) matrix = hit.durations;
  }
  const sim = simulateRoute(nodes, nodes.map((_, i) => i), {
    matrix,
    dwellPerStop: state.dwellPerStop,
    dwellDinner: d.dwellDinner,
    dinnerIndex: pinned,
    startMinutes: startTargetMinutes(),
    dwellStart: startDwellMinutes(),
    window: dinnerWindow(),
    dwellExtra: currentDwellExtra(nodes), // v0.5 item c: the open stay's extension
  });
  return { sim, road: !!matrix };
}

// v0.5 item c: "Give me more time" — the extension as a simulation input.
// It lives on the OPEN stay (state.checkIn.extraMin), so it clears by itself
// on the next check-in and never rewrites the logged stays. The simulation
// charges it at the current stop's node: arrivals downstream shift by it,
// the order never changes (the solver is NOT re-run). { index, min } or null.
function currentDwellExtra(nodes) {
  const c = state.checkIn;
  if (!c || !Number.isFinite(c.extraMin) || c.extraMin <= 0) return null;
  const index = nodes.findIndex((n) => n && n.id === c.id);
  return index >= 0 ? { index, min: c.extraMin } : null;
}

// v0.5 item c: the projected timeline WITH the extension applied — dinner or
// not (simulateCurrent requires a reservation; the finish-by check does not).
// Same inputs as simulateCurrent, minus the dinner gate.
function projectWithExtension() {
  const nodes = circuitNodes();
  if (nodes.length < 2) return null;
  let matrix = null;
  if (state.solveBasis === 'drive') {
    const hit = cachedMatrixFor(nodes);
    if (hit && hit.durations) matrix = hit.durations;
  }
  return simulateRoute(nodes, nodes.map((_, i) => i), {
    matrix,
    dwellPerStop: state.dwellPerStop,
    dwellDinner: state.dinner ? state.dinner.dwellDinner : undefined,
    dinnerIndex: state.dinner ? dinnerNodeIndex(nodes) : -1,
    startMinutes: startTargetMinutes(),
    dwellStart: startDwellMinutes(),
    window: state.dinner ? dinnerWindow() : null,
    dwellExtra: currentDwellExtra(nodes),
  });
}

// v0.5 item c: the persistent violation line under the timer — the extension
// busted the dinner window or finish-by. Loud + specific (same text as the
// flashHint on press), shown while the violation stands. Null when clean.
function moreTimeViolation() {
  if (!state.checkIn) return null;
  const win = state.dinner ? dinnerWindow() : null;
  return extensionWarning(projectWithExtension(), win, endByMinutes(),
    state.checkIn.extraMin || 0);
}

// v0.5 item c: apply "Give me more time" — extend the CURRENT stop's dwell by
// `min` minutes. LEAD DECISION: warn, do NOT cap/block — the extension is
// applied whatever the projection says; a busted dinner window / finish-by
// shows a loud specific warning (flashHint now + the persistent line under
// the timer) and the violation is reflected in the live dinner status
// (simulateCurrent charges the extension). Order never changes.
function giveMoreTime(min) {
  if (!state.checkIn) { flashHint('No open stay — press Start first.'); return; }
  if (!Number.isFinite(min) || min <= 0) return;
  state.checkIn.extraMin = Math.min(240, (state.checkIn.extraMin || 0) + min);
  save();
  const warn = moreTimeViolation();
  render();
  if (warn) flashHint(warn);
}

// Pubs matching the current search filter (what the dropdown shows).
function filteredPubs() {
  const q = pubFilter.trim().toLowerCase();
  return q
    ? state.pois.filter((p) => (p.name || '').toLowerCase().includes(q) || (p.amenity || '') === q)
    : state.pois;
}

// Length + time of the circuit over `stops` on the solved basis. With a start
// the legs are start → s0 → … → sn → start (opts.fromDepot === false drops the
// outbound depot→s0 leg: the on-crawl "to go" view, which ends back at the
// start). Without a start it stays an open path over the stops. Returns
// { km, min, label, road }.
function routeStats(stops, opts = {}) {
  const fromDepot = opts.fromDepot !== false;
  const start = startNode();
  const legs = [];
  if (start && fromDepot && stops.length) legs.push([start, stops[0]]);
  for (let i = 0; i < stops.length - 1; i++) legs.push([stops[i], stops[i + 1]]);
  if (start && stops.length) legs.push([stops[stops.length - 1], start]);
  if (!legs.length) return { km: 0, min: 0, label: '', road: false };
  const drive = state.solveBasis === 'drive';
  if (drive && state.routeSolved) {
    // Road times from the cached OSRM matrix (it still covers the remaining
    // route after visits/skips shrink it); the solved set includes the depot.
    const full = circuitNodes();
    const sub = start ? [start, ...stops] : stops;
    const m = projectedMatrixFor(full, sub) || cachedMatrixFor(sub);
    if (m && m.durations && m.distances) {
      const at = new Map(sub.map((p, i) => [p.id, i]));
      let sec = 0;
      let meters = 0;
      let ok = true;
      for (const [a, b] of legs) {
        const i = at.get(a.id);
        const j = at.get(b.id);
        const d = i != null && j != null ? m.durations[i][j] : null;
        const dist = i != null && j != null ? m.distances[i][j] : null;
        if (typeof d !== 'number' || !Number.isFinite(d) ||
            typeof dist !== 'number' || !Number.isFinite(dist)) ok = false;
        else { sec += d; meters += dist; }
      }
      if (ok) return { km: meters / 1000, min: sec / 60, label: 'OSRM driving times', road: true };
    }
  }
  let km = 0;
  for (const [a, b] of legs) km += haversine(a, b);
  // The basis reflects the ACTIVE solve mode even before a solve: Drive shows
  // driving-speed estimates, Crow the straight-line walking estimates (bug B).
  if (drive) return { km, min: travelMinutes(km, 'driving'), label: 'straight-line · driving estimates', road: false };
  return { km, min: travelMinutes(km, 'walking'), label: 'straight-line crow estimates', road: false };
}

// v0.4.13: the drinking/dining dwell a set of route stops carries — the
// display timings ("to go", the tour summary) quote travel AND the dwells,
// in the solver's model: dwellPerStop at each pub, dwellDinner at the dinner
// stop (isDinnerStopId covers both a POI dinner and the map-point pseudo-stop).
function dwellSplitMinutes(stops) {
  let drinking = 0;
  let dining = 0;
  for (const p of stops) {
    if (isDinnerStopId(p.id)) {
      dining += state.dinner && Number.isFinite(state.dinner.dwellDinner)
        ? state.dinner.dwellDinner
        : DEFAULT_DWELL_DINNER;
    } else {
      drinking += state.dwellPerStop;
    }
  }
  return { drinking, dining };
}

// v0.4.13: "N min driving + N min drinking + N min dining" — the dwell-
// inclusive split quoted beside the totals. Zero components drop out.
function dwellBreakdown(travelMin, drinking, dining) {
  const parts = [];
  if (travelMin > 0) parts.push(`${formatTime(travelMin)} driving`);
  if (drinking > 0) parts.push(`${formatTime(drinking)} drinking`);
  if (dining > 0) parts.push(`${formatTime(dining)} dining`);
  return parts.length ? parts.join(' + ') : '';
}

// Distance/time for ONE leg (pub → pub; v0.4.11: from the CURRENT TOUR STOP —
// no GPS). Drive basis: road times from the cached matrix when BOTH ends are
// route members. The start pub is the one exception that needs a swap: the
// depot node (START_ID) carries its coords in the matrix, so a leg FROM the
// start pub resolves through the depot node and still gets road times.
// From any point outside the matrix the leg stays straight-line at driving
// speed and is labelled as such. Crow basis: straight-line walking. The mode
// follows the ACTIVE basis whether or not the route is solved yet (bug B: it
// used to fall through to "walking" when unsolved).
// Returns { km, min, label, mode }.
function legStats(from, to, fromPub = null) {
  const km = haversine(from, to);
  if (state.solveBasis === 'drive') {
    const fp = fromPub && startPoiId() && fromPub.id === startPoiId() ? startNode() : fromPub;
    if (fp && to && to.id) {
      const m = projectedMatrixFor(circuitNodes(), [fp, to]) ||
        cachedMatrixFor([fp, to]);
      const sec = m && m.durations && m.durations[0] ? m.durations[0][1] : null;
      const meters = m && m.distances && m.distances[0] ? m.distances[0][1] : null;
      if (typeof sec === 'number' && Number.isFinite(sec) &&
          typeof meters === 'number' && Number.isFinite(meters)) {
        return { km: meters / 1000, min: sec / 60, label: 'OSRM driving times', mode: 'drive' };
      }
    }
    return { km, min: travelMinutes(km, 'driving'), label: 'straight-line · driving speed', mode: 'drive' };
  }
  return { km, min: travelMinutes(km, 'walking'), label: 'straight-line crow estimates', mode: 'walk' };
}

// v0.4.9 item 3: the drop suggestion's road-time source — the SAME cache the
// rest of the app reads (legStats/routeStats): the solved set's matrix
// projected onto the given stops, else a cached matrix for those stops
// exactly. Null on the crow basis or when nothing is cached → the suggestion
// stays crow (the banner says which estimate it quotes).
function suggestionMatrixFor(pubs) {
  if (state.solveBasis !== 'drive' || !pubs.length) return null;
  const m = projectedMatrixFor(circuitNodes(), pubs) || cachedMatrixFor(pubs);
  return m && m.durations ? m.durations : null;
}

// v0.5 item a: the OSRM /route node sequence for the drawn circuit — depot →
// stops → depot (the SAME sequence renderRoute draws), or the bare stops in
// degraded mode (no start: the open path). Pure wiring around state.
function circuitGeomNodes(pubs, start) {
  return start && pubs.length ? [start, ...pubs, start] : pubs;
}

// v0.5 item a: road-accurate route geometry. ONE OSRM /route call per route
// change (js/geometry.js caches by the ordered node sequence — successes AND
// failures — so re-renders cost zero calls and a failed fetch is never retried
// within the session). The render pass draws the crow line immediately and
// swaps to the road line when the fetch lands (one re-render on success).
let geomPendingKey = null; // in-flight key — never fetch the same sequence twice

function ensureRouteGeometry(pubs, start) {
  const nodes = circuitGeomNodes(pubs, start);
  if (cachedRouteGeometry(nodes)) return; // hit — success or cached failure
  const key = routeGeomKey(nodes);
  if (!key || geomPendingKey === key) return;
  geomPendingKey = key;
  fetchRouteGeometry(nodes).then((res) => {
    geomPendingKey = null;
    // Success → swap the straight lines for the road paths (one re-render).
    // Failure → stay crow; the negative cache stops any retry storm.
    if (res.ok) render();
  });
}

// The road-geometry legs of the circuit currently drawn (routeIds order — the
// visit-invariant full tour), or null when no geometry is cached for it. The
// dark travelled overlay and the green active leg ride THESE paths (endpoint-
// matched via matchRoadLeg) so they never misalign with the yellow line.
function currentRoadLegs() {
  const stops = routeStops();
  if (!stops.length) return null;
  const g = cachedRouteGeometry(circuitGeomNodes(stops, startNode()));
  return (g && g.legs) || null;
}

// v0.5 item a: draw the route line — road-accurate when the geometry cache
// holds the circuit (kicking the one-per-route fetch when it doesn't), the crow
// straight-line otherwise. Returns true when the drawn line is road-accurate
// (drives the OSRM attribution's visibility).
function drawRouteLine(pubs, start) {
  ensureRouteGeometry(pubs, start);
  const g = cachedRouteGeometry(circuitGeomNodes(pubs, start));
  const legs = (g && g.legs) || null;
  renderRoute(pubs, { start, legs });
  return !!legs;
}

// Drop route stops that fall outside the current area (after a redraw or a
// handle drag — "we can't go that far"). Returns how many were dropped.
// A hand-picked dinner point is exempt (the reservation stands anywhere);
// a dinner POI that gets pruned cancels its reservation with the stop.
// v0.4.2: dropped pubs are also EXCLUDED from candidacy, so the next Plan
// tour doesn't re-insert them (starred pubs stay mandatory — the star wins).
function pruneRouteToArea() {
  if (!state.area) return 0;
  const ring = state.area.type === 'polygon'
    ? state.area.points
    : circleToPolygon(state.area.center, state.area.radius);
  // v0.4.8 item 1: the start ROLE must not dangle — a start pub outside the
  // new area loses the role (the point is independent of routeIds, so this
  // check runs even when the route is empty).
  if (state.startPoint && state.startPoint.poiId) {
    const sp = pubById(state.startPoint.poiId);
    if (sp && !pointInPolygon(sp.lat, sp.lng, ring)) state.startPoint = null;
  }
  if (state.routeIds.length === 0) return 0;
  const outside = state.routeIds.filter((id) => {
    if (id === DINNER_ID) return false;
    const p = pubById(id);
    return p && !pointInPolygon(p.lat, p.lng, ring);
  });
  if (!outside.length) return 0;
  const drop = new Set(outside);
  state.routeIds = state.routeIds.filter((id) => !drop.has(id));
  for (const id of outside) {
    if (!isStarred(id) && !state.excludedIds.includes(id)) state.excludedIds.push(id);
  }
  if (state.dinner && state.dinner.poiId && drop.has(state.dinner.poiId)) {
    state.dinner = null;
  }
  return outside.length;
}

// ---- panel event delegation ---------------------------------------------

function onPanelClick(e) {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const { action, id, mode } = el.dataset;
  if (action !== 'clear-all') disarmClear(); // any other action cancels a pending clear
  if (action !== 'end-crawl') disarmEnd();   // v0.5 item f: …or a pending end-crawl arm
  switch (action) {
    case 'draw-poly': startDraw('polygon'); break;
    case 'draw-circle': startDraw('circle'); break;
    case 'clear-area': clearArea(); break;
    case 'cancel-draw': cancelDraw(); break;
    case 'finish-draw': finishPolygon(); break;
    case 'use-radius': confirmRadius(); break;
    case 'find': doFindPubs(); break;
    // v0.4.2: Add/✕ Remove edit CANDIDACY (the candidate pool), not the tour —
    // "Plan tour" selects the subset that fits. Removing also leaves the
    // current tour so the live view reflects it at once (store.excludePub).
    case 'add-pub': includePub(id); save(); render(); break;
    case 'remove-pub':
      // The dinner point is removable regardless of stars (spec v0.4): removing
      // it cancels the reservation. Other stops keep star protection (which
      // lives in store.excludePub: it refuses starred ids).
      if (isDinnerStopId(id)) removeDinner();
      else if (isStarred(id)) flashHint('Un-star to remove this stop first.');
      else excludePub(id);
      save();
      render();
      break;
    case 'toggle-star': toggleStar(id); save(); render(); break;
    // v0.4.12: "undrop" a pub the last plan dropped — one-shot pin into the
    // next plan's mandatory tier (store.togglePin; spent by doPlanTour).
    case 'toggle-pin': togglePin(id); save(); render(); break;
    case 'pick-start':
      pickStart = !pickStart;
      pickDinner = false;
      render();
      break;
    case 'clear-start':
      pickStart = false;
      clearStartPoint();
      save();
      render();
      break;
    case 'open-dinner':
      dinnerFormOpen = true; // no reservation yet: reveal the spot picker
      render();
      break;
    case 'pick-dinner':
      pickDinner = !pickDinner;
      pickStart = false;
      render();
      break;
    case 'dinner-time-mode':
      // v0.4.1: fixed reservation time vs free dinner within a user range.
      if (!state.dinner) break;
      state.dinner.timeMode = mode === 'range' ? 'range' : 'fixed';
      save();
      render();
      break;
    case 'remove-dinner':
      pickDinner = false;
      dinnerFormOpen = false;
      removeDinner();
      save();
      render();
      break;
    // v0.4.10 item 4, v0.4.11 item 3: the four-state crawl machine — ONE big
    // button in the green Current-location box moves the crawl: Start =
    // check-in AT stop 1 (the start pub IS stop 1 — no travel leg; degraded
    // mode: the route's first stop) → Drinking → Hit the Road = check-out
    // (Travelling: stay logged, next leg armed) → Arrived = check-in
    // (Drinking) … Finish! at the LAST stop (terminal). The stays are still
    // checkInStop/checkOutStop (timers unchanged); the phase is the machine's
    // position. v0.4.11: GPS auto check-in is gone — the button is the only way.
    case 'crawl-start': {
      const vm = computeOncrawl(state);
      const stop1 = vm.startStop || vm.nextHop;
      if (!stop1) { flashHint('Plan a tour first — there is no stop to crawl to yet.'); break; }
      if (crawlStart(state, stop1.id, Date.now())) { save(); render(); }
      break;
    }
    case 'crawl-arrive': {
      const vm = computeOncrawl(state);
      const hop = vm.nextHop;
      if (!hop) { flashHint('Nowhere to arrive — every remaining stop is skipped.'); break; }
      // Arrived IS the check-in (stay opens, timer starts).
      if (crawlArrive(state, hop.id, Date.now())) { save(); render(); }
      break;
    }
    case 'crawl-hitroad': {
      // Leaving IS the check-out: the stay closes and is logged, the next
      // leg's travel timer + late alarm arm (leg time known → crow/road).
      // vm.here IS the open stay's pub (it resolves the pseudo-stops too).
      const vm = computeOncrawl(state);
      const from = vm.here;
      const hop = vm.nextHop;
      const leg = from && hop ? legStats(from, hop, from) : null;
      const min = leg && Number.isFinite(leg.min) && leg.min > 0 ? leg.min : null;
      if (crawlHitRoad(state, hop ? hop.id : null, min, Date.now())) { save(); render(); }
      break;
    }
    case 'crawl-finish':
      // Finish! — ONE press, terminal (the paused v0.5 two-step arm stays
      // unbuilt). Closes an open stay so its duration is logged.
      if (crawlFinish(state, Date.now())) {
        save();
        render(); // the stats card + confetti land on the SAME frame
        launchConfetti(); // v0.4.15 item 3 — click-through canvas burst, self-clearing
      }
      break;
    // v0.5 item c: "Give me more time" — extend the open stay's dwell
    // (+5/+10/+15/+30). Warns loudly when it busts the dinner window or
    // finish-by but ALWAYS applies (lead decision); downstream arrivals
    // shift, the order does not (no re-solve).
    case 'more-time':
      giveMoreTime(Number(el.dataset.min));
      break;
    // v0.7.0: the Rank tab's comparison panel. Answer records rankA vs rankB
    // through the UNCHANGED engine (recordComparison); a later answer for the
    // same pair REPLACES it (deriveOrder is last-answer-wins). Undo reverses the
    // last record (and its pubPrefs fold). v0.10.4 item 2: after an answer the
    // pair clears and render's AUTO-FILL loads the engine's NEXT suggestion —
    // the button-only run (answer → next pair → answer → …). Skip marks the
    // shown pair "not this pair" (rankSkipped) so the next suggestion is the
    // following one. Taps on a list item / graph node (rank-load) and a matrix
    // cell (rank-cell) still load the A/B side manually — a valid manual pick
    // survives the auto-fill.
    case 'rank-answer': {
      if (!rankA || !rankB) break;
      const win = el.dataset.win === 'a' || el.dataset.win === 'b' ? el.dataset.win : 'tie';
      if (recordComparison(state, rankA, rankB, win, Date.now())) {
        rankA = null;
        rankB = null; // v0.10.4: render's auto-fill loads the NEXT suggestion
        rankSkipped.clear(); // skips last "until the next answer"
        save();
        render();
      }
      break;
    }
    case 'rank-undo': {
      if (undoComparison(state)) {
        save();
        render();
      }
      break;
    }
    case 'rank-skip': {
      // v0.10.4 item 2: mark the shown pair "not this pair" — the next
      // auto-fill (and the matrix outline) shows the FOLLOWING suggestion.
      if (rankA && rankB) rankSkipped.add(pairKey(rankA, rankB));
      rankA = null;
      rankB = null;
      render();
      break;
    }
    case 'rank-load': { // a list item / graph node tap → toggle it into A or B
      rankToggleLoad(id);
      break;
    }
    case 'rank-cell': { // a matrix cell tap → load that pair (row → A, column → B)
      const u = rankUniverse();
      const a = u[Number(el.dataset.i)];
      const b = u[Number(el.dataset.j)];
      if (a && b && a !== b) {
        rankA = a;
        rankB = b;
        render();
      }
      break;
    }
    // v0.4.15 item 6: the journey-log exports — the ACTUAL log (visited
    // stops in order with times/durations, js/journey.js) as JSON or GPX
    // 1.1. Blob + object URL download (vanilla); the buttons live on the
    // done card, next to the stats they describe.
    case 'export-journey-json':
      downloadTextFile(journeyFilename('json'), 'application/json', buildJourneyJson(state));
      flashHint('Journey exported as JSON.');
      break;
    case 'export-journey-gpx':
      downloadTextFile(journeyFilename('gpx'), 'application/gpx+xml', buildJourneyGpx(state));
      flashHint('Journey exported as GPX.');
      break;
    // v0.4.15 item 7: the tour plan's JSON round-trip — export the CURRENT
    // plan (stops, stars/roles, dwells, start/dinner, embedded pubs); import
    // validates version + shape + references BEFORE touching state (a bad
    // file is refused whole — never partial), then REPLACES the tour.
    case 'export-tour':
      downloadTextFile(`tspiy-tour-${new Date().toISOString().slice(0, 10)}.json`,
        'application/json', JSON.stringify(buildTourExport(state), null, 2));
      flashHint('Tour exported as JSON.');
      break;
    case 'import-tour':
      $('#import-tour-file').value = ''; // same file twice still fires change
      $('#import-tour-file').click();
      break;
    case 'select-pub':
      selectedPoiId = id; // "Route from here" dropdown: make it the selected point
      render();
      break;
    case 'clear-selection': selectedPoiId = null; render(); break;
    case 'basis':
      state.solveBasis = mode;
      markRouteStale(); // switching basis after solving means re-solve
      save();
      render();
      break;
    // v0.4.11 item 2: the solver toggle — 'tsp' (visit ALL pool points, the
    // default) | 'op' (orienteering: the best tour that fits). Switching
    // after a plan leaves the old tour on screen — stale until Plan tour.
    case 'solver':
      state.solver = mode === 'op' ? 'op' : 'tsp';
      markRouteStale();
      save();
      render();
      break;
    case 'units':
      state.units = mode === 'mi' ? 'mi' : 'km';
      save();
      render();
      break;
    // v0.9.0 item 3: the off-route map visibility — 'show' | 'dim' | 'hide'.
    case 'off-route-view':
      state.offRouteView = mode === 'dim' || mode === 'hide' ? mode : 'show';
      save();
      render();
      break;
    case 'plan': doPlanTour(); break;
    case 'start-crawl': setMode('oncrawl'); break;
    case 'browse-prev': browseStops(-1); break;
    case 'browse-next': browseStops(1); break;
    case 'skip': skipPub(state, id); afterCrawlAction(); break;
    case 'force-next': moveToFront(id); save(); render(); break; // progression, not an edit
    case 'unskip': unskipPub(state, id); afterCrawlAction(); break;
    // v0.4.8 item 7: un-visit a previous stop (mistake correction) — it
    // leaves the log and returns to the route as not visited. v0.4.11:
    // un-visiting the open stay also moves the machine (un-visit stop 1 →
    // back to Start; any other open stay → Travelling — see oncrawl.unvisit).
    case 'unvisit': unvisit(state, id); save(); render(); break;
    // v0.5 item f: TWO-STEP ARM on End crawl — it DESTROYS the crawl progress
    // (visit log, open stay, phase reset), unlike Finish! which COMPLETES the
    // crawl (stats + confetti) and stays one press. First press arms
    // ("Press again to end"); a second press within 4 s confirms; the lapse
    // timer or ANY intervening action disarms (the guard above + setMode).
    case 'end-crawl':
      if (!endArmed) {
        endArmed = true;
        clearTimeout(endArmTimer);
        endArmTimer = setTimeout(() => { endArmed = false; endArmTimer = null; render(); }, 4000);
        render();
      } else {
        disarmEnd();
        endCrawl();
      }
      break;
    case 'clear-all':
      if (!clearArmed) {
        clearArmed = true;
        clearTimeout(clearArmTimer);
        clearArmTimer = setTimeout(() => { clearArmed = false; clearArmTimer = null; render(); }, 10000);
        render();
      } else {
        disarmClear();
        doClearAll();
      }
      break;
  }
}

function afterCrawlAction() {
  save();
  render();
}

// v0.4.7: the ‹ › controls in the unified location box walk the selection
// through the numbered route (vm.stops order — the same order the header and
// the previous-stops list quote). With nothing selected they jump to the next
// stop; browsing is display-only (it moves the selection, never the route).
function browseStops(dir) {
  const stops = computeOncrawl(state).stops;
  if (!stops.length) return;
  const i = selectedPoiId ? stops.findIndex((s) => s.pub.id === selectedPoiId) : -1;
  let j;
  if (i < 0) {
    j = stops.findIndex((s) => s.next);
    if (j < 0) j = 0;
  } else {
    j = Math.min(stops.length - 1, Math.max(0, i + dir));
  }
  selectedPoiId = stops[j].pub.id;
  render();
}

// ---- planning (v0.4.2: the OP tour planner) ----------------------------------

// The planTour opts for the CURRENT settings: the budget [departure,
// finish-by], the dinner window (v0.4.1 shape — dinnerArrival/windowViolation
// reuse it) and the dwells. `matrix` (seconds, or null for crow) feeds both
// the cycle cost and the window check, so solve-time and display-time agree.
function planOptsFor(set, matrix) {
  const win = dinnerWindow();
  return {
    mandatory: set.mandatory,
    candidates: set.candidates,
    // v0.4.2: a reserved dinner is ALWAYS in the tour — the window (when set)
    // bounds its ARRIVAL; without one it is still mandatory, and its dwell
    // must be charged in the budget check (planTour's dinnerIndex).
    dinnerIndex: set.dinnerIdx >= 0 ? set.dinnerIdx : undefined,
    budget: { departureMin: departureMinutes(), endMin: endByMinutes() },
    dwellPerStop: state.dwellPerStop,
    dwellDinner: state.dinner ? state.dinner.dwellDinner : DEFAULT_DWELL_DINNER,
    window: win && set.dinnerIdx >= 0
      ? { ...win, dinnerIndex: set.dinnerIdx, matrix: matrix || undefined }
      : undefined,
    durationMatrix: matrix || undefined,
    // v0.6 item 4: the cross-crawl preference memory (state.pubPrefs) as a
    // tie-break for the OP solver's drop choice — parallel to set.nodes,
    // neutral (0) for pubs never compared and for the pseudo-stops.
    prefScores: set.nodes.map((p) => prefScore(state.pubPrefs[p.id])),
  };
}

// Write a plan result into the state: routeIds BECOMES the planned tour;
// lastPlan records the drops / infeasibility for the route card. A 'no-time'
// result (finish-by at/before the start) plans NOTHING — the current tour is
// kept and the card says why. (An oversized pool no longer dead-ends here in
// TSP mode: solveWithFallback hands it to OP first — v0.10.5; the
// 'too-many-pubs' guard stays for safety.) `fellBack`: false, or the trigger
// ('budget' | 'too-many-pubs') that sent the plan to the OP planner, whose
// result is what's shown (v0.4.11 item 2).
function applyPlan(set, result, basis, fellBack = false) {
  if (result.reason === 'no-time' || result.reason === 'too-many-pubs') {
    lastPlan = { droppedIds: [], reason: result.reason, violation: 0, feasible: false, fellBack: false };
    return;
  }
  state.routeIds = result.order.slice(1).map((i) => set.nodes[i].id); // depot leads → drop it
  state.solveBasis = basis;
  state.routeSolved = true;
  lastPlan = {
    droppedIds: result.dropped.map((i) => set.nodes[i].id),
    reason: result.reason,
    violation: result.violation,
    feasible: result.feasible,
    fellBack,
  };
}

// v0.4.11 item 2 / v0.10.5: the SELECTED solver — dispatch lives in
// route.js's solveWithFallback (unit-tested; app.js isn't Node-importable).
// 'tsp' (default) plans the FULL tour — every pool point, depot pinned — and
// hands off to the OP planner (uncapped by design, v0.4.14) when the all-points
// tour can't happen: a 'budget' overrun OR a 'too-many-pubs' refusal (an
// oversized pool). The OP result (best tour that fits + dropped list) is shown
// with a notice — fellBack names which trigger fired. 'op' is the original
// behaviour, unchanged. 'no-time' (finish-by at/before the start) is shared:
// nothing is planned either way. The dinner window is SOFT for TSP: dinner
// stays in the tour, the violation is reported (the card warns how far off).
function runSelectedSolver(set, matrix) {
  return solveWithFallback(set.nodes, planOptsFor(set, matrix), state.solver);
}

// v0.4.10 item 1: Drive is the default kind of distance. ONE solver path for
// the Plan tour button AND Find's automatic plan: on the Drive basis, try the
// OSRM road matrix (cached per node-set; the depot joins it as an extra
// coordinate, over the 100-node cap it refuses → crow — the cap is shared by
// BOTH solvers) and fall back to crow with a visible hint whenever it can't
// be fetched — planning never blocks on the network. Returns
// { result, fellBack, basis }; result is null only when there is no
// resolvable start (the caller then does the degraded open path — v0.4.1: no
// depot, no budget, no selection).
// v0.10.0 item 1: yield one macrotask so a phase text painted by render()
// actually reaches the screen before the next synchronous block. setTimeout,
// NOT requestAnimationFrame: rAF never fires in a backgrounded tab, and a
// plan must never stall there (the screen-off hang this item fixes).
const nextPaint = () => new Promise((r) => setTimeout(r, 0));

async function solveSet(set) {
  let basis = state.solveBasis;
  let out = null;
  if (basis === 'drive' && startNode()) {
    // doPlanTour set solvePhase to "Requesting drive times…" and rendered
    // before this await — the event loop is free during the fetch, so that
    // phase is ON SCREEN for the whole wait (benched: the fetch is the only
    // multi-second step; every solve below runs in single-digit ms).
    const res = await getRoadMatrix(set.nodes);
    if (res.ok) {
      solvePhase = 'Optimising order…';
      render();
      await nextPaint();
      out = runSelectedSolver(set, res.durations);
    } else {
      console.info('OSRM fallback:', res.reason);
      basis = 'crow';
      // v0.10.0: the fallback says itself out loud — the user SEES why the
      // wait ended instead of staring at a hang.
      matrixHint = 'OSRM slow — using straight-line estimate';
      solvePhase = matrixHint;
      render();
      await nextPaint();
    }
  }
  if (!out && startNode()) out = runSelectedSolver(set, null);
  return out ? { ...out, basis } : { result: null, fellBack: false, basis };
}

// The only user-triggered plan. Crow: straight-line greedy insertion +
// windowed 2-opt, synchronous. Drive: OSRM road times (cached per node-set);
// ANY failure falls back to crow with a visible hint — planning never blocks
// on the network. With no resolvable start the route stays an open path
// (degraded mode — the start card says so).
async function doPlanTour() {
  const set = planningSet();
  if (set.nodes.length < 2 || solving) return;
  solving = true;
  matrixHint = null;
  // v0.10.0 item 1: live phase text next to the button (renderPlanControls
  // shows it in #plan-hint; the crawl pane's re-plan slot shows it too).
  // The Drive fetch is the ONLY multi-second step in the path — named phase;
  // the solves bench at <8 ms at the 50-pub cap, so they get a label, not
  // chunking (threshold: 300 ms — see the v0.10.0 report).
  const nPubs = set.nodes.length - (startNode() ? 1 : 0);
  solvePhase = (state.solveBasis === 'drive' && startNode())
    ? `Requesting drive times (${nPubs} pub${nPubs === 1 ? '' : 's'})…`
    : 'Optimising order…';
  render();
  const { result, fellBack, basis } = await solveSet(set);
  solving = false;
  solvePhase = null;
  // v0.4.12: the undrop pins are ONE-SHOT — they forced THIS plan's mandatory
  // tier; the plan has run, so the pins are spent. (Find and Clear all also
  // clear them; a pin never outlives the plan it was pressed for.)
  state.pinnedIds = [];
  if (result) {
    applyPlan(set, result, basis, fellBack);
  } else if (set.nodes.length > MAX_PLAN_PUBS) {
    // v0.4.14: oversized pool on the degraded open path (no start set — the
    // open-path solve has the SAME O(n³) 2-opt hang as the circuit solvers).
    // Refuse like them instead: no solve, current tour kept, INFEASIBLE home
    // says why. No depot in degraded mode, so every node is a pub. v0.10.5:
    // the cap STAYS here — planTour's contract is nodes[0] = depot, and the
    // degraded path has none; OP is not wired for a no-depot solve. (The TSP
    // started path no longer dead-ends on size: solveWithFallback hands off.)
    lastPlan = { droppedIds: [], reason: 'too-many-pubs', violation: 0, feasible: false, fellBack: false };
  } else {
    // Degraded open path (v0.4.1): no depot, no budget, no selection.
    state.routeIds = planRoute(set.nodes).map((i) => set.nodes[i].id);
    state.solveBasis = basis;
    state.routeSolved = true;
    lastPlan = null;
  }
  // v0.4.9 item 1: the Find-pubs status line is re-queried after EVERY plan
  // attempt — a stale verdict never survives a new one (success → "tour
  // planned"; a failure → points at the tour card, v0.4.10).
  findMessage = planFindMessage(state.pois.length, state.routeIds.length, lastPlan);
  save();
  render();
}

// ---- area drawing --------------------------------------------------------

function startDraw(mode) {
  drawMode = mode;
  draftPoints = [];
  draftCenter = null;
  draftRadius = 500;
  setDraft(mode === 'polygon' ? { mode, points: [] } : { mode, center: null, radius: draftRadius });
  render();
}

function cancelDraw() {
  drawMode = null;
  draftPoints = [];
  draftCenter = null;
  clearDraft();
  render();
}

function clearArea() {
  state.area = null;
  save();
  cancelDraw();
}

function finishPolygon() {
  if (draftPoints.length < 3) return;
  const pts = draftPoints.map((p) => [p.lat, p.lng]);
  pts.push(pts[0].slice()); // close the ring for Overpass
  state.area = { type: 'polygon', points: pts };
  drawMode = null;
  clearDraft();
  fitArea(state.area);
  const dropped = pruneRouteToArea();
  save();
  render();
  if (dropped) {
    flashHint(`${dropped} stop${dropped === 1 ? '' : 's'} outside the new area — dropped from the route.`);
  }
}

function confirmRadius() {
  if (!draftCenter) return;
  state.area = { type: 'circle', center: draftCenter, radius: draftRadius };
  drawMode = null;
  clearDraft();
  fitArea(state.area);
  const dropped = pruneRouteToArea();
  save();
  render();
  if (dropped) {
    flashHint(`${dropped} stop${dropped === 1 ? '' : 's'} outside the new area — dropped from the route.`);
  }
}

// ---- pub lookup ----------------------------------------------------------

async function doFindPubs() {
  if (!state.area || loading) return;
  disarmClear();
  pubFilter = '';
  $('#pub-search').value = '';
  loading = true;
  findMessage = 'Searching for pubs…';
  render();
  try {
    const polygon = state.area.type === 'polygon'
      ? state.area.points
      : circleToPolygon(state.area.center, state.area.radius);
    const pois = await findPubs(polygon);
    // v0.9.0 item 3 (Find-chain audit): the pool is replaced wholesale, but
    // two things belong to the PUB, not the search — the star (must-visit
    // intent) and the Google placeId (ratings identity; Overpass never returns
    // one). store.refindPool carries both by id; a pub the new pool does not
    // carry loses them. (The old code wiped the stars on EVERY Find.)
    const adopted = refindPool(pois, state.pois, state.starredIds);
    state.pois = adopted.pois;
    state.starredIds = adopted.starredIds;
    // v0.4.12: FIND FILLS THE POOL ONLY — planning (route lines, the
    // dropped-pub report) is the user's action: press Plan tour. The v0.4.2
    // auto-plan drew lines before anyone asked for them.
    state.excludedIds = [];
    state.pinnedIds = []; // v0.4.12: a fresh pool spends any pending undrop pins
    state.visitedIds = [];
    state.skippedIds = [];
    state.routeSolved = false;
    matrixHint = null;
    selectedPoiId = null;
    lastPlan = null;
    // The dinner reservation survives Find when its stop survives: a POI dinner
    // must still be a known pub, else the reservation is dropped. A hand-picked
    // dinner point is independent of the pub set and joins as an extra node.
    if (state.dinner && state.dinner.poiId && !adopted.pois.some((p) => p.id === state.dinner.poiId)) {
      state.dinner = null;
    }
    // v0.4.8 item 1: a start that WAS a found pub leaves with its pub (a role
    // must not dangle at a removed pub). A hand-picked map-point start is
    // independent of the pub set — like a hand-picked dinner point, it stays.
    if (state.startPoint && state.startPoint.poiId
        && !adopted.pois.some((p) => p.id === state.startPoint.poiId)) {
      state.startPoint = null;
    }
    loading = false;
    findMessage = pois.length
      ? `${pois.length} pub${pois.length === 1 ? '' : 's'} found — press Plan tour to route them.`
      : 'No pubs found in that area. Try a bigger area.';
    if (pois.length) fitPubs(pois);
    save();
  } catch (err) {
    loading = false;
    findMessage = `Lookup failed: ${err.message}. Try again.`;
  }
  render();
}

// ---- crawl lifecycle -----------------------------------------------------

function endCrawl() {
  state.visitedIds = [];
  state.skippedIds = [];
  // v0.4.15 item 1 (recording gap): End crawl starts a NEW crawl — the old
  // stay log, any OPEN stay and the travel deadline go with it. Left behind,
  // they bled into the next crawl's stats/exports, and an open stay survived
  // the phase reset (the location box showed a stale timer; Start at the same
  // stop was a no-op, keeping the old check-in time). Export the journey
  // (Finish! screen) BEFORE ending, if you want to keep it.
  state.checkIn = null;
  state.visitLog = [];
  state.travelDue = null;
  state.crawlStartedAt = null; // v0.5 item b: the elapsed clock resets too
  state.crawlPhase = 'start'; // v0.4.10: ending the crawl resets the machine —
  // a new crawl begins at Start (Clear all resets it too).
  // v0.6: this crawl's ranking comparisons go with it — the order was
  // per-crawl. The CROSS-CRAWL preference memory (state.pubPrefs, item 4)
  // survives: past nights keep informing future plans.
  state.comparisons = [];
  selectedPoiId = null;
  markerKey = '';
  save();
  render();
}

function disarmClear() {
  clearArmed = false;
  if (clearArmTimer != null) {
    clearTimeout(clearArmTimer);
    clearArmTimer = null;
  }
}

// v0.5 item f: the End-crawl arm's cancel — same shape as disarmClear.
function disarmEnd() {
  endArmed = false;
  if (endArmTimer != null) {
    clearTimeout(endArmTimer);
    endArmTimer = null;
  }
}

// Wipe everything — area, pub list, route, crawl progress — and start over.
function doClearAll() {
  clearAll(); // store: reset state + drop the persisted copy
  drawMode = null;
  draftPoints = [];
  draftCenter = null;
  pubFilter = '';
  $('#pub-search').value = '';
  findMessage = '';
  loading = false;
  solving = false;
  matrixHint = null;
  selectedPoiId = null;
  lastPlan = null;
  pickStart = false;
  pickDinner = false;
  dinnerFormOpen = false;
  crawlStartMinutes = nowMinutes();
  markerKey = '';
  clearDraft();
  showArea(null);
  renderPois([]);
  renderRoute([]);
  resetView(); // v0.4.13: a cleared session opens at the Lincolnshire default
  render();
}

// ---- rendering -----------------------------------------------------------

function render() {
  const planner = state.mode === 'planner';
  const rank = state.mode === 'rank'; // v0.7.0 item 1: the third view
  // The area layer is cheap to rebuild and stays in sync with mode/draft state:
  // drag handles only exist while planning and not mid-draw.
  showArea(state.area, { editable: planner && !drawMode });
  $('#mode-planner').classList.toggle('active', planner);
  $('#mode-oncrawl').classList.toggle('active', !planner && !rank);
  $('#mode-rank').classList.toggle('active', rank);
  $('#planner-view').hidden = !planner;
  $('#oncrawl-view').hidden = planner || rank;
  $('#rank-view').hidden = !rank;
  if (planner) renderPlanner();
  else if (rank) renderRankView();
  else renderOncrawl();
}

function renderPlanner() {
  // area card
  const status = $('#area-status');
  const drawControls = $('#draw-controls');
  const radiusControls = $('#radius-controls');
  if (drawMode === 'polygon') {
    status.textContent = `Tap the map to add corners (${draftPoints.length} so far).`;
    drawControls.hidden = false;
    radiusControls.hidden = true;
    $('#btn-finish-draw').disabled = draftPoints.length < 3;
    $('#btn-finish-draw').textContent = `Finish (${draftPoints.length})`;
  } else if (drawMode === 'circle') {
    status.textContent = draftCenter
      ? 'Tap again to move the centre, or set the radius below.'
      : 'Tap the map to place the centre of your radius.';
    drawControls.hidden = true;
    radiusControls.hidden = false;
    $('#radius-slider').value = draftRadius;
    $('#radius-label').textContent = formatRadius(draftRadius);
    $('#btn-use-radius').disabled = !draftCenter;
  } else {
    drawControls.hidden = true;
    radiusControls.hidden = true;
    status.textContent = state.area
      ? (state.area.type === 'polygon' ? 'Polygon area selected.' : `Radius area selected (${formatRadius(state.area.radius)}).`)
      : 'No area yet — draw a polygon or pick a radius.';
  }
  $('#btn-find').disabled = !state.area || loading;
  $('#btn-clear-area').disabled = !state.area && !drawMode;

  // pub dropdown — the full raw list of found POIs; removed pubs stay here
  const dd = $('#pub-dropdown');
  dd.hidden = loading || !state.pois.length;
  $('#pub-dropdown-summary').textContent = `All found pubs (${state.pois.length})`;
  $('#pub-count').textContent = state.pois.length ? `${state.pois.length} found` : '';
  $('#find-message').textContent = loading
    ? 'Searching Overpass…'
    : (!state.pois.length && findMessage ? findMessage : '');
  // v0.9.0 item 3: keep the off-route visibility control in sync (the click
  // handler owns edits; this runs on every planner render, load included).
  document.querySelectorAll('[data-action="off-route-view"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.offRouteView);
  });
  const shown = filteredPubs();
  const q = pubFilter.trim();
  const list = $('#pub-list');
  if (loading) {
    list.innerHTML = '<div class="hint">Searching Overpass…</div>';
  } else if (!state.pois.length) {
    list.innerHTML = '';
  } else {
    const head = q
      ? `<div class="hint">${shown.length
          ? `Showing ${shown.length} of ${state.pois.length}`
          : `No pubs match &ldquo;${esc(pubFilter.trim())}&rdquo;`}</div>`
      : '';
    list.innerHTML = head + shown.map(pubRow).join('');
  }

  // v0.8.0 item 1: keep the Google-ratings Worker URL input in sync (the
  // change listener above owns edits; setInput never clobbers a focused field).
  setInput($('#set-worker-url'), state.ratingsWorkerUrl);

  // clear-all button: two-step arm/confirm
  const clearBtn = $('#btn-clear-all');
  clearBtn.disabled = loading || (!clearArmed && !state.area && !state.pois.length);
  clearBtn.textContent = clearArmed ? 'Tap again to clear everything' : 'Clear all';
  clearBtn.classList.toggle('armed', clearArmed);

  // start + dinner reservation cards
  renderStartCard();
  renderDinnerCard();

  // route card
  const route = routeStops();
  $('#btn-start-crawl').disabled = route.length === 0;
  renderRouteSummary(route);
  renderRouteList(route);
  renderPlanControls();
  renderPlanReport();

  // map markers — ALL found POIs; out-of-tour stay dimmed
  const dinnerId = state.dinner ? (state.dinner.poiId || DINNER_ID) : null;
  const startId = startPoiId();
  // v0.4.11 item 4: route pubs wear their tour number (the 5·Tour list's
  // numbering — 1..n) and the start pub carries 'S' (so the special S below
  // is skipped — no overlap). Non-route pubs stay plain amber; visited
  // darkens. Numbering lives until the tour is cleared.
  const labels = new Map(route.map((p, i) => [p.id, String(i + 1)]));
  if (startId) labels.set(startId, 'S');
  // startId/dinnerId in the key: the popup's active role buttons must refresh
  // when a role is set or cleared (v0.4.3). v0.4.11: visitedIds joins the key
  // — the visited darkening must refresh with it.
  const key = `planner|${route.map((p) => p.id).join(',')}|${state.starredIds.join(',')}|${state.pois.length}|${state.visitedIds.join(',')}|${dinnerId || ''}|${startId || ''}|${state.offRouteView}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      starredIds: state.starredIds,
      labels,
      visitedIds: state.visitedIds,
      dinnerId,
      startId,
      offRouteView: state.offRouteView, // v0.9.0 item 3
      onRoleAction: popupRoleAction,
      // v0.8.0: Google ratings — both hooks self-gate on the Worker URL;
      // with the feature off the popup is byte-identical to pre-v0.8.0.
      popupExtras: popupExtrasFor,
      onPopupOpen: popupRatingsOpened,
      onClick: (pub) => {
        // Marker click toggles CANDIDACY (v0.4.2 OP planner): tap a candidate
        // to exclude it from the next Plan tour, tap an excluded pub to
        // re-include it. Starred stops are protected; the dinner stop is
        // managed from its card — no toggle here.
        if (isDinnerStopId(pub.id)) return;
        if (state.excludedIds.includes(pub.id)) {
          includePub(pub.id);
        } else if (isStarred(pub.id)) {
          flashHint('Un-star to exclude this pub.');
        } else if (!excludePub(pub.id)) {
          // Pool exclusion (v0.4.1): the start pub serves its role only.
          if (isRoleLocked(pub.id)) flashHint('That pub is the start point — one pub, one role.');
        }
        save();
        render();
      },
    });
    markerKey = key;
  }
  const start = startNode();
  // v0.4.2: NO route lines until the tour is planned — "the route between the
  // points should not be drawn until I press optimise". Markers stay; only the
  // connecting path waits for Plan tour (or the one-shot plan after Find).
  // v0.5 item a: road-accurate when the geometry cache holds the circuit.
  const roadLine = state.routeSolved ? drawRouteLine(route, start) : false;
  if (!state.routeSolved) renderRoute([]);
  if (roadLine) $('#matrix-attr').hidden = false; // road geometry carries the OSM/OSRM attribution too
  // v0.4.11: the start PUB's marker carries the 'S' — skip the special S to
  // avoid the overlap; a map-point start keeps its special S.
  renderSpecial(startId ? null : start, state.dinner && !state.dinner.poiId ? state.dinner.point : null);
  renderSelection(null); // no selection in the planner — clear any leftover ring/lines
  renderTravelLeg(null, null); // v0.4.15 item 5: no travel highlight in the planner
  renderTravelledLegs(null);   // v0.4.16: no travelled-edge darkening in the planner
}

function pubRow(pub) {
  // v0.4.2: the dropdown's Add/✕ verbs edit CANDIDACY (the candidate pool),
  // not tour membership — "Plan tour" selects the subset that fits.
  const excluded = state.excludedIds.includes(pub.id);
  const starred = isStarred(pub.id);
  const name = esc(pub.name || `Unnamed ${pub.amenity || 'pub'}`);
  const hours = pub.openingHours ? `<span class="hrs">${esc(pub.openingHours)}</span>` : '';
  // Pool exclusion (v0.4.1): a found pub serving as the START leaves the
  // visitable pool — no Add button until the role is removed. (The dinner pub
  // stays in the route as the dinner stop, so it keeps its Remove button —
  // which cancels the reservation.)
  if (startPoiId() === pub.id) {
    return `<div class="pub-row">
      <span class="pub-name">${starred ? '<span class="star-ic" title="Must visit">★</span> ' : ''}${name}</span>
      <span class="badge" title="This pub is the start point — it leaves the visitable pool until you reset the start">start</span>
      ${hours}
    </div>`;
  }
  return `<div class="pub-row">
    <span class="pub-name">${starred ? '<span class="star-ic" title="Must visit">★</span> ' : ''}${name}</span>
    <span class="badge">${pub.amenity === 'bar' ? 'bar' : 'pub'}</span>
    ${hours}
    ${excluded
      ? `<button class="btn tiny" type="button" data-action="add-pub" data-id="${esc(pub.id)}" title="Re-include as a candidate for the next Plan tour">Add</button>`
      : `<button class="btn tiny danger" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Exclude from the next Plan tour"'} aria-label="Exclude from candidacy">✕ Remove</button>`}
  </div>`;
}

function starBtn(pub) {
  const on = isStarred(pub.id);
  return `<button class="btn tiny star-btn${on ? ' on' : ''}" type="button" data-action="toggle-star" data-id="${esc(pub.id)}" aria-label="${on ? 'Un-star' : 'Star'} — must visit" title="${on ? 'Must visit — un-star to allow removal' : 'Mark as must visit'}">${on ? '★' : '☆'}</button>`;
}

function renderPlanControls() {
  document.querySelectorAll('[data-action="basis"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.solveBasis);
  });
  document.querySelectorAll('[data-action="units"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.units);
  });
  // v0.4.11 item 2: the solver toggle sits with the basis/units controls.
  document.querySelectorAll('[data-action="solver"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.solver);
  });
  const btn = $('#btn-plan');
  const { nodes } = planningSet();
  const stale = !state.routeSolved && nodes.length >= 2;
  btn.disabled = solving || nodes.length < 2;
  btn.textContent = solving ? 'Planning…' : 'Plan tour';
  btn.classList.toggle('cta', stale); // stale plan: Plan tour is the primary CTA
  const hint = $('#plan-hint');
  if (solving && solvePhase) {
    // v0.10.0 item 1: the live phase list — what the plan is doing RIGHT NOW,
    // next to the button, instead of one silent "Planning…".
    hint.textContent = solvePhase;
    hint.hidden = false;
  } else if (matrixHint) {
    hint.textContent = matrixHint;
    hint.hidden = false;
  } else if (stale && state.routeIds.length > 0) {
    // v0.4.8 item 2: a planning edit (star, exclude, …) since the last Plan
    // tour — the old tour stays on screen; say so plainly. No auto-replan:
    // the route stays gated on "Plan tour".
    hint.textContent = 'Plan changed — press Plan tour to re-apply.';
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

// The plan report (v0.4.2): what the last Plan tour dropped and why, or why
// the plan is INFEASIBLE — the OP planner may DROP non-mandatory candidates
// that don't fit the [start, finish-by] budget; mandatory (starred + dinner)
// are never dropped, they make the plan infeasible instead. v0.4.11 item 2:
// a TSP full-tour budget failure auto-falls-back to OP — the notice says so
// (when OP found a tour that fits), and the TSP SOFT dinner (feasible but
// outside the window) warns how far off it lands.
function renderPlanReport() {
  const el = $('#plan-report');
  if (!el) return;
  if (!lastPlan) { el.innerHTML = ''; el.hidden = true; return; }
  el.hidden = false;
  const endLabel = formatClock(endByMinutes());
  let html = '';
  // v0.4.14: the hard pub cap — the oversized-pool refusal. In TSP mode with
  // a start this no longer dead-ends (v0.10.5: solveWithFallback hands the
  // pool to OP); it reaches here from the degraded no-start path only
  // (doPlanTour, no depot for OP to close a circuit on). Say how many were
  // found, the limit, and what to do. The current tour (if any) is untouched.
  if (lastPlan.reason === 'too-many-pubs') {
    const n = state.pois.length;
    html += `<div class="sim-bad">INFEASIBLE — ${n} pub${n === 1 ? '' : 's'} found, but a plan can't take more than ${MAX_PLAN_PUBS} at once: the route search can't finish over more than ${MAX_PLAN_PUBS} pubs. Exclude pubs (✕) or narrow the search area to ${MAX_PLAN_PUBS} or fewer, then press Plan tour again.</div>`;
  }
  // v0.4.11 / v0.10.5: the TSP full tour couldn't happen and OP ran instead —
  // only worth saying when OP actually found a tour (both failed → INFEASIBLE
  // speaks). fellBack names the trigger: a budget overrun says so with the end
  // time; an oversized pool (the v0.10.5 hand-off) says how many were found —
  // "the full-tour plan overruns …" would be false there (it never solved).
  if (lastPlan.fellBack && lastPlan.feasible) {
    html += lastPlan.fellBack === 'too-many-pubs'
      ? `<div class="sim-warn">Found ${state.pois.length} pubs — a full tour can't take them all (max ${MAX_PLAN_PUBS}). Showing the best tour that fits; the dropped pubs below stay candidates.</div>`
      : `<div class="sim-warn">Couldn't fit all pubs — showing the best tour that fits (the full-tour plan overruns ${endLabel}). The dropped pubs below stay candidates.</div>`;
  }
  if (lastPlan.reason === 'no-time') {
    html += `<div class="sim-bad">INFEASIBLE — the finish-by time (${endLabel}) is at or before the start. Set a later finish-by (or an earlier start) and plan again.</div>`;
  } else if (lastPlan.reason === 'mandatory-overflow') {
    html += `<div class="sim-bad">INFEASIBLE — even the must-visits alone (starred pubs + dinner) don't fit before ${endLabel}. Un-star some stops, shorten the dwells, or finish later. The tour shown is the best attempt.</div>`;
  } else if (lastPlan.reason === 'window') {
    const win = dinnerWindow();
    const v = lastPlan.violation;
    // Which bound broke: the planned tour's projected dinner arrival
    // (simulateCurrent runs the forward sim on the current routeIds order).
    const res = simulateCurrent();
    const arr = res ? res.sim.dinnerArrivalMin : null;
    const side = win && arr != null
      ? (arr < win.earliestMin ? ' EARLY' : arr > win.latestMin ? ' LATE' : '')
      : '';
    html += `<div class="sim-bad">INFEASIBLE — no tour of the candidates fits the budget AND lands dinner inside its window${win ? ` (${formatClock(win.earliestMin)}–${formatClock(win.latestMin)})` : ''}${side ? `: the best tour arrives ${formatTime(v)} ${side}` : ''}. Move the dinner reservation, widen the window, or plan again with more time.</div>`;
  }
  // v0.4.11: the TSP SOFT dinner — feasible, but the arrival lands outside
  // the window (only TSP can be feasible with a violation: an OP window miss
  // is infeasible). Keep dinner, say how far off it lands.
  if (lastPlan.feasible && lastPlan.violation > 0) {
    const win = dinnerWindow();
    const res = simulateCurrent();
    const arr = res ? res.sim.dinnerArrivalMin : null;
    const side = win && arr != null ? (arr < win.earliestMin ? 'before' : 'after') : 'outside';
    html += `<div class="sim-warn">Dinner lands about ${formatTime(lastPlan.violation)} ${side} its window — kept anyway: the full-tour plan visits every pub. Move the reservation or widen the window to bring it back inside.</div>`;
  }
  if (lastPlan.droppedIds.length) {
    // v0.4.12: per-row actions mirroring the Found-pubs rows — Undrop (a
    // one-shot pin: the pub is forced into the NEXT plan; if it cannot fit,
    // the plan says INFEASIBLE instead of dropping it silently) + the same
    // star button the route list uses.
    const pubs = lastPlan.droppedIds.map((id) => pubById(id)).filter(Boolean);
    if (pubs.length) {
      const rows = pubs.map((p) => {
        const name = esc(p.name || `Unnamed ${p.amenity || 'pub'}`);
        const pinned = isPinned(p.id);
        return `<div class="pub-row">
          <span class="pub-name">${name}</span>
          <span class="badge">${p.amenity === 'bar' ? 'bar' : 'pub'}</span>
          <button class="btn tiny${pinned ? ' danger' : ''}" type="button" data-action="toggle-pin" data-id="${esc(p.id)}" title="${pinned ? 'Un-pin — the next Plan tour may drop it again if it does not fit' : 'Force into the next tour — press Plan tour to apply'}">${pinned ? 'Pinned ✓' : 'Undrop'}</button>
          ${starBtn(p)}
        </div>`;
      }).join('');
      html += `<details class="plan-drops">
        <summary>Dropped ${pubs.length} pub${pubs.length === 1 ? '' : 's'} — didn't fit before ${endLabel}</summary>
        <div class="hint">They stay candidates. <strong>Undrop</strong> forces a pub into the next plan (a must-visit for that plan — press Plan tour to apply); <strong>★</strong> marks a must-visit in every plan.</div>
        ${rows}
      </details>`;
    }
  }
  // v0.4.9 item 1: a clean success leaves nothing to report — hide the box
  // instead of leaving an empty (or stale-looking) one behind.
  el.innerHTML = html;
  el.hidden = !html;
}

// ---- Google ratings (v0.8.0 item 4) -----------------------------------------
// Feature gate: state.ratingsWorkerUrl. EMPTY = fully off — every helper below
// returns plain/nothing, no fetch is ever kicked, and the popups stay
// byte-identical to pre-v0.8.0. Settled entries come from js/placeratings.js
// (session cache); the badge itself is display-only (a closed pub is TOLD,
// never auto-excluded — spec).

let ratingsRenderPending = false;
// Coalesce settle-triggered re-renders (many pubs can settle in one burst).
function scheduleRatingsRender() {
  if (ratingsRenderPending) return;
  ratingsRenderPending = true;
  setTimeout(() => { ratingsRenderPending = false; render(); }, 0);
}

// Lazy per-pub fetch — called when a row/popup renders without a settled
// entry. ONE request per pub (placeratings dedupes); on settle the matched
// placeId rides onto the pub (persisted — placeIds are TOS-exempt) and the
// view re-renders. Never rejects (failures are cached entries, shown as a dash).
function ensureRatingsRendered(pub) {
  const url = state.ratingsWorkerUrl;
  if (!url) return Promise.resolve(null);
  return ensureRatings(pub, url).then((entry) => {
    if (entry && entry.status === 'match' && entry.match.placeId) {
      const p = pubById(pub.id);
      if (p && !p.placeId) { p.placeId = entry.match.placeId; save(); }
    }
    scheduleRatingsRender();
    return entry;
  });
}

// A row's ratings entry — settled badge, or kick the lazy fetch (deduped).
// Feature off → null, nothing kicks.
function rowRatings(pub) {
  const entry = ratingsEntry(pub.id);
  if (!entry && state.ratingsWorkerUrl) ensureRatingsRendered(pub);
  return entry;
}

// The settled badge: ★ rating (count), closed badge, "not found", or a muted
// dash (infra failure — NOT "not found"). '' while nothing is known yet.
function ratingsBadge(entry) {
  if (!entry) return '';
  if (entry.status === 'error') {
    return '<span class="g-dash" title="Ratings lookup failed — no retry this session">—</span>';
  }
  if (entry.status === 'notFound') return '<span class="g-none">not found</span>';
  const m = entry.match;
  if (!m) return '';
  let h = '';
  if (m.rating != null) {
    h += `<span class="g-stars" title="Google rating">★ ${Number(m.rating).toFixed(1)}`;
    if (m.userRatingsTotal != null) {
      h += ` <span class="g-count">(${Number(m.userRatingsTotal).toLocaleString()})</span>`;
    }
    h += '</span>';
  }
  // businessStatus: match case-insensitively on the substring (NOTES §3 —
  // wording may change; missing/unknown = assume open). DISPLAY ONLY.
  if (typeof m.businessStatus === 'string'
      && m.businessStatus.toUpperCase().includes('CLOSED_PERMANENTLY')) {
    h += '<span class="g-closed" title="Reported permanently closed on Google Maps — kept in the tour, your call">Permanently closed</span>';
  }
  return h;
}

// The pub's name as inner HTML — a Google Maps link when a confident match
// carries an http(s) mapsUrl (spec item 2), else plain escaped text. mapsUrl
// comes from the Worker (trust boundary): only http(s) URLs become hrefs.
function nameInner(pub, entry, fallback) {
  const name = esc(pub.name || fallback);
  const m = entry && entry.status === 'match' ? entry.match : null;
  const url = m && typeof m.mapsUrl === 'string' ? m.mapsUrl : null;
  if (!url || !/^https?:\/\//i.test(url)) return name;
  return `<a href="${esc(url)}" target="_blank" rel="noopener" title="Open this pub in Google Maps">${name}</a>`;
}

// The popup's ratings block: badge + the per-popup "Google Maps" credit
// (shown only when a match renders — Google content on display; NOTES §5:
// one credit per visual container that shows ratings).
function popupRatingsInner(entry) {
  const attr = entry && entry.status === 'match'
    ? '<span class="g-attr" translate="no">Google Maps</span>'
    : '';
  return ratingsBadge(entry) + attr;
}

// renderPois hook: the popup's extras for a pub — null when the feature is
// off (the plain popup, zero DOM change). Bind-time only: a pending entry
// renders an empty slot that popupopen fills in place.
function popupExtrasFor(pub) {
  if (!state.ratingsWorkerUrl) return null;
  const entry = ratingsEntry(pub.id);
  return {
    nameHtml: nameInner(pub, entry, `Unnamed ${pub.amenity || 'pub'}`),
    ratingsHtml: popupRatingsInner(entry),
  };
}

// renderPois hook: a popup opened without a settled rating kicks the lazy
// fetch and fills its badge + name link IN PLACE when the entry lands (the
// bind-time HTML predates the match). Cached entries refresh immediately.
function popupRatingsOpened(pub, el) {
  if (!state.ratingsWorkerUrl || !el) return;
  const refresh = () => {
    const entry = ratingsEntry(pub.id);
    const slot = el.querySelector('[data-gratings]');
    if (slot) slot.innerHTML = popupRatingsInner(entry);
    const nameEl = el.querySelector('[data-pubname]');
    if (nameEl) nameEl.innerHTML = nameInner(pub, entry, `Unnamed ${pub.amenity || 'pub'}`);
  };
  if (ratingsEntry(pub.id)) { refresh(); return; }
  ensureRatingsRendered(pub).then(refresh);
}

function renderRouteSummary(route) {
  const el = $('#route-summary');
  if (route.length === 0) {
    el.innerHTML = state.pois.length
      ? '<span class="hint">No tour yet — press <strong>Plan tour</strong> to pick the pubs that fit your night.</span>'
      : '<span class="hint">Find pubs (or tap markers) to build the candidate pool, then press <strong>Plan tour</strong>.</span>';
    $('#matrix-attr').hidden = true;
    return;
  }
  if (!state.routeSolved) {
    el.innerHTML = `<strong>${route.length} ${route.length === 1 ? 'stop' : 'stops'}</strong> · <span class="stale-tag">not planned</span>`;
    $('#matrix-attr').hidden = true;
    return;
  }
  const s = routeStats(route);
  // v0.4.13: the summary is DWELL-INCLUSIVE too — travel + the dwells the
  // tour's stops carry, split driving / drinking / dining (OTC's "to go"
  // quotes the same model).
  const dw = dwellSplitMinutes(route);
  const breakdown = dwellBreakdown(s.min, dw.drinking, dw.dining);
  el.innerHTML = `<strong>${route.length} ${route.length === 1 ? 'stop' : 'stops'}</strong> · ${formatDistance(s.km, state.units)} · ${formatTime(s.min + dw.drinking + dw.dining)} <span class="hint">${breakdown ? `${breakdown} · ` : ''}${s.label}</span>`;
  $('#matrix-attr').hidden = !s.road;
}

function renderRouteList(route) {
  const el = $('#route-list');
  if (route.length === 0) { el.innerHTML = ''; return; }
  // v0.4.2: no manual ↑/↓ — the OP planner owns the order ("Plan tour").
  // ✕ excludes the pub from candidacy (and from this tour); ★ marks a
  // must-visit (mandatory in every plan). S and F are the SAME point (the
  // depot): the circuit starts and ends there, so both endpoints appear in
  // the list — pubs keep the stop numbering (1..n), S/F are the endpoints.
  // v0.8.0: Google ratings — feature-gated (workerUrl ''); rows with a
  // settled entry show the badge, a pending one kicks the lazy fetch.
  const ratingsOn = !!state.ratingsWorkerUrl;
  const start = startNode();
  let html = '';
  if (start) {
    const startPub = startPoiId() ? pubById(startPoiId()) : null;
    const sEntry = startPub && ratingsOn ? rowRatings(startPub) : null;
    const sName = startPub
      ? nameInner(startPub, sEntry, 'Unnamed pub')
      : 'Your start point';
    const sBadge = ratingsBadge(sEntry);
    html += `<div class="route-row route-endpoint">
      <span class="route-num endpoint-s">S</span>
      <span class="route-name">${sName}</span>
      ${sBadge ? `<span class="g-slot">${sBadge}</span>` : ''}
      <span class="route-leg hint">start &amp; finish — same point</span>
    </div>`;
  }
  let prev = start;
  html += route.map((pub, i) => {
    // v0.4.10 item 1: legs follow the ACTIVE basis — road distance from the
    // cached OSRM matrix when Drive has one, else the basis's straight-line
    // estimate (legStats; the card's summary line above quotes the basis).
    const leg = prev ? formatDistance(legStats(prev, pub, prev).km, state.units) : '';
    prev = pub;
    const entry = ratingsOn ? rowRatings(pub) : null;
    const name = nameInner(pub, entry, `Unnamed ${pub.amenity || 'pub'}`);
    const badge = ratingsBadge(entry);
    const starred = isStarred(pub.id);
    return `<div class="route-row">
      <span class="route-num">${i + 1}</span>
      ${starBtn(pub)}
      <span class="route-name">${name}</span>
      ${badge ? `<span class="g-slot">${badge}</span>` : ''}
      <span class="route-leg">${leg}</span>
      <span class="route-btns">
        <button class="btn tiny" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Exclude — stays a candidate in the dropdown"'} aria-label="Exclude from the tour">✕</button>
      </span>
    </div>`;
  }).join('');
  if (start) {
    const backLeg = route.length
      ? formatDistance(legStats(route[route.length - 1], start, route[route.length - 1]).km, state.units)
      : '';
    html += `<div class="route-row route-endpoint">
      <span class="route-num endpoint-s">F</span>
      <span class="route-name">Finish — back at the start</span>
      <span class="route-leg">${backLeg}</span>
    </div>`;
  }
  // v0.8.0: one "Google Maps" credit per list showing ratings (NOTES §5 —
  // text only, translate="no", never wrapped or localised).
  if (ratingsOn) html += '<div class="attr" translate="no">Google Maps</div>';
  el.innerHTML = html;
}

// ---- start point + dinner reservation cards (v0.4) -------------------------

function renderStartCard() {
  // Static shells live in index.html; this fills them (inputs survive
  // re-renders, so an open dropdown / mid-typed time is not clobbered).
  const explicit = !!state.startPoint;
  // v0.4.11: no GPS — there is no "follow my current location" default. With
  // no start set the route stays an open path (degraded); the crawl's stop 1
  // is then the route's first stop.
  const where = explicit
    ? (startPoiId()
      ? 'A found pub is the start — stop 1 of the crawl, and the route starts and ends there. The pub leaves the visitable pool until you reset.'
      : 'Pinned on the map — stop 1 of the crawl; the route starts and ends here.')
    : 'No start set — the route stays an open path (no depot, no return leg) and the crawl’s stop 1 is the route’s first stop. Pick a pub or set the start on the map to close the circuit.';
  $('#start-where').textContent = where;
  $('#start-pick-hint').hidden = !pickStart;

  // Start-from-pub picker (v0.4.1): the found pubs. Role-locked dinner pub is
  // offered but refused on change (one pub, one role) with a visible reason.
  const sel = $('#start-poi');
  const key = state.pois.map((p) => p.id).join(',') + '|' + (startPoiId() || '@none');
  if (sel.dataset.key !== key) {
    sel.innerHTML =
      (!explicit ? '<option value="" selected>— no start set —</option>'
        : startPoiId() ? ''
        : '<option value="" selected>— map point —</option>') +
      state.pois
        .map((p) => `<option value="${esc(p.id)}"${startPoiId() === p.id ? ' selected' : ''}>${esc(p.name || 'Unnamed pub')}</option>`)
        .join('');
    sel.dataset.key = key;
  }
  const pickBtn = $('#btn-pick-start');
  pickBtn.classList.toggle('primary', pickStart);
  pickBtn.textContent = pickStart ? 'Cancel' : (explicit ? 'Move start on map' : 'Set start on map');
  $('#btn-clear-start').hidden = !explicit;

  const plan = state.startPlan || { targetTime: null, dwell: DEFAULT_DWELL_START };
  setInput($('#start-target-time'), plan.targetTime || formatClock(crawlStartMinutes));
  setInput($('#end-time'), state.endTime || '00:00');
  setInput($('#start-dwell-slider'), String(plan.dwell));
  setInput($('#start-dwell-num'), String(plan.dwell));
  // v0.4.9 item 2: the "Per stop" input lives at the bottom of this card —
  // THE per-stop dwell (the plan's budget dwell AND the check-in countdown).
  setInput($('#dwell-stop-slider'), String(state.dwellPerStop));
  setInput($('#dwell-stop-num'), String(state.dwellPerStop));

  // Departure preview: target + dwell (the simulation departs then); the
  // finish-by shows the wrapped absolute bound the tour must beat.
  const hint = $('#start-sim-hint');
  const dep = departureMinutes();
  hint.textContent = (plan.targetTime
    ? `Departs at ${formatClock(dep)} (start by ${plan.targetTime}${plan.dwell ? ` + ${formatTime(plan.dwell)} at the start` : ''}).`
    : 'No start time set — the crawl departs "now" (the time you loaded the page).')
    + ` You must leave the last pub by ${formatClock(endByMinutes())} (the walk home isn't timed).`;
}

// Only touch an input when it isn't focused — re-renders fire on every GPS
// tick and must not clobber a time the user is mid-way through typing.
function setInput(el, value) {
  if (document.activeElement !== el && el.value !== value) el.value = value;
}

function renderDinnerCard() {
  const d = state.dinner;
  // Three states: no reservation (collapsed note), picker revealed but no
  // reservation yet ("Set dinner reservation…" pressed), and a live reservation.
  const open = !!d || dinnerFormOpen;
  $('#dinner-none').hidden = open;
  $('#dinner-form').hidden = !open;
  $('#dinner-details').hidden = !d;
  if (!open) return;

  // Spot picker: the found pubs (plus a note when it's a hand-picked point).
  // Rebuilt only when the option set actually changes, so an open dropdown
  // survives unrelated re-renders.
  const sel = $('#dinner-poi');
  const key = state.pois.map((p) => p.id).join(',') + '|' + (d ? (d.poiId || '@point') : '@none');
  if (sel.dataset.key !== key) {
    sel.innerHTML =
      (!d ? '<option value="" selected>— choose a pub —</option>'
        : d.poiId ? ''
        : '<option value="" selected>— hand-picked map point —</option>') +
      state.pois
        .map((p) => `<option value="${esc(p.id)}"${d && p.id === d.poiId ? ' selected' : ''}>${esc(p.name || 'Unnamed pub')}</option>`)
        .join('');
    sel.dataset.key = key;
  }
  const pickBtn = $('#btn-pick-dinner');
  pickBtn.classList.toggle('primary', pickDinner);
  pickBtn.textContent = pickDinner ? 'Cancel'
    : !d ? 'Place on map'
    : !d.poiId ? 'Move point on map'
    : 'Use a map point instead';
  $('#dinner-point-hint').textContent = pickDinner
    ? 'Tap the map to place (or move) the dinner point…'
    : !d
      ? 'Choose your dinner spot first — pick a found pub above, or place a point on the map. Once you do, the reservation time and dwell controls appear here.'
      : d.poiId
        ? ''
        : `Dinner point at ${d.point.lat.toFixed(4)}, ${d.point.lng.toFixed(4)} — not a pub; it joins the route as the dinner stop.`;
  if (!d) return; // picker-only state: nothing else to fill in yet

  // Time mode (v0.4.1): fixed reservation time vs free dinner within a range.
  const range = d.timeMode === 'range';
  document.querySelectorAll('[data-action="dinner-time-mode"]').forEach((b) => {
    b.classList.toggle('active', (b.dataset.mode === 'range') === range);
  });
  $('#dinner-fixed-time').hidden = range;
  $('#dinner-range-time').hidden = !range;
  setInput($('#dinner-target-time'), d.targetTime || '');
  setInput($('#dinner-range-start'), d.rangeStart || '');
  setInput($('#dinner-range-end'), d.rangeEnd || '');
  const win = dinnerWindow();
  $('#dinner-time-hint').textContent = range
    ? (win
      ? 'The optimiser picks the order and dinner’s position to land inside the window at minimum route cost. The chosen time becomes your reservation.'
      : 'Set both bounds (earliest no later than latest) to enable the window.')
    : (d.targetTime
      ? 'Hard window: dinner must arrive within 30 min of the reservation. Plan tour checks it.'
      : 'Set a reservation time to enable the window (arrival within 30 min of it, never later).');

  // v0.4.9 item 2: the "Per stop" dwell input moved to the start card — the
  // dinner card keeps only the dinner dwell.
  setInput($('#dwell-dinner-slider'), String(d.dwellDinner));
  setInput($('#dwell-dinner-num'), String(d.dwellDinner));

  // The forward simulation: projected dinner arrival vs the window.
  const out = $('#dinner-sim');
  const res = simulateCurrent();
  if (!res) {
    out.innerHTML = '<div class="hint">Add more stops (or a start point) to simulate the night.</div>';
    return;
  }
  const { sim, road } = res;
  const total = sim.totalTravelMin + sim.totalDwellMin;
  let html = `<div class="sim-grid">
    <div><span class="hint">Depart start</span><strong>${formatClock(departureMinutes())}</strong></div>
    <div><span class="hint">Dinner arrival</span><strong>${sim.dinnerArrivalMin != null ? formatClock(sim.dinnerArrivalMin) : '—'}</strong></div>
    ${!range && d.targetTime ? `<div><span class="hint">Reservation</span><strong>${esc(d.targetTime)}</strong></div>` : ''}
    ${range && win && sim.dinnerArrivalMin != null ? `<div><span class="hint">Effective reservation</span><strong>${formatClock(sim.dinnerArrivalMin)}</strong></div>` : ''}
    <div><span class="hint">Leave last pub</span><strong>${formatClock(sim.lastDepartMin)}</strong></div>
    <div><span class="hint">Back at start</span><strong>${formatClock(sim.endMin)}</strong></div>
  </div>`;
  if (win && sim.dinnerArrivalMin != null) {
    const arr = sim.dinnerArrivalMin;
    // v0.4.10: the dinner card PROJECTS (never verdicts). The INFEASIBLE
    // verdict belongs to the plan attempt and lives ONLY at the top of the
    // Tour card — a live projection must not cry INFEASIBLE before any plan
    // has run (or after a reload).
    if (arr < win.earliestMin) {
      html += `<div class="hint warn">Projection: about ${formatTime(win.earliestMin - arr)} EARLY for the window (earliest ${formatClock(win.earliestMin)}) — Plan tour checks the window.</div>`;
    } else if (arr > win.latestMin) {
      html += `<div class="hint warn">Projection: about ${formatTime(arr - win.latestMin)} LATE for the window (latest ${formatClock(win.latestMin)}) — Plan tour checks the window.</div>`;
    } else if (range) {
      html += `<div class="sim-ok">Feasible — dinner lands at ${formatClock(arr)}, inside your window (${d.rangeStart}–${d.rangeEnd}). Solve to let the optimiser lock this in at minimum route cost.</div>`;
    } else {
      html += `<div class="sim-ok">On time — about ${formatTime(sim.slackMin)} to spare before the reservation.</div>`;
    }
  } else if (!range && !d.targetTime) {
    html += '<div class="hint">No reservation time set — set one to check the window.</div>';
  }
  // v0.4.2: the budget ends at the LAST PUB — departure from the last stop
  // (arrival + its dwell) must beat the finish-by bound. The walk home is
  // untimed ("it doesn't matter how long it takes me to get home"), so the
  // check is on lastDepartMin, not endMin.
  const endBy = endByMinutes();
  if (sim.lastDepartMin > endBy) {
    html += `<div class="hint warn">Projection: you'd leave the last pub at ${formatClock(sim.lastDepartMin)}, after your finish-by (${formatClock(endBy)}) — Plan tour will drop what doesn't fit.</div>`;
  }
  html += `<div class="hint">Travel ${formatTime(sim.totalTravelMin)} + dwell ${formatTime(sim.totalDwellMin)} = <strong>${formatTime(total)}</strong> total · ${road ? 'OSRM road times' : 'straight-line crow estimates'}${sim.fallbackLegs ? ` · ${sim.fallbackLegs} leg${sim.fallbackLegs === 1 ? '' : 's'} fell back to straight-line` : ''}</div>`;
  out.innerHTML = html;
}

/**
 * Live dinner status for the on-crawl pane (v0.4.2): are we running late or
 * too early for dinner, and by how much? v0.4.11: position-free — the ETA
 * comes from the planned timeline (simulateCurrent). Mode 1 compares against
 * the hard window [T−30, T]; mode 2 against the optimiser's picked time (when
 * the plan knows it) and the user's range. Returns null when there is nothing
 * to say.
 */
function dinnerLiveStatus() {
  const d = state.dinner;
  if (!d) return null;
  const dinnerId = d.poiId || DINNER_ID;
  if (state.visitedIds.includes(dinnerId)) return { visited: true };
  if (!state.routeIds.includes(dinnerId)) return null; // dinner left the route
  const win = dinnerWindow();
  if (!win) return null; // no usable window → nothing to be late/early for
  const res = simulateCurrent();
  const etaMin = res && res.sim.dinnerArrivalMin != null ? res.sim.dinnerArrivalMin : null;
  if (etaMin == null) return null; // dinner not reachable on the remaining route
  // Mode 2: the LATE bound is the optimiser's picked time when the plan knows
  // one inside the range; else the range end. The EARLY bound is always the
  // window's earliest (range start / T−30).
  let lateRef = win.latestMin;
  if (d.timeMode === 'range') {
    const res = simulateCurrent();
    const pick = res ? res.sim.dinnerArrivalMin : null;
    if (pick != null && pick >= win.earliestMin && pick <= win.latestMin) lateRef = pick;
  }
  return { ...dinnerSlack(etaMin, win.earliestMin, lateRef), etaMin, win };
}

function renderDinnerStatus(vm) {
  const el = $('#dinner-status');
  const info = dinnerLiveStatus();
  if (!info) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  if (info.visited) { el.innerHTML = '<div class="sim-ok">Dinner — visited ✓</div>'; return; }
  const eta = `Dinner ${formatClock(info.etaMin)}`;
  if (info.status === 'late') {
    el.innerHTML = `<div class="sim-bad">${eta} — ${formatTime(info.minutes)} late</div>`;
  } else if (info.status === 'early') {
    el.innerHTML = `<div class="sim-warn">Too early — window opens ${formatClock(info.win.earliestMin)} · ${eta} is ${formatTime(info.minutes)} early</div>`;
  } else {
    el.innerHTML = `<div class="sim-ok">${eta} — on track, ${formatTime(info.minutes)} to spare</div>`;
  }
}

function renderOncrawl() {
  // v0.4.9 item 3: the drop suggestion may quote road times when the Drive
  // basis has a cached matrix for the remaining stops (see suggestionMatrixFor).
  const vm = computeOncrawl(state, { durationsFor: suggestionMatrixFor });

  // Display numbering re-roots at the selected pub (bug A): the selected pub
  // becomes stop 1 ("from here"), later stops count up, and earlier ones wrap
  // to the end (the route is a circuit). DISPLAY ONLY — the journey itself is
  // never reordered by selecting; that's what "Go next" is for.
  const displayRoute = routeOrderFrom(vm.routePubs, selectedPoiId);

  // Route box: progress + remaining distance/time + basis note. Always visible
  // and position-independent (the crawl reads routeIds, not your fix).
  // v0.4.6: the header quotes the NUMBERED next stop (the route list below,
  // vm.stops) so "Stop x of n" matches the highlighted row even when a skip
  // or "Go next" makes visitedCount+1 drift from the list's numbering.
  // v0.4.11 item 3: before Start the current location IS stop 1 (the start
  // pub) — the header reads "Stop 1 of n" until the crawl moves on.
  const nextStop = vm.stops.find((s) => s.next);
  const stopNo = state.crawlPhase === 'start' && vm.startStop
    ? 1
    : nextStop ? nextStop.num : Math.min(vm.visitedCount + 1, vm.totalCount);
  $('#crawl-progress').textContent = vm.done
    ? (vm.totalCount ? `${vm.totalCount} of ${vm.totalCount} stops done` : 'No stops left')
    : `Stop ${stopNo} of ${vm.totalCount} · ${vm.routePubs.length} to go`;
  // v0.5 item f: the End-crawl arm's label — armed it reads "Press again to
  // end" (the .armed class is the shared two-step style, css line ~165).
  const endBtn = $('#btn-end-crawl');
  if (endBtn) {
    endBtn.textContent = endArmed ? 'Press again to end' : 'End crawl';
    endBtn.classList.toggle('armed', endArmed);
  }

  const stats = $('#crawl-stats');
  let roadUsed = false;
  if (vm.done) {
    stats.innerHTML = vm.totalCount
      ? '<span class="hint">That’s the last one — crawl complete! 🍻</span>'
      : '<span class="hint">No stops in this route yet — add pubs in Plan mode.</span>';
  } else {
    // "To go" = the rest of the circuit: first remaining stop → … → depot.
    // The leg from the current tour stop to the next stop is the next-stop
    // box's job.
    // Follows the ACTIVE basis: road times from cache when solved with Drive.
    // v0.4.13: DWELL-INCLUSIVE — travel + the dwells the remaining stops
    // carry, split driving / drinking / dining (the solver's model).
    const s = routeStats(vm.routePubs, { fromDepot: false });
    roadUsed = s.road;
    const dw = dwellSplitMinutes(vm.routePubs);
    const breakdown = dwellBreakdown(s.min, dw.drinking, dw.dining);
    stats.innerHTML = `<strong>${formatDistance(s.km, state.units)}</strong> to go · ${formatTime(s.min + dw.drinking + dw.dining)} <span class="hint">${breakdown ? `${breakdown} · ` : ''}${s.label}</span>`;
  }
  $('#crawl-attr').hidden = !roadUsed;

  // v0.4.8: previous stops = the stops the crawl has ACTUALLY visited (the
  // vm.stops done flag), in crawl order — not the planned route. Each row
  // carries its logged stay duration (check-out − check-in; entries without
  // timestamps show no time) and a ✕ that UN-VISITS it (mistake correction:
  // back in the route as not visited, log entry dropped). Skipped stops are
  // not "previous" (they live in the skipped card).
  const stayOf = (id) => {
    for (let i = state.visitLog.length - 1; i >= 0; i--) {
      if (state.visitLog[i].id === id) return state.visitLog[i];
    }
    return null;
  };
  const prev = vm.stops.filter((s) => s.done);
  // v0.4.9 item 4: between consecutive visited stops, show the MEASURED travel
  // time (next check-in − previous check-out) when both timestamps exist; no
  // separator when either is missing (an open stay, a legacy visit) — never a
  // guess. Pure helper travelBetweenLog keeps this honest.
  const travelSep = (a, b) => {
    const min = travelBetweenLog(state, a.pub.id, b.pub.id);
    if (min == null) return '';
    return `<div class="travel-sep" title="Measured travel between these stops">🚶 ${formatTime(min)} between</div>`;
  };
  $('#prev-list').innerHTML = prev.length
    ? prev.map((s, i) => {
        const stay = stayOf(s.pub.id);
        const dur = stay
          ? `<span class="stop-dur" title="Time at this stop">${formatTime((stay.out - stay.in) / 60000)}</span>`
          : '';
        return `
    ${i > 0 ? travelSep(prev[i - 1], s) : ''}
    <div class="route-row crawl-stop done">
      <span class="route-num muted">${s.num}</span>
      ${s.dinner ? '<span class="d-badge" title="Dinner reservation">D</span>' : ''}
      <span class="route-name">${esc(s.pub.name || 'unnamed')}</span>
      ${dur}
      <span class="stop-tag">✓</span>
      <button class="btn tiny ghost" type="button" data-action="unvisit" data-id="${esc(s.pub.id)}" title="Undo this visit — back to the route as not visited">✕</button>
    </div>`;
      }).join('')
    : '<div class="hint">No stops visited yet — check in at one from the location box.</div>';

  // v0.4.8 item 2: a planning edit since the last Plan tour (star, exclude,
  // …) leaves the old tour on screen — say so; the route stays gated on
  // "Plan tour" (no auto-replan). v0.4.12 item 7: the hint carries its OWN
  // re-plan button — data-action="plan" is the SAME path as the Plan pane's
  // button (onPanelClick → doPlanTour), no new mid-crawl semantics.
  const staleHint = $('#crawl-stale-hint');
  const crawlStale = !state.routeSolved && state.routeIds.length > 0;
  if (solving && solvePhase) {
    // v0.10.0 item 1: the on-crawl re-plan entry gets the SAME live phase
    // text as the Plan pane's hint — shown in the slot its button lived in.
    staleHint.hidden = false;
    staleHint.textContent = solvePhase;
  } else {
    staleHint.hidden = !crawlStale;
    if (crawlStale) staleHint.innerHTML =
      'Plan changed — <button class="btn tiny" type="button" data-action="plan" title="Runs the same Plan tour as the Plan pane">Re-plan now</button> to re-apply.';
  }

  // v0.4.8: keep the crawl-settings controls in sync (never mid-typing).
  setInput($('#set-stayalarm'), String(state.crawlSettings.stayAlarmMin));

  // v0.7.0 item 3: the ranking prompt card and the live ratings view are GONE —
  // the Rank tab carries the night's order now (bands + chart,
  // js/rankinggraph.js), and the alarm session mechanism is retired with them.

  // v0.4.2: live dinner status — late / too early / on track, with the slack.
  renderDinnerStatus(vm);

  renderLocationBox(vm);
  renderDoneStats(vm);

  // Next stop box (orange): the next hop on top; alternatives and the
  // "Route from here" dropdown live INSIDE this box (static shells in
  // index.html, so the <details> open state survives re-renders).
  // v0.4.11 item 5: gated on THE TOUR + the crawl phase — never on a
  // position (GPS is gone; the old gate checked a leftover position flag,
  // which is why this box said "once we know where you are" while the
  // location box right above it showed the tour stop). Tour exists → the
  // next stop ALWAYS appears; no tour → say to plan one.
  const body = $('#next-hop-body');
  if (state.routeIds.length === 0) {
    body.innerHTML = '<div class="hint">Plan a tour to see your next stop.</div>';
  } else if (vm.done) {
    body.innerHTML = '<div class="hint">No pubs left to visit.</div>';
  } else {
    const pub = vm.nextHop;
    // v0.4.11: the leg runs from the CURRENT TOUR POSITION (vm.here — the
    // open stay's pub, the last logged stay, the start stop, or the route's
    // first stop), on the active basis. Shown only when `here` is not the
    // next hop itself (the degraded no-start pre-Start edge).
    const here = vm.here;
    const leg = here && here.id !== pub.id ? legStats(here, pub, here) : null;
    // v0.4.2: "Navigate" hands the device's maps app the next stop's coords via
    // a geo: URI (latitude FIRST). The next stop is a found POI or a hand-picked
    // dinner point — both carry lat/lng; the link is omitted if coords aren't
    // finite rather than rendering a broken href.
    const stopName = pub.name || 'Unnamed ' + (pub.amenity || 'pub');
    const navHref = geoHref(pub.lat, pub.lng, stopName);
    // v0.4.7: the stop's number from vm.stops, so the header, the next box
    // and the previous-stops list all quote ONE numbering.
    const nextNum = vm.stops.find((s) => s.next)?.num;
    // v0.4.8: the LATE alarm — the planned travel time to this stop has
    // passed and the user hasn't checked in (only when the plan knows the
    // leg time; travelDue is set on check-out).
    const late = travelAlarm(state, vm, Date.now());
    body.innerHTML = `
      <div class="hint">Next stop</div>
      <div class="next-name">${nextNum ? `<span class="route-num">${nextNum}</span>` : ''}${starBtn(pub)} ${isDinnerStopId(pub.id) ? '<span class="d-badge" title="Dinner reservation">D</span> ' : ''}${esc(stopName)}</div>
      ${leg ? `<div class="next-meta">${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode} <span class="hint">(${leg.label})</span></div>` : ''}
      ${navHref ? `<div class="next-nav"><a class="btn small ghost" href="${navHref}" rel="noopener">📍 Navigate to ${esc(stopName)}</a></div>` : ''}
      ${late ? `<div class="loc-note warn">⏰ Travel time to ${esc(stopName)} has passed — check in when you arrive.</div>` : ''}
      <div class="row">
        <button class="btn" type="button" data-action="skip" data-id="${esc(pub.id)}">Skip for now</button>
        <button class="btn danger" type="button" data-action="remove-pub" data-id="${esc(pub.id)}" ${isStarred(pub.id) ? 'disabled title="Un-star to remove"' : ''}>Remove</button>
      </div>`;
  }

  // alternatives — inside the next-stop box. v0.4.11: the list is the
  // remaining route minus the next hop, in route order (position-free); each
  // leg runs from the CURRENT TOUR POSITION (vm.here) on the ACTIVE basis —
  // road times from the cached matrix when both ends are route members under
  // Drive, else the basis's straight-line estimate (same legStats the boxes
  // use).
  const altWrap = $('#alt-wrap');
  $('#alt-basis-hint').textContent = state.solveBasis === 'drive'
    ? 'Drive basis — OSRM road times where cached, else driving-speed estimates'
    : 'straight-line crow estimates';
  if (vm.alternatives.length === 0) {
    altWrap.hidden = true;
  } else {
    altWrap.hidden = false;
    $('#alt-list').innerHTML = vm.alternatives.map((a) => {
      const leg = vm.here ? legStats(vm.here, a.pub, vm.here) : null;
      // v0.8.0: Google ratings — feature-gated; pending entries kick the
      // lazy fetch (settled ones render straight from the session cache).
      const entry = state.ratingsWorkerUrl ? rowRatings(a.pub) : null;
      const name = nameInner(a.pub, entry, 'Unnamed pub');
      const badge = ratingsBadge(entry);
      return `
      <div class="alt-row">
        ${starBtn(a.pub)}
        <span class="alt-name">${name}</span>
        ${badge ? `<span class="g-slot">${badge}</span>` : ''}
        ${leg ? `<span class="alt-meta">${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode === 'drive' ? 'drive' : 'walk'}</span>` : ''}
        <button class="btn tiny" type="button" data-action="force-next" data-id="${esc(a.pub.id)}">Go next</button>
      </div>`;
    }).join('')
      // v0.8.0: one credit per list showing ratings (NOTES §5).
      + (state.ratingsWorkerUrl ? '<div class="attr" translate="no">Google Maps</div>' : '');
  }

  // "Route from here" dropdown: tap a name to make that pub the selected
  // point (blue card + blue ring on the map); each row's red ✕ removes the
  // pub from the route (starred protected). Numbering counts from the selected
  // pub when one is set (bug A, display only).
  $('#route-from-list').innerHTML = displayRoute.length
    ? displayRoute.map((p, i) => {
        const starred = isStarred(p.id);
        const fromHere = selectedPoiId === p.id;
        return `<div class="sel-row${fromHere ? ' selected' : ''}">
          <span class="route-num">${i + 1}</span>
          ${isDinnerStopId(p.id) ? '<span class="d-badge" title="Dinner reservation">D</span>' : ''}
          <button class="sel-name" type="button" data-action="select-pub" data-id="${esc(p.id)}">${esc(p.name || 'unnamed')}${fromHere ? ' <span class="sel-from-tag">· from here</span>' : ''}</button>
          <button class="btn tiny danger" type="button" data-action="remove-pub" data-id="${esc(p.id)}" ${starred ? 'disabled title="Un-star to remove"' : 'title="Exclude from candidacy and the tour"'} aria-label="Exclude from the tour">✕</button>
        </div>`;
      }).join('')
    : '<div class="hint">—</div>';

  // v0.4.9 item 3: the drop suggestion — crow (straight-line) by default, or
  // ROAD TIME when the Drive basis has a cached matrix for the remaining stops.
  // The basis note quotes whichever estimate produced the number. v0.4.11:
  // gated on the suggestion alone — it is solved from the current tour
  // position (vm.here), never from a GPS fix.
  const banner = $('#suggestion-banner');
  if (vm.suggestion) {
    const s = vm.suggestion;
    const drive = s.unit === 'min';
    const saveMin = drive ? s.cost : travelMinutes(s.cost, 'walking');
    banner.innerHTML = `
      <div>💡 Dropping <strong>${esc(s.pub.name || 'this pub')}</strong> could save about ${formatTime(saveMin)} <span class="hint">(${drive ? 'driving estimate' : 'straight-line estimate'})</span>.</div>
      <div class="row">
        <button class="btn small" type="button" data-action="remove-pub" data-id="${esc(s.pub.id)}">Drop it</button>
      </div>`;
    banner.hidden = false;
  } else {
    banner.hidden = true;
    banner.innerHTML = '';
  }

  // skipped pool
  const skipEl = $('#skipped-list');
  $('#skip-card').hidden = vm.skippedPubs.length === 0;
  skipEl.innerHTML = vm.skippedPubs.map((p) =>
    `<button class="chip" type="button" data-action="unskip" data-id="${esc(p.id)}">↩ ${esc(p.name || 'unnamed')}</button>`
  ).join('');

  // Map — ALL found POIs in both modes; out-of-route dimmed, nothing hidden.
  // v0.4.11 item 4: route pubs wear their CRAWL-ORDER number — stop 1 (the
  // start pub) shows 'S', the rest count up 2, 3, … (1..n in degraded mode) —
  // over the FULL route order, stable (the display re-rooting above is the
  // dropdown's business, not the map's). Visited keeps its number and
  // darkens; non-route pubs stay plain amber; dinner keeps its D. Numbering
  // lives until the tour is cleared.
  const labels = new Map();
  for (const s of vm.stops) {
    labels.set(s.pub.id, s.pub.id === vm.startStop?.id ? 'S' : String(s.num));
  }
  const dinnerId = state.dinner ? (state.dinner.poiId || DINNER_ID) : null;
  const startId = startPoiId();
  // dinnerId/startId in the key: the popup's active role buttons + the D
  // marker must refresh when a role is set or cleared from the popup (v0.4.3).
  // v0.4.11: the stable route order, the start stop and visitedIds join the
  // key — the numbers and the visited darkening must refresh with them.
  const key = `oncrawl|${state.routeIds.join(',')}|${vm.startStop?.id || ''}|${state.visitedIds.join(',')}|${state.starredIds.join(',')}|${dinnerId || ''}|${startId || ''}|${state.offRouteView}`;
  if (key !== markerKey) {
    renderPois(state.pois, {
      starredIds: state.starredIds,
      labels,
      visitedIds: state.visitedIds,
      dinnerId,
      startId,
      offRouteView: state.offRouteView, // v0.9.0 item 3
      onRoleAction: popupRoleAction,
      // v0.8.0: Google ratings — both hooks self-gate on the Worker URL.
      popupExtras: popupExtrasFor,
      onPopupOpen: popupRatingsOpened,
      onClick: (pub) => {
        selectedPoiId = pub.id; // show it in the (blue) Selected Location box
        render();
      },
    });
    markerKey = key;
  }
  // Blue selection ring + lines: selected point → next stop and all
  // alternatives. The official next-stop line is BRIGHT; alternatives are
  // duller. Each line carries its stats (name · distance · time) at its
  // midpoint, in the line's colour — computed from the SELECTED pub on the
  // active basis, shown when zoomed in (map.js gates the labels).
  const sel = selectedPoiId ? pubById(selectedPoiId) : null;
  const selLines = [];
  if (sel) {
    const targets = [vm.nextHop, ...vm.alternatives.map((a) => a.pub)]
      .filter((p) => p && p.id !== sel.id);
    for (const p of targets) {
      const leg = legStats(sel, p, sel);
      selLines.push({
        lat: p.lat,
        lng: p.lng,
        primary: !!vm.nextHop && p.id === vm.nextHop.id,
        label: `${p.name || 'Unnamed pub'} · ${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode === 'drive' ? 'drive' : 'walk'}`,
      });
    }
  }
  renderSelection(sel, selLines, vm.here); // v0.4.15 item 4: + GREEN ring on the current tour stop
  // The route line closes back to the depot in BOTH modes (v0.4). v0.4.12
  // (bug 6): the line is the FULL planned tour — drawn from routePubsAll,
  // NEVER from `remaining`. Visits/skips shrink the "to go" counts, but the
  // yellow line stays fixed until the route STRUCTURE changes (Plan tour,
  // star/exclude/undrop, clear all). The old bug drew `remaining`, so every
  // check-in visibly removed the pub from the route.
  // v0.5 item a: road-accurate line when the geometry cache holds the circuit
  // (one OSRM /route call per route change; crow straight-line fallback).
  const roadLine = drawRouteLine(vm.routePubsAll, startNode());
  if (roadLine) $('#crawl-attr').hidden = false; // road geometry carries the attribution too
  // v0.4.16: the DARK travelled legs — every travelled leg (consecutive stop
  // pairs, logged stays + the open stay — js/journey.js travelledLegs; a leg
  // darkens on ARRIVAL, matching the visited markers' check-in darkening)
  // renders in the visited-marker dark yellow, ON TOP of the untouched yellow
  // tour and UNDER the green active leg. v0.4.18: in the done phase
  // travelledLegs also returns the WALK HOME (last stop → depot) — Finish!
  // darkens the circuit's final segment too, display-only (no log entry).
  // The overlay rides the log: it persists through the done phase
  // (the completed progress under the stats/confetti) and clears with the log
  // (End crawl / Clear all) or in the planner (next render pass). Drawn after
  // renderRoute and before renderTravelLeg — the per-pass add order keeps the
  // stacking sane: yellow base < dark travelled < green active.
  // v0.5 item a: the overlays ride the SAME road paths as the yellow line —
  // each travelled leg is endpoint-matched to its road leg (matchRoadLeg);
  // an unmatched leg (no geometry, a mid-crawl re-plan) stays straight.
  const roadLegs = currentRoadLegs();
  renderTravelledLegs(travelledLegs(state).map((l) => ({
    ...l,
    path: roadLegs ? matchRoadLeg(roadLegs, l.from, l.to) : null,
  })));
  // v0.4.15 item 5: the GREEN active leg — ONLY while the phase is TRAVEL,
  // the edge being travelled (the stop left → the stop arrived at) highlights
  // green ON TOP of the untouched yellow tour. Decision: it REVERTS on
  // arrival — the travelled route stays the plain yellow line and the green
  // ring marks the stop reached (one green signal at a time, no growing trail).
  const travelling = state.crawlPhase === 'travelling' && vm.here && vm.nextHop;
  renderTravelLeg(
    travelling ? vm.here : null,
    travelling ? vm.nextHop : null,
    // v0.5 item a: the green leg rides the road path too (straight when none).
    travelling && roadLegs ? matchRoadLeg(roadLegs, vm.here, vm.nextHop) : null,
  );
  // Explicit S/D markers stay visible on-crawl. v0.4.11: when the start is a
  // PUB its marker already carries the 'S' (item 4) — the special S is
  // skipped to avoid the overlap; a map-point start keeps its special S.
  renderSpecial(startId ? null : startNode(), state.dinner && !state.dinner.poiId ? state.dinner.point : null);
}

// v0.4.8 item 3, v0.4.11 item 1: ONE location box, ONE state at a time —
// green "Current Location" XOR blue "Selected Location". The current location
// IS the CURRENT TOUR STOP (vm.here) — there is no GPS any more. Selecting a
// pub (map tap, ‹ › browse, the Route-from-here dropdown) → blue; "Return to
// current location" / clearing the selection → green. A selection ON the
// current tour stop's pub IS the current location, so it gets cleared (the
// box stays green — the XOR holds).
function renderLocationBox(vm) {
  const box = $('#loc-box');

  let sel = selectedPoiId ? pubById(selectedPoiId) : null;
  if (sel && vm.here && sel.id === vm.here.id) {
    selectedPoiId = null; // it IS the current location: stay green
    sel = null;
  }

  // -- blue: speculating about a selected pub --
  if (sel) {
    const leg = vm.here ? legStats(vm.here, sel, vm.here) : null;
    const meta = leg
      ? `${formatDistance(leg.km, state.units)} · ${formatTime(leg.min)} ${leg.mode} from ${esc(vm.here.name || 'your current stop')} <span class="hint">(${leg.label})</span>`
      : 'Plan a tour to measure from your current stop.';
    const idx = vm.stops.findIndex((s) => s.pub.id === sel.id);
    const stopNum = idx >= 0 ? vm.stops[idx].num : null;
    box.innerHTML = `
      <div class="loc-sect selected">
        <div class="loc-title blue">Selected location${stopNum ? ` · stop ${stopNum}` : ''}</div>
        <div class="next-name">${starBtn(sel)} ${esc(sel.name || 'Unnamed ' + (sel.amenity || 'pub'))}</div>
        <div class="next-meta">${meta}</div>
        <div class="loc-controls">
          <button class="btn small" type="button" data-action="browse-prev" ${idx > 0 ? '' : 'disabled'} aria-label="Previous stop">‹</button>
          <button class="btn small" type="button" data-action="browse-next" ${vm.stops.length && idx < vm.stops.length - 1 ? '' : 'disabled'} aria-label="Next stop">›</button>
          ${state.routeIds.includes(sel.id)
            ? `<button class="btn small danger" type="button" data-action="remove-pub" data-id="${esc(sel.id)}" ${isStarred(sel.id) ? 'disabled title="Un-star to remove"' : 'title="Exclude from candidacy and the tour"'}>Exclude</button>`
            : ''}
          <button class="btn small ghost" type="button" data-action="clear-selection">Return to current location</button>
        </div>
      </div>`;
    return;
  }

  // -- green: the current location = the current tour stop --
  // v0.4.11: the source / posStatus / "Use GPS" recovery lines are gone —
  // the tour itself is the position. One dwell source: the stay timer reads
  // stayTimerText (state.dwellPerStop). The travel-leg timer reads
  // travelTimerText (travelDue). Before Start the start pub is ALREADY the
  // current location, but the stay timer does NOT open until Start (item 3).
  const here = vm.here;
  const hereName = esc(here ? (here.name || 'unnamed pub') : 'the first stop');
  let headHtml = '';
  if (state.crawlPhase === 'done') {
    headHtml = `<div class="checkin-now"><div class="checkin-at">🍻 Crawl finished${vm.totalCount ? ` — ${vm.visitedCount} of ${vm.totalCount} stops visited` : ''}. End crawl or Clear all to start a new one.</div></div>`;
  } else if (state.checkIn) {
    const since = formatClock((((state.checkIn.at / 60000) % 1440) + 1440) % 1440);
    const t = stayTimerText(state, Date.now());
    // v0.5 item b: the LARGE per-stop countdown + the whole-crawl elapsed line.
    // Both derive from PERSISTED timestamps (state.checkIn.at / crawlStartedAt)
    // — a reload keeps counting from the real start, never from a re-based
    // in-memory counter. The alarm is red + pulsing (CSS .alarm); the beep is
    // transition-gated in the 1 s tick (beepAlarm).
    const el = crawlElapsedText(state, Date.now());
    // v0.5 item c: the "Give me more time" row (+5/+10/+15/+30) and the
    // persistent violation line (dinner window / finish-by busted by the
    // extension — loud + specific, but the extension ALWAYS stands).
    const violation = moreTimeViolation();
    const appliedMin = Number.isFinite(state.checkIn.extraMin) && state.checkIn.extraMin > 0
      ? state.checkIn.extraMin : 0;
    headHtml = `
      <div class="checkin-now">
        <div class="checkin-at">At ${hereName} since ${since}</div>
        <div id="checkin-timer" class="checkin-timer stop-timer${t.alarm ? ' alarm' : ''}">${t.alarm ? '🍻 ' : ''}${t.txt}</div>
        ${el.started ? `<div id="crawl-elapsed" class="crawl-elapsed">Crawl elapsed ${el.txt}</div>` : ''}
        ${appliedMin ? `<div class="hint">+${appliedMin} min applied to this stop</div>` : ''}
        <div class="more-time-row">
          <span class="hint">Give me more time:</span>
          ${[5, 10, 15, 30].map((m) => `<button class="btn small ghost" type="button" data-action="more-time" data-min="${m}">+${m}</button>`).join('')}
        </div>
        ${violation ? `<div class="loc-note warn">${esc(violation)}</div>` : ''}
      </div>`;
  } else if (state.crawlPhase === 'start') {
    headHtml = `<div class="checkin-now"><div class="checkin-at">At ${hereName} — press Start to begin the crawl.</div></div>`;
  } else {
    // Travelling: the travel-leg timer — elapsed since leaving + countdown of
    // the planned leg. Hidden for legacy saves without the leg time (the late
    // alarm still works off `at` alone).
    const tt = travelTimerText(state, Date.now());
    const hop = vm.nextHop;
    if (tt) {
      headHtml = `<div class="checkin-now"><div class="checkin-at">Travelling to ${esc(hop ? (hop.name || 'the next stop') : 'the next stop')}</div><div id="travel-timer" class="checkin-timer${tt.over ? ' warn' : ''}">${tt.txt}</div></div>`;
    }
  }
  // v0.4.10 item 4: the ONE big button (yellow, full width) — Start / Arrived
  // / Hit the Road / Finish!, decided by the crawl phase (crawlButton). No
  // route and no start at all: a "plan a tour first" hint instead of a dead
  // button. Terminal phase: the finished note above is the whole story.
  const btn = crawlButton(state, vm);
  let buttonHtml;
  if (btn) {
    buttonHtml = `<div class="checkin-now"><button class="btn primary crawl-btn" type="button" data-action="${btn.action}">${btn.label}</button></div>`;
  } else if (state.crawlPhase !== 'done') {
    buttonHtml = `<div class="checkin-now"><span class="hint">Plan a tour first — the crawl needs at least one stop.</span></div>`;
  } else {
    buttonHtml = '';
  }
  box.innerHTML = `
    <div class="loc-sect current">
      <div class="loc-title">Current location</div>
      ${headHtml}
      ${buttonHtml}
    </div>`;
}

// v0.7.0: the Rank tab's stop universe — the night's pubs, numbered in route
// order (routeIds first, then any visited stop not on the route). The
// Visited-only toggle (persisted, default off) narrows it to the visited stops.
function rankUniverse() {
  const ids = [];
  const seen = new Set();
  const push = (id) => {
    if (typeof id === 'string' && id && !seen.has(id)) { seen.add(id); ids.push(id); }
  };
  for (const id of state.routeIds || []) push(id);
  for (const id of state.visitedIds || []) push(id);
  if (state.rankVisitedOnly) {
    const visited = new Set(state.visitedIds || []);
    return ids.filter((id) => visited.has(id));
  }
  return ids;
}

// v0.7.0: tap-to-load — a list item or graph node tap toggles the pub into the
// A/B selection: fill A, then B; tap a loaded pub to unload it; a further pick
// replaces A. Predictable, no modifier keys.
function rankToggleLoad(id) {
  if (typeof id !== 'string' || !id) return;
  if (rankA === id) rankA = null;
  else if (rankB === id) rankB = null;
  else if (!rankA) rankA = id;
  else if (!rankB) rankB = id;
  else rankA = id;
  render();
}

// v0.7.0: the A/B comparison controls — v0.10.4 item 1: the pub-pick DROPDOWN is
// gone (user feedback: "the matrix does it ok"). The A/B area DISPLAYS the
// current pair (A vs B — readable so the user knows what they're answering);
// manual pair loading is tap-to-load (matrix cell, list item, graph node). The
// answer row (A wins · ≈ Same · B wins) + undo ↩ / skip ⏭ stay. The answer
// buttons carry the picked names and stay disabled until BOTH sides are set.
// v0.10.4 item 2: EMPTY STATES — fewer than two rankable pubs → a short hint;
// the engine has nothing left to suggest (auto-fill found no pair) → "✓ order
// confirmed". Otherwise the pair display + answer row.
function rankPanelHtml(universe) {
  if (universe.length < 2) {
    return '<div class="rank-empty">Check in at a couple of pubs to start ranking.</div>';
  }
  if (!rankA || !rankB) {
    return '<div class="rank-empty">✓ Order confirmed — nothing left to compare.</div>';
  }
  const aName = resolveStop(state, rankA).name;
  const bName = resolveStop(state, rankB).name;
  return `
    <div class="row rank-ab">
      <span class="rank-pairline">${esc(aName)} <span class="rank-vs">vs</span> ${esc(bName)}</span>
    </div>
    <div class="row rank-choices">
      <button class="btn" type="button" data-action="rank-answer" data-win="a">🍺 ${esc(aName)}</button>
      <button class="btn ghost" type="button" data-action="rank-answer" data-win="tie">≈ Same</button>
      <button class="btn" type="button" data-action="rank-answer" data-win="b">🍺 ${esc(bName)}</button>
    </div>
    <div class="row rank-tools">
      <button class="btn ghost tiny" type="button" data-action="rank-undo">↩ Undo</button>
      <button class="btn ghost tiny" type="button" data-action="rank-skip">⏭ Skip</button>
    </div>`;
}

// v0.7.0: the comparison matrix — rows × columns are the universe's stops.
// v0.9.0 item 1: the axes show each stop's derived pub code (js/abbr.js)
// instead of the stop number — the stop number + full name ride in the axis
// title. A cell is the LATEST comparison between the two stops (re-answering
// REPLACES it): green = the row beat the column, red = the column beat the
// row, grey = a tie, dark = never compared. The current stop's axes are amber;
// the suggested pair (nextPair) carries a dashed outline. Tap a cell → load
// that pair into A/B. ~28px cells, scrollable when wide.
function rankMatrixHtml(universe, codes) {
  const n = universe.length;
  const cur = state.checkIn && state.checkIn.id;
  const latest = new Map(); // pair key → the last record for that pair
  for (const c of state.comparisons || []) {
    if (!validComparison(c)) continue;
    latest.set(pairKey(c.a, c.b), c);
  }
  const curId = universe.includes(cur) ? cur : universe[0];
  // v0.10.4 item 2: skip-aware — the outline marks the pair the auto-fill will
  // load (skipped pairs excluded), so the two never disagree.
  const sug = nextPair(universe, state.comparisons, curId, rankSkipped);
  const sugKey = sug ? pairKey(sug.a, sug.b) : null;
  const name = (i) => resolveStop(state, universe[i]).name;
  // v0.9.0 item 1: axis = the derived code; the title carries stop number + name.
  const code = (i) => codes.get(universe[i]) || String(i + 1);
  const axisTitle = (i) => esc(`Stop ${i + 1} · ${name(i)}`);
  let h = '<div class="rank-mx-scroll"><table class="rank-mx"><thead><tr><th class="rank-mx-corner"></th>';
  for (let j = 0; j < n; j++) h += `<th class="rank-mx-num${universe[j] === cur ? ' cur' : ''}" title="${axisTitle(j)}">${esc(code(j))}</th>`;
  h += '</tr></thead><tbody>';
  for (let i = 0; i < n; i++) {
    h += `<tr><th class="rank-mx-num${universe[i] === cur ? ' cur' : ''}" title="${axisTitle(i)}">${esc(code(i))}</th>`;
    for (let j = 0; j < n; j++) {
      if (i === j) { h += '<td class="rank-mx-cell dark"></td>'; continue; }
      const key = pairKey(universe[i], universe[j]);
      const rec = latest.get(key);
      let cls = 'dark';
      let title = `${name(i)} vs ${name(j)} — not compared`;
      if (rec && rec.win === 'tie') {
        cls = 'grey';
        title = `${name(i)} vs ${name(j)} — about the same`;
      } else if (rec) {
        const rowWins = (rec.win === 'a' && rec.a === universe[i]) || (rec.win === 'b' && rec.b === universe[i]);
        cls = rowWins ? 'green' : 'red';
        title = rowWins ? `${name(i)} beats ${name(j)}` : `${name(j)} beats ${name(i)}`;
      }
      const isSug = sugKey && key === sugKey;
      h += `<td class="rank-mx-cell ${cls}${isSug ? ' suggested' : ''}" data-action="rank-cell" data-i="${i}" data-j="${j}" title="${esc(title)}"></td>`;
    }
    h += '</tr>';
  }
  return h + '</tbody></table></div>';
}

// v0.7.0: the ranking list — deriveOrder's TOTAL order over the universe (best
// first), every stop listed. Visited stops are marked ✓; unvisited wait muted.
// Tap an item → toggle it into the A/B selection. The flat order; the graph
// groups the same order into bands.
function rankListHtml(universe) {
  const order = deriveOrder(universe, state.comparisons);
  const visited = new Set(state.visitedIds || []);
  const items = order.map((id, i) => {
    const s = resolveStop(state, id);
    const isVisited = visited.has(id);
    const inPair = rankA === id || rankB === id;
    return `<li class="rank-list-item${isVisited ? '' : ' muted'}${inPair ? ' pair' : ''}" data-action="rank-load" data-id="${esc(id)}">`
      + `<span class="rank-list-num">${i + 1}</span>`
      + `<span class="rank-list-name">${isVisited ? '✓ ' : ''}${esc(s.name)}</span></li>`;
  }).join('');
  return `<ol class="rank-list">${items}</ol>`;
}

// v0.7.0: the RANK tab — the night's order, always available. THREE views of one
// record: the comparison PANEL (A/B pair display + answer row + undo/skip + the
// matrix), the RANKING LIST (deriveOrder's order, visited marked, unvisited
// muted), and the ranking GRAPH (js/rankinggraph.js winArrows as SVG — every win
// an arrow between any two bands, dashed when it contradicts the consensus). All
// read the SAME state.comparisons; answers go through the unchanged engine
// (recordComparison / undoComparison).
function renderRankView() {
  const universe = rankUniverse();
  const bs = bands(state.comparisons, universe);
  const hint = $('#rank-hint');
  const vToggle = $('#rank-visited-only');
  if (vToggle) vToggle.checked = !!state.rankVisitedOnly;
  // -- nothing to rank (yet): an empty tour and no visits --
  if (!universe.length) {
    $('#rank-ab').innerHTML = '';
    $('#rank-matrix').innerHTML = '';
    $('#rank-list').innerHTML = '';
    $('#rank-chart-card').hidden = true;
    hint.textContent = 'Nothing to rank yet — start a crawl and check in at pubs; '
      + 'the comparisons you make there build the night’s order here, any time.';
    return;
  }
  // v0.9.0 item 1: short derived codes for the matrix axes + graph nodes —
  // recomputed per render from the universe's (id, name) pairs, never stored.
  const codes = codesForPubs(universe.map((id) => ({ id, name: resolveStop(state, id).name })));
  // v0.10.4 item 2: AUTO-FILL — pre-load the engine's suggested pair (the SAME
  // nextPair call/inputs the matrix's dashed outline marks, current-stop context
  // included) whenever A/B is empty or stale (a pub no longer in the universe).
  // The user's workflow: answer a run of comparisons by pressing the answer
  // buttons alone. A valid manual pick (both sides set, both still rankable) is
  // kept; when the engine has nothing left to suggest, A/B stays empty and
  // rankPanelHtml shows the "✓ order confirmed" state.
  const cur = state.checkIn && state.checkIn.id;
  const curId = universe.includes(cur) ? cur : universe[0];
  const fill = autoFillPair(universe, state.comparisons, curId, rankA, rankB, rankSkipped);
  if (fill) { rankA = fill.a; rankB = fill.b; }
  // v0.10.4: a HALF-set pair (one side tapped, nothing left to suggest) is not
  // answerable — drop it so the panel shows the clean empty state, never a
  // confirmed message over a dangling pick. A valid manual pair is kept (fill
  // is null but both sides are set, so neither branch fires).
  else if (!rankA || !rankB) { rankA = null; rankB = null; }
  $('#rank-ab').innerHTML = rankPanelHtml(universe);
  $('#rank-matrix').innerHTML = rankMatrixHtml(universe, codes);
  $('#rank-list').innerHTML = rankListHtml(universe);
  // -- the hint --
  const nComps = (state.comparisons || []).length;
  const aName = rankA ? resolveStop(state, rankA).name : null;
  const bName = rankB ? resolveStop(state, rankB).name : null;
  if (aName && bName) {
    hint.textContent = `Comparing ${aName} vs ${bName} — who did you prefer?`;
  } else if (universe.length < 2) {
    // v0.10.4 item 2: only one pub so far — the A/B area carries the same hint.
    hint.textContent = `${nComps} comparison${nComps === 1 ? '' : 's'} · `
      + 'check in at a couple of pubs to start ranking.';
  } else {
    // v0.10.4 item 2: the suggested run is done — manual comparison stays allowed.
    hint.textContent = `${nComps} comparison${nComps === 1 ? '' : 's'} · `
      + '✓ order confirmed — tap a matrix cell to compare any pair manually.';
  }
  drawRankChart(bs, universe, codes);
}

// v0.10.0 item 2: the ranking GRAPH — d3 (user-authorised 2026-12-24; the ONE
// dependency exception — pinned CDN script in index.html, Leaflet-style, no
// bundler). A rebuild of the v0.7.0 hand-rolled SVG: same semantics, bigger
// canvas, zoomable, elastic physics.
//
// TOPOLOGY stays CONFIRMED (2026-12-22): bands are columns, best left
// (js/rankinggraph.js bands()); every node has a deterministic fan slot in its
// band column (bandSlots — pure, tested). A d3-force simulation settles the
// nodes elastically around those slots: forceX/forceY hold the banding
// (topological honesty — nodes never leave their column), forceLink tugs the
// win arrows weakly, forceCollide + forceManyBody keep it airy (v0.10.4:
// stronger repulsion — see the force block). EVERY
// win is an arrow between ANY two bands (winArrows); a contradiction is dashed;
// a tie draws nothing. Unranked pubs wait muted in the trailing band (they
// DRIFT into a ranked band on the reheat when compared). The current stop wears
// a green ring. Tap a node → load into A/B (delegation below); hover → the
// #rank-tip record.
//
// ZOOM/PAN: d3-zoom on the svg (wheel + pinch + drag), 0.5–8×, reset control
// top-right. The svg element PERSISTS across redraws so the zoom transform
// survives; its contents are rebuilt. NODE DRAG: d3-drag (fx/fy pin + reheat,
// elastic snap-back on release); d3-drag's consumed events stop propagation so
// a node drag never pans the zoom, and d3 suppresses the click that follows a
// mouse drag (rankLastDragEnd guards the touch click-emulation case).
//
// LIFECYCLE: ONE simulation at a time — every redraw stops the previous (no
// leaked timers). It REHEATS (alpha 0.6) only when the structure changes (a new
// answer — the confirmed "re-layout per answer"); an A/B toggle or a check-in
// ring move leaves it DORMANT (no pointless wobble). Alpha decay stops it when
// settled. The pixels live here; bands/winArrows/bandSlots are unit-tested.
const RANK_NODE_R = 9;

function drawRankChart(bs, universe, codes) {
  const card = $('#rank-chart-card');
  const wrap = $('#rank-chart-wrap');
  const tip = $('#rank-tip');
  tip.hidden = true; // a redraw invalidates any open tooltip
  const ranked = bs.some((b) => !b.unranked);
  card.hidden = !ranked;
  const host = $('#rank-chart-svg');
  if (!ranked) {
    if (rankChart && rankChart.sim) rankChart.sim.stop(); // no orphan timer
    rankChart = null;
    host.innerHTML = '';
    return;
  }
  // Theme colours from the CSS tokens — one source of truth, no duplicates.
  const css = getComputedStyle(document.documentElement);
  const col = (name, fb) => (css.getPropertyValue(name) || '').trim() || fb;
  const C_BLUE = col('--blue', '#4f9ddc');
  const C_MUTED = col('--muted', '#9a9ab0');
  const C_GREEN = col('--green', '#58c98a');
  const C_CARD = col('--card', '#232338');

  // -- canvas: the card's full width, the wrap's generous height (CSS
  // min-height). PIXEL-sized (no viewBox) — d3-zoom's pointer maths is exact
  // only at 1:1; a window resize redraws (debounced, listener below).
  const W = Math.max(280, host.clientWidth || 640);
  const H = Math.max(320, wrap.clientHeight || 480);

  const arrows = winArrows(state.comparisons, universe);
  // The structural fingerprint: bands + arrows. Changed → reheat; same →
  // dormant (an A/B toggle must not wobble the graph).
  const sig = JSON.stringify({
    b: bs.map((x) => x.pubs),
    a: arrows.map((x) => [x.a, x.b, x.winner, x.dashed ? 1 : 0]),
  });
  const prev = rankChart;
  if (prev && prev.sim) prev.sim.stop(); // ONE simulation at a time — no leak

  // -- nodes: the PURE slot targets, seeded from the previous positions
  // (elastic continuity — a redraw never re-scatters); a brand-new pub gets a
  // small jitter so collide can settle it in.
  const { nodes: slots, bandX } = bandSlots(bs, W, H);
  const stopNum = new Map(universe.map((id, i) => [id, i + 1]));
  const cur = state.checkIn && state.checkIn.id;
  const nodes = slots.map((s) => {
    const old = prev && prev.posById.get(s.id);
    const st = pubStats(state.comparisons, s.id);
    return {
      id: s.id, band: s.band, unranked: s.unranked,
      targetX: s.x, targetY: s.y,
      x: old ? old.x : s.x + (Math.random() - 0.5) * 16,
      y: old ? old.y : s.y + (Math.random() - 0.5) * 16,
      name: resolveStop(state, s.id).name,
      code: codes.get(s.id) || '',
      num: stopNum.get(s.id) || '',
      w: st.w, l: st.l, t: st.t,
    };
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  // -- links: every win record, winner → loser (forceLink resolves the ids).
  const links = [];
  for (const ar of arrows) {
    const target = ar.winner === ar.a ? ar.b : ar.a;
    if (nodeById.has(ar.winner) && nodeById.has(target)) {
      links.push({ source: ar.winner, target, dashed: ar.dashed });
    }
  }

  // -- SVG: the element persists (the zoom transform lives ON it and survives
  // a redraw); everything inside is rebuilt.
  let svg = host.querySelector('svg');
  if (!svg) {
    host.innerHTML = '';
    svg = d3.create('svg')
      .attr('role', 'img')
      .attr('aria-label', 'Ranking graph — pubs by band, every win an arrow')
      .node();
    host.appendChild(svg);
  }
  const sel = d3.select(svg).attr('width', W).attr('height', H);
  sel.selectAll('*').remove();
  const defs = sel.append('defs');
  for (const [id, fill] of [['ar-s', C_GREEN], ['ar-d', C_MUTED]]) {
    defs.append('marker')
      .attr('id', id).attr('viewBox', '0 0 10 10')
      .attr('refX', 10).attr('refY', 5)
      .attr('markerWidth', 4).attr('markerHeight', 4)
      .attr('orient', 'auto')
      .append('path').attr('d', 'M0,0 L10,5 L0,10 z').attr('fill', fill);
  }
  const layer = sel.append('g'); // the zoom/pan layer — everything rides it

  // Band labels along the bottom (inside the layer — they pan/zoom with it).
  layer.append('g').selectAll('text').data(bs).join('text')
    .attr('x', (d, i) => bandX[i].toFixed(1))
    .attr('y', H - 14)
    .attr('text-anchor', 'middle')
    .attr('font-size', 11)
    .attr('fill', C_MUTED)
    .text((d, i) => (d.unranked ? 'not ranked' : `Band ${i + 1}`));

  const linkSel = layer.append('g').selectAll('line').data(links).join('line')
    .attr('stroke', (d) => (d.dashed ? C_MUTED : C_GREEN))
    .attr('stroke-width', 1.6)
    .attr('stroke-dasharray', (d) => (d.dashed ? '5 4' : null))
    .attr('marker-end', (d) => (d.dashed ? 'url(#ar-d)' : 'url(#ar-s)'));

  // Nodes on top. Tap → load (the wrap delegation reads data-id); hover → the
  // tooltip (data-name/num/w/l/t ride along — the delegation is UNCHANGED).
  // v0.9.0: the derived code wears as the label beside the circle; the full
  // name + stop number stay in the tooltip. v0.10.0: the current stop's green
  // ring (the spec's keep-list).
  const nodeSel = layer.append('g').selectAll('circle').data(nodes).join('circle')
    .attr('r', RANK_NODE_R)
    .attr('fill', (d) => (d.unranked ? C_MUTED : C_BLUE))
    .attr('stroke', (d) => (d.id === cur ? C_GREEN : C_CARD))
    .attr('stroke-width', (d) => (d.id === cur ? 2.5 : 2))
    .attr('data-id', (d) => d.id)
    .attr('data-name', (d) => d.name)
    .attr('data-num', (d) => d.num)
    .attr('data-w', (d) => d.w)
    .attr('data-l', (d) => d.l)
    .attr('data-t', (d) => d.t);

  const codeSel = layer.append('g').selectAll('text').data(nodes).join('text')
    .attr('font-size', 10)
    .attr('fill', C_MUTED)
    .attr('aria-hidden', 'true')
    .attr('pointer-events', 'none')
    .text((d) => d.code);

  // Trim a link to the node rims so the arrowhead sits on the loser's edge
  // (the v0.7.0 rule, now recomputed per tick — the nodes move).
  function linkEnds(d) {
    const dx = d.target.x - d.source.x;
    const dy = d.target.y - d.source.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    return [
      d.source.x + ux * RANK_NODE_R, d.source.y + uy * RANK_NODE_R,
      d.target.x - ux * RANK_NODE_R, d.target.y - uy * RANK_NODE_R,
    ];
  }
  function ticked() {
    for (const el of linkSel.nodes()) {
      const [x1, y1, x2, y2] = linkEnds(el.__data__);
      el.setAttribute('x1', x1.toFixed(1));
      el.setAttribute('y1', y1.toFixed(1));
      el.setAttribute('x2', x2.toFixed(1));
      el.setAttribute('y2', y2.toFixed(1));
    }
    nodeSel.attr('cx', (d) => d.x.toFixed(1)).attr('cy', (d) => d.y.toFixed(1));
    codeSel.attr('x', (d) => (d.x + RANK_NODE_R + 3).toFixed(1)).attr('y', (d) => (d.y + 3.5).toFixed(1));
  }

  // -- the elastic simulation: the band columns (forceX) + the fan slots
  // (forceY) hold the CONFIRMED banding; the weak link tug, the collide and
  // the charge are the physics. v0.10.4 item 3: MORE SPREAD — the charge is
  // stronger (−90, still bounded at 240px so nothing is flung across the
  // canvas) and the collide is a HARD minimum spacing (radius R+10 = 19, so
  // 38px centre-to-centre, strength 1 — no more soft overlaps). The pins stay
  // the dominant position-holding force (a node 40px off-target feels ~17×
  // more pin than charge), so banding and the top-to-bottom fan order hold;
  // they are raised a touch (0.12→0.16, 0.1→0.13) to keep columns crisp
  // against the stronger repulsion. Reheat on a structural change (a new
  // answer re-layouts — confirmed); dormant when nothing changed. Alpha decay
  // stops it when settled; a node drag reheats it (below).
  const sim = d3.forceSimulation(nodes)
    .force('x', d3.forceX((d) => d.targetX).strength(0.16))
    .force('y', d3.forceY((d) => d.targetY).strength(0.13))
    .force('link', d3.forceLink(links).id((d) => d.id).strength(0.04).distance(70))
    .force('collide', d3.forceCollide(RANK_NODE_R + 10).strength(1))
    .force('charge', d3.forceManyBody().strength(-90).distanceMax(240))
    .velocityDecay(0.42)
    .alpha(prev && prev.sig === sig ? 0 : 0.6)
    .on('tick', ticked);
  ticked(); // place everything now — a dormant sim never ticks

  // Node drag: pin under the pointer (fx/fy), reheat so the neighbours make
  // way, release on end — the elastic snap-back. d3-drag stops propagation of
  // its consumed events (a node drag never pans the zoom) and suppresses the
  // click that follows a MOUSE drag; rankLastDragEnd covers touch.
  nodeSel.call(d3.drag()
    .on('start', (event, d) => {
      if (!event.active) sim.alphaTarget(0.3).restart();
      d.fx = d.x; d.fy = d.y;
    })
    .on('drag', (event, d) => {
      d.fx = event.x; d.fy = event.y;
    })
    .on('end', (event, d) => {
      rankLastDragEnd = Date.now(); // the tap-to-load guard (see above)
      if (!event.active) sim.alphaTarget(0);
      d.fx = null; d.fy = null;
    }));

  // -- zoom/pan: wheel + pinch + drag on the svg, 0.5–8×. The transform is
  // stored ON the svg element by d3 — it survives a redraw; re-call zoom each
  // time (same namespaced listeners — they REPLACE, never stack) and carry
  // the current transform onto the fresh layer.
  const zoom = d3.zoom()
    .scaleExtent([0.5, 8])
    .on('zoom', (event) => layer.attr('transform', event.transform));
  sel.call(zoom);
  sel.on('dblclick.zoom', null); // a double-tap on a node is two loads, not a zoom
  layer.attr('transform', d3.zoomTransform(svg));

  rankChart = { sim, sig, svgSel: sel, zoom, posById: new Map(nodes.map((n) => [n.id, n])) };
}

// v0.7.0: the graph's interaction — SVG nodes are real elements, so tap/hover
// work through event delegation on the wrap (which survives each redraw). Tap a
// node → load it into A/B; hover → the #rank-tip record. The Visited-only toggle
// is a 'change' event, delegated on the rank view (the toggle is stable).
{
  const wrap = $('#rank-chart-wrap');
  const tip = $('#rank-tip');
  const showTip = (c) => {
    const w = Number(c.dataset.w) || 0;
    const l = Number(c.dataset.l) || 0;
    const t = Number(c.dataset.t) || 0;
    const rec = w + l + t === 0
      ? 'not compared yet'
      : `${w}W · ${l}L${t ? ` · ${t}T` : ''}`;
    // v0.9.0 item 1: the tooltip carries the stop number next to the name.
    const stop = c.dataset.num ? ` · stop ${esc(c.dataset.num)}` : '';
    tip.innerHTML = `<strong>${esc(c.dataset.name)}</strong>${stop} · ${rec}`;
    tip.hidden = false;
    // Position over the node, in wrap-local pixels; flip below near the top.
    const wr = wrap.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    const cx = cr.left + cr.width / 2 - wr.left;
    const cy = cr.top - wr.top;
    const below = cy < 42;
    tip.classList.toggle('below', below);
    tip.style.left = Math.min(Math.max(cx, 56), wr.width - 56) + 'px';
    tip.style.top = (below ? cy + cr.height + 6 : cy - 6) + 'px';
  };
  wrap.addEventListener('mouseover', (e) => {
    const c = e.target.closest && e.target.closest('circle[data-id]');
    if (c) showTip(c);
  });
  wrap.addEventListener('mouseout', (e) => {
    if (e.target.closest && e.target.closest('circle[data-id]')) tip.hidden = true;
  });
  wrap.addEventListener('click', (e) => {
    if (Date.now() - rankLastDragEnd < 400) return; // a drag's trailing tap, not a load
    const c = e.target.closest && e.target.closest('circle[data-id]');
    if (c) rankToggleLoad(c.dataset.id);
  });
  // v0.10.0 item 2: reset zoom — the transform lives on the svg element and
  // survives redraws. INSTANT (no tween): a redraw mid-tween would keep
  // dispatching into a detached layer and freeze the visible zoom.
  $('#rank-zoom-reset').addEventListener('click', () => {
    if (!rankChart) return;
    rankChart.svgSel.call(rankChart.zoom.transform, d3.zoomIdentity);
  });
  $('#rank-view').addEventListener('change', (e) => {
    const t = e.target;
    // v0.10.4 item 1: the A/B selects are gone (pair loading is tap-to-load) —
    // only the Visited-only toggle remains here.
    if (t.id === 'rank-visited-only') { state.rankVisitedOnly = t.checked; save(); render(); }
  });
}

// v0.4.15 item 2: the crawl-complete STATS screen — shown ONLY in the
// terminal 'done' phase, computed from the ACTUAL journey log (js/journey.js:
// the closed stays' times + the derived travel legs), never from the planned
// dwells. Distances are straight-line between the stops' coords (the walked
// path is not tracked — no GPS), prefixed "~" when a leg's coords are gone.
function renderDoneStats(vm) {
  const card = $('#done-card');
  const exportRow = $('#done-export');
  if (state.crawlPhase !== 'done') { card.hidden = true; exportRow.hidden = true; return; }
  const stops = journeyLog(state);
  const stats = stops.length ? crawlStats(stops) : null;
  if (!stats) { card.hidden = true; exportRow.hidden = true; return; }
  card.hidden = false;
  exportRow.hidden = false; // v0.4.15 item 6: the journey exports live with the stats
  const u = state.units;
  const dist = `${stats.legsMissing ? '~' : ''}${formatDistance(stats.distKm, u)}`;
  const legTxt = (l) => l
    ? `${formatTime(l.min)}${l.km != null ? ` · ${formatDistance(l.km, u)}` : ''}`
      + ` <span class="hint">${esc(l.fromName)} → ${esc(l.toName)}</span>`
    : '—';
  const row = (k, v) => `<div class="stat-row"><span class="stat-k">${k}</span><span class="stat-v">${v}</span></div>`;
  $('#done-stats').innerHTML = [
    row('Pubs visited', `${stats.pubsVisited}${vm.totalCount ? ` of ${vm.totalCount} planned` : ''}`),
    row('Total crawl time', formatTime(stats.totalMs / 60000)),
    row('Time travelling', formatTime(stats.travelMs / 60000)),
    row('Distance covered', `${dist} <span class="hint">straight-line between stops</span>`),
    row('Mean time in a pub', formatTime(stats.stayMeanMs / 60000)),
    row('Longest in a pub', `${formatTime(stats.stayMax.durMin)} — ${esc(stats.stayMax.name)}`),
    row('Shortest in a pub', `${formatTime(stats.stayMin.durMin)} — ${esc(stats.stayMin.name)}`),
    row('Longest stretch between pubs', legTxt(stats.longestLeg)),
    row('Shortest stretch between pubs', legTxt(stats.shortestLeg)),
  ].join('');
  // v0.6 item 3: the night's RANKING (best first) — same derivation as the
  // live view and the JSON export. Hidden when nothing was compared (the
  // order would just restate the visit log above).
  const rankEl = $('#done-ranking');
  if (rankEl) {
    const comps = state.comparisons || [];
    rankEl.hidden = comps.length === 0;
    rankEl.innerHTML = comps.length
      ? `<div class="sub-title">🍻 Night's order</div>`
        + `<ol class="rank-order">${rankedStops(state).map((s) => `<li>${esc(s.name)}</li>`).join('')}</ol>`
        + `<div class="hint">best first — from ${comps.length} comparison${comps.length === 1 ? '' : 's'}</div>`
      : '';
  }
}

// ---- helpers -------------------------------------------------------------

function formatRadius(m) {
  if (state.units === 'mi') return formatDistance(m / 1000, 'mi');
  return m >= 1000 ? `${(m / 1000).toFixed(m % 1000 ? 1 : 0)} km` : `${m} m`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function flashHint(msg) {
  const el = $('#flash');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ---- file downloads (v0.4.15 items 6-7) ------------------------------------

// Vanilla download: Blob + object URL + a synthetic <a download> click. The
// URL is revoked on the next tick-ish (1 s) so the click has landed first.
function downloadTextFile(filename, mime, text) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function journeyFilename(ext) {
  return `tspiy-journey-${new Date().toISOString().slice(0, 10)}.${ext}`;
}