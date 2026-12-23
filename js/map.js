// map.js — Leaflet wiring: tiles, area drawing, POI markers, route line,
// selection. v0.4.11: the position layer is GONE (GPS removed) — the
// selection ring keeps the positionPane (it still needs to sit above markers).

import { haversine } from './geo.js';

const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTR =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

let map = null;
const layers = {};
let handlers = {};

// v0.4.13: the default view is Lincolnshire (was London). Nothing persists a
// map view — this is where a fresh session opens, and where Clear all returns.
const DEFAULT_VIEW = { lat: 52.8235, lng: 0.8878, zoom: 11 };

export function initMap(el, h) {
  handlers = h;
  map = L.map(el).setView([DEFAULT_VIEW.lat, DEFAULT_VIEW.lng], DEFAULT_VIEW.zoom);
  L.tileLayer(TILE_URL, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(map);
  // The selection ring lives in its own pane above every marker (markerPane is 600).
  map.createPane('positionPane');
  map.getPane('positionPane').style.zIndex = 650;
  layers.draft = L.layerGroup().addTo(map);
  layers.area = L.layerGroup().addTo(map);
  layers.pois = L.layerGroup().addTo(map);
  layers.route = L.layerGroup().addTo(map);
  // v0.4.16: the travelled-edge darkening rides BETWEEN the yellow tour and
  // the green active leg — created after layers.route, before layers.travel
  // (same-pane draw order follows the per-render add order: route → travelled
  // → travel, see app.js's render pass).
  layers.travelled = L.layerGroup().addTo(map);
  // v0.4.15 item 5: the active-leg highlight lives ABOVE the route line —
  // created after layers.route so its path draws over the yellow tour.
  layers.travel = L.layerGroup().addTo(map);
  layers.special = L.layerGroup().addTo(map);
  layers.selection = L.layerGroup().addTo(map);
  map.on('click', (e) => {
    if (handlers.onMapClick) handlers.onMapClick(e.latlng);
  });
  // Flex containers can settle after Leaflet measures; nudge it once.
  setTimeout(() => map.invalidateSize(), 0);
  return map;
}

// ---- area drawing -------------------------------------------------------

let draft = null; // {mode:'polygon'|'circle', points:[{lat,lng}], center, radius}

export function setDraft(d) {
  draft = d;
  renderDraft();
}

export function clearDraft() {
  draft = null;
  renderDraft();
}

// Draggable handle marker. onDrag(ll) runs live during the drag (update the
// shape here); onEnd(ll) fires on release (commit). DOM clicks are stopped so
// tapping a handle never counts as a map click.
function makeHandle(latlng, cls, group, onDrag, onEnd) {
  const m = L.marker(latlng, {
    icon: L.divIcon({
      className: '',
      html: `<div class="map-handle ${cls}"></div>`,
      iconSize: [22, 22],
      iconAnchor: [11, 11],
    }),
    draggable: true,
    zIndexOffset: 1200,
  });
  m.on('drag', (e) => onDrag(e.target.getLatLng()));
  m.on('dragend', (e) => onEnd(e.target.getLatLng()));
  m.on('add', () => {
    const el = m.getElement();
    if (el) L.DomEvent.on(el, 'click', L.DomEvent.stopPropagation);
  });
  m.addTo(group);
  return m;
}

// Point `radiusM` metres due east of `center` — where the radius handle sits.
function eastPoint(center, radiusM) {
  const mPerDegLng = 111320 * Math.cos((center.lat * Math.PI) / 180);
  return L.latLng(center.lat, center.lng + (mPerDegLng ? radiusM / mPerDegLng : 0));
}

// Search-radius cap: 25 km (v0.4 user request — was 5 km). The slider and the
// drag handle agree on this bound.
function clampRadius(metres) {
  return Math.min(25000, Math.max(100, Math.round(metres / 10) * 10));
}

function renderDraft() {
  layers.draft.clearLayers();
  if (!draft) return;
  if (draft.mode === 'polygon' && draft.points.length) {
    // Handles mutate draft.points in place — the array is shared with app.js.
    const toLatLngs = () => draft.points.map((p) => [p.lat, p.lng]);
    const poly = L.polyline(toLatLngs(), { color: '#e94f64', weight: 2, dashArray: '6 6' }).addTo(layers.draft);
    let closeSeg = null;
    if (draft.points.length >= 2) {
      const ll = toLatLngs();
      closeSeg = L.polyline([ll[ll.length - 1], ll[0]], { color: '#e94f64', weight: 2, dashArray: '6 6' }).addTo(layers.draft);
    }
    draft.points.forEach((p, i) => {
      makeHandle([p.lat, p.lng], '', layers.draft,
        (ll) => {
          draft.points[i].lat = ll.lat;
          draft.points[i].lng = ll.lng;
          poly.setLatLngs(toLatLngs());
          if (closeSeg && draft.points.length >= 2) {
            const cur = toLatLngs();
            closeSeg.setLatLngs([cur[cur.length - 1], cur[0]]);
          }
        },
        () => { if (handlers.onDraftChanged) handlers.onDraftChanged(); });
    });
  }
  if (draft.mode === 'circle' && draft.center) {
    const circle = L.circle([draft.center.lat, draft.center.lng], {
      radius: draft.radius, color: '#e94f64', weight: 2, dashArray: '6 6',
      fillColor: '#e94f64', fillOpacity: 0.08,
    }).addTo(layers.draft);
    const radiusHandle = makeHandle(eastPoint(draft.center, draft.radius), '', layers.draft,
      (ll) => circle.setRadius(clampRadius(haversine(draft.center, ll) * 1000)),
      (ll) => {
        if (handlers.onDraftRadiusEnd) {
          handlers.onDraftRadiusEnd(clampRadius(haversine(draft.center, ll) * 1000));
        }
      });
    makeHandle([draft.center.lat, draft.center.lng], '', layers.draft,
      (ll) => {
        draft.center.lat = ll.lat;
        draft.center.lng = ll.lng;
        circle.setLatLng(ll);
        radiusHandle.setLatLng(eastPoint(draft.center, draft.radius));
      },
      () => { if (handlers.onDraftChanged) handlers.onDraftChanged(); });
  }
}

// ---- confirmed area -----------------------------------------------------

/**
 * Render the confirmed area. opts.editable: show drag handles (vertices for a
 * polygon; centre + edge for a circle) that mutate `area` in place and fire
 * handlers.onAreaEdit() on release.
 */
export function showArea(area, opts = {}) {
  layers.area.clearLayers();
  if (!area) return;
  const editable = !!opts.editable;
  const endEdit = () => { if (handlers.onAreaEdit) handlers.onAreaEdit(); };
  if (area.type === 'polygon') {
    const poly = L.polygon(area.points.map((p) => [p[0], p[1]]), {
      color: '#4f9ddc', weight: 2, fillColor: '#4f9ddc', fillOpacity: 0.08,
    }).addTo(layers.area);
    if (editable) {
      // The ring is closed (first == last): one handle per unique vertex.
      for (let i = 0; i < area.points.length - 1; i++) {
        makeHandle([area.points[i][0], area.points[i][1]], 'area', layers.area,
          (ll) => {
            area.points[i] = [ll.lat, ll.lng];
            if (i === 0) area.points[area.points.length - 1] = [ll.lat, ll.lng];
            poly.setLatLngs(area.points.map((p) => [p[0], p[1]]));
          },
          endEdit);
      }
    }
  } else {
    const circle = L.circle([area.center.lat, area.center.lng], {
      radius: area.radius, color: '#4f9ddc', weight: 2,
      fillColor: '#4f9ddc', fillOpacity: 0.08,
    }).addTo(layers.area);
    if (editable) {
      const radiusHandle = makeHandle(eastPoint(area.center, area.radius), 'area', layers.area,
        (ll) => {
          area.radius = clampRadius(haversine(area.center, ll) * 1000);
          circle.setRadius(area.radius);
        },
        endEdit);
      makeHandle([area.center.lat, area.center.lng], 'area', layers.area,
        (ll) => {
          area.center.lat = ll.lat;
          area.center.lng = ll.lng;
          circle.setLatLng(ll);
          radiusHandle.setLatLng(eastPoint(area.center, area.radius));
        },
        endEdit);
    }
  }
}

// ---- POI markers --------------------------------------------------------

// v0.4.11 item 4: an amber dot carrying its ROUTE NUMBER when it is a route
// member (stop 1 shows 'S'); plain amber otherwise. `cls` adds the state
// classes: 'starred' (red) and 'visited' (the number stays, the dot DARKENS).
function pubIcon(cls, label) {
  return L.divIcon({
    className: 'pub-marker' + (cls ? ' ' + cls : ''),
    html: `<div class="pub-dot"></div>${label ? `<span class="pub-num">${escapeHtml(label)}</span>` : ''}`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

/**
 * Render pub markers.
 * opts: { starredIds:[], labels:Map<id,string>|null, visitedIds:[string]|null,
 *         dinnerId, startId, onClick(pub), onRoleAction(pub, role),
 *         popupExtras(pub)→{nameHtml,ratingsHtml}|null, onPopupOpen(pub, el),
 *         offRouteView:'show'|'dim'|'hide' }
 * v0.4.11 item 4 (supersedes v0.4.4's "no numbers" for route pubs): every pub
 * named by `labels` wears its number ('S' for stop 1, 2, 3, … for the rest);
 * visited pubs keep their number and DARKEN (`.visited`); non-route pubs stay
 * plain amber. The star stays red. The pub whose id matches `dinnerId` keeps
 * the distinctive "D" reservation marker (no candidacy toggle — the
 * reservation is managed from the dinner card).
 * v0.9.0 item 3: `offRouteView` governs the found pubs with NO stop identity
 * (no route number, no 'S' — the dinner reservation is exempt): 'show' (the
 * default) renders them as before, 'dim' fades them (`.dim`, still tappable),
 * 'hide' drops them from the map.
 * Every popup carries the v0.4.3 role buttons (▶️ start / 🍽️ dinner),
 * dispatched through onRoleAction — the same role-assignment path as the
 * list pickers.
 */
export function renderPois(pois, opts = {}) {
  layers.pois.clearLayers();
  const {
    starredIds = [], labels = null, visitedIds = null,
    dinnerId = null, startId = null, onClick, onRoleAction,
    popupExtras = null, onPopupOpen = null, // v0.8.0: Google ratings (caller-gated)
    offRouteView = 'show', // v0.9.0 item 3: 'show' | 'dim' | 'hide'
  } = opts;
  const labelOf = labels instanceof Map ? labels : new Map(labels || []);
  const visited = visitedIds instanceof Set ? visitedIds : new Set(visitedIds || []);
  const starred = new Set(starredIds);
  for (const pub of pois) {
    const isDinner = !!(dinnerId && pub.id === dinnerId);
    const isStart = !!(startId && pub.id === startId);
    // v0.9.0 item 3: a found pub with NO stop identity is OFF-ROUTE (the start
    // pub wears 'S', route pubs their number — both stay; the dinner
    // reservation keeps its D marker and is never touched).
    const offRoute = !isDinner && !labelOf.has(pub.id);
    if (offRoute && offRouteView === 'hide') continue;
    let marker;
    if (isDinner) {
      marker = L.marker([pub.lat, pub.lng], {
        icon: specialIcon('D', 'dinner'),
        zIndexOffset: 1100,
      });
      marker.bindTooltip('Dinner reservation');
    } else {
      // A numbered (route) marker sits above the plain dots; the number also
      // carries the z-order the old routeIndex drove (v0.4.4).
      const label = labelOf.get(pub.id) || null;
      const cls = [starred.has(pub.id) ? 'starred' : '', visited.has(pub.id) ? 'visited' : '',
        offRoute && offRouteView === 'dim' ? 'dim' : ''].filter(Boolean).join(' ');
      marker = L.marker([pub.lat, pub.lng], {
        icon: pubIcon(cls, label),
        zIndexOffset: label ? 1000 : 0,
      });
    }
    // v0.8.0: popupExtras(pub) returns {nameHtml, ratingsHtml} when the Google
    // ratings feature is on (null/undefined → the plain v0.4.x popup, zero
    // change). onPopupOpen(pub, el) lets the caller lazily fetch + fill an
    // open popup in place when its rating lands after the bind.
    const extra = popupExtras ? (popupExtras(pub) || {}) : {};
    marker.bindPopup(pubPopupHtml(pub, { isStart, isDinner, isStarred: starred.has(pub.id), ...extra }));
    bindRoleButtons(marker, pub, onRoleAction);
    if (onPopupOpen) marker.on('popupopen', () => onPopupOpen(pub, marker.getPopup().getElement()));
    if (onClick) marker.on('click', () => onClick(pub));
    marker.addTo(layers.pois);
  }
}

/**
 * Pub popup HTML: name, amenity badge, opening hours — plus the v0.4.3 role
 * buttons: ▶️ set/clear as start, 🍽️ set/clear as dinner, and the v0.4.5
 * ☆/★ must-visit star toggle. A pure string builder so tests can assert the
 * markup without Leaflet. A role the pub already holds shows active
 * (aria-pressed); tapping it clears the role (the star un-stars).
 *
 * v0.8.0 (Google ratings, caller-gated): `nameHtml` replaces the plain name
 * with ready markup (a Google Maps link once a match lands; data-pubname lets
 * an open popup refresh it in place). `ratingsHtml` (a string) adds the badge
 * slot — empty until the fetch settles, filled in place on popupopen. Both
 * absent (feature off) → the popup is byte-identical to before.
 */
export function pubPopupHtml(pub, { isStart = false, isDinner = false, isStarred = false, nameHtml = null, ratingsHtml = null } = {}) {
  const label = pub.name || 'Unnamed ' + (pub.amenity || 'pub');
  let html = `<strong${nameHtml ? ' data-pubname' : ''}>${nameHtml || escapeHtml(label)}</strong>`;
  if (pub.amenity) html += `<br><span class="popup-badge">${escapeHtml(pub.amenity)}</span>`;
  if (pub.openingHours) html += `<br><span class="popup-hours">${escapeHtml(pub.openingHours)}</span>`;
  if (typeof ratingsHtml === 'string') {
    html += `<br><span class="popup-ratings" data-gratings>${ratingsHtml}</span>`;
  }
  const btn = (role, emoji, held, title) =>
    `<button type="button" class="popup-role-btn${held ? ' is-active' : ''}" data-role="${role}"` +
    ` title="${title}" aria-label="${title}" aria-pressed="${held}">${emoji}</button>`;
  return html + '<div class="popup-roles">'
    + btn('start', '▶️', isStart, isStart ? 'Clear start point' : 'Set as start point')
    + btn('dinner', '🍽️', isDinner, isDinner ? 'Clear dinner reservation' : 'Set as dinner reservation')
    + btn('star', isStarred ? '★' : '☆', isStarred, isStarred ? 'Unstar' : 'Star as must-visit')
    + '</div>';
}

// Wire the popup's role buttons (v0.4.3). The popup DOM only exists after the
// first open, so bind on popupopen; the flag keeps re-opens from stacking
// duplicate listeners on the same element. stopPropagation keeps the tap off
// the map beneath (map clicks drive place-mode / draft drawing).
function bindRoleButtons(marker, pub, onRoleAction) {
  marker.on('popupopen', () => {
    const el = marker.getPopup().getElement();
    if (!el || el.dataset.rolesBound) return;
    el.dataset.rolesBound = '1';
    el.querySelectorAll('[data-role]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (onRoleAction) onRoleAction(pub, btn.dataset.role);
      });
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---- route polyline -----------------------------------------------------

/**
 * Draw the crawl route. `pubs`: [{lat,lng},...].
 * opts.start: the depot {lat,lng} — when given, the line is a CLOSED CIRCUIT:
 * start → pubs → … → back to start (v0.4). Without a start it stays an open
 * path. (v0.4.11: the dashed position→first-stop leg is gone with GPS.)
 * opts.legs (v0.5 item a): the ROAD paths — one [[lat,lng],...] array per
 * consecutive pair of the drawn sequence (pubs.length+1 with a start,
 * pubs.length−1 without). When given with the right count, the line is drawn
 * leg-by-leg along real roads; otherwise it stays the straight crow line (the
 * fallback). Either way the visit-invariant yellow tour (v0.4.12) is untouched.
 */
export function renderRoute(pubs, opts = {}) {
  layers.route.clearLayers();
  if (!pubs || pubs.length === 0) return;
  const { start = null, legs = null } = opts;
  const style = { color: '#f2a33c', weight: 4, opacity: 0.9 };
  const want = start && pubs.length >= 1 ? pubs.length + 1 : Math.max(0, pubs.length - 1);
  const road = Array.isArray(legs) && legs.length === want
    && legs.every((l) => Array.isArray(l) && l.length >= 2);
  if (road) {
    // v0.5 item a: road-accurate — one polyline per leg, same yellow style.
    for (const leg of legs) L.polyline(leg, style).addTo(layers.route);
    return;
  }
  if (start && pubs.length >= 1) {
    // Circuit: depot → stops → back to the depot.
    const pts = [[start.lat, start.lng], ...pubs.map((p) => [p.lat, p.lng]), [start.lat, start.lng]];
    L.polyline(pts, style).addTo(layers.route);
  } else if (pubs.length >= 2) {
    L.polyline(pubs.map((p) => [p.lat, p.lng]), style).addTo(layers.route);
  }
}

// ---- depot ("S") + hand-picked dinner ("D") markers (v0.4) ------------------

function specialIcon(letter, cls) {
  return L.divIcon({
    className: 'special-marker',
    html: `<div class="special-dot ${cls}">${letter}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

/**
 * Draw the start ("S") marker and, when the dinner is a hand-picked map point
 * (not a POI), its "D" marker. A POI dinner is drawn by renderPois via
 * opts.dinnerId instead. Labels only — the points are managed from the plan
 * cards, and taps fall through to the map (no popups on these markers).
 */
export function renderSpecial(start, dinnerPoint) {
  layers.special.clearLayers();
  if (start) {
    L.marker([start.lat, start.lng], {
      icon: specialIcon('S', 'depot'),
      zIndexOffset: 1100,
      interactive: false,
    }).addTo(layers.special);
  }
  if (dinnerPoint) {
    L.marker([dinnerPoint.lat, dinnerPoint.lng], {
      icon: specialIcon('D', 'dinner'),
      zIndexOffset: 1100,
      interactive: false,
    }).addTo(layers.special);
  }
}

// ---- selection visuals (on-crawl) ----------------------------------------

// Selection-line labels appear once the map is zoomed in at least this far
// (folded v0.4 item: readable "when I zoom in up close to the POI"; hidden
// below to avoid clutter at overview zoom).
const SEL_LABEL_MIN_ZOOM = 15;
const SEL_PRIMARY = '#4f9ddc'; // official next-stop line — the vivid blue
const SEL_ALT = '#2c5c8f';     // alternative lines — a duller shade
const RING_CURRENT = '#58c98a'; // v0.4.15 item 4: the CURRENT-stop ring — the
                                // app's green (var(--green), the location box's
                                // current colour); the browsed point keeps blue.

let selState = null; // last {sel, lines, here} — kept so zoomend can re-render labels

/**
 * Blue selection: a ring around the selected pub (on the positionPane, above
 * the marker) plus one line per target.
 * `lines`: [{lat,lng, primary, label}] — primary = the official next stop
 * (bright, heavier); the rest are alternatives (duller). A line's `label`
 * (destination name + travel stats) is drawn at the line's midpoint in the
 * line's colour, but only at zoom >= SEL_LABEL_MIN_ZOOM.
 * `sel` null clears everything (deselect / mode switch). Everything is
 * non-interactive: taps must fall through to the pub markers underneath.
 * v0.4.15 item 4: `here` — the CURRENT tour stop — gets a GREEN ring of the
 * same size (green = current, blue = selected, the app's standing colour
 * convention). The rings coexist with the numbered markers and the visited
 * darkening: they are separate circleMarkers on the positionPane, not marker
 * styles, so nothing about v0.4.11's numbering changes.
 */
export function renderSelection(sel, lines = [], here = null) {
  selState = sel || here ? { sel, lines, here } : null;
  if (map && !map.__selZoomBound) {
    map.__selZoomBound = true;
    map.on('zoomend', () => { if (selState) drawSelection(); });
  }
  drawSelection();
}

function drawSelection() {
  layers.selection.clearLayers();
  if (!selState) return;
  const { sel, lines, here } = selState;
  const showLabels = map.getZoom() >= SEL_LABEL_MIN_ZOOM;
  if (sel) {
    for (const t of lines) {
      const color = t.primary ? SEL_PRIMARY : SEL_ALT;
      L.polyline([[sel.lat, sel.lng], [t.lat, t.lng]], {
        color,
        weight: t.primary ? 3 : 2,
        opacity: t.primary ? 0.95 : 0.65,
        interactive: false,
      }).addTo(layers.selection);
      if (showLabels && t.label) {
        L.marker([(sel.lat + t.lat) / 2, (sel.lng + t.lng) / 2], {
          icon: L.divIcon({
            className: 'sel-label',
            html: `<span style="color:${color}">${escapeHtml(t.label)}</span>`,
            iconSize: [0, 0],
            iconAnchor: [0, 0],
          }),
          interactive: false,
          zIndexOffset: 1200,
        }).addTo(layers.selection);
      }
    }
  }
  // v0.4.15 item 4: GREEN ring — the current tour stop (rides that stop's
  // marker while the crawl is active; null when no tour position resolves).
  if (here && Number.isFinite(here.lat) && Number.isFinite(here.lng)) {
    L.circleMarker([here.lat, here.lng], {
      pane: 'positionPane',
      radius: 18, color: RING_CURRENT, weight: 3, fill: false,
      interactive: false,
    }).addTo(layers.selection);
  }
  if (sel) {
    L.circleMarker([sel.lat, sel.lng], {
      pane: 'positionPane',
      radius: 18, color: SEL_PRIMARY, weight: 3, fill: false,
      interactive: false,
    }).addTo(layers.selection);
  }
}

// ---- travelled-edge darkening (v0.4.16) -------------------------------------

// The visited-marker dark yellow — the SAME value as css's
// `.pub-marker.visited .pub-dot { background: #4a2d0a; }` (v0.4.11): a
// travelled edge matches the darkened markers it connects. Not a new shade.
// v0.4.17: darkened from #8a5c1e — the old value read too subtle against the
// bright yellow route on a phone screen (user request).
const TRAVELLED_COLOR = '#4a2d0a';

/**
 * The DARK travelled legs: each travelled leg (consecutive stop pairs —
 * js/journey.js travelledLegs; the OPEN stay counts, so a leg darkens on
 * ARRIVAL) renders in the visited dark yellow ON
 * TOP of the yellow tour, UNDER the green active leg. An OVERLAY, never a
 * replacement — the v0.4.12 visit-invariant yellow line stays drawn
 * underneath (renderRoute is untouched). `legs`: [{from:{lat,lng},
 * to:{lat,lng}, path?}, ...]; empty/null clears (planner, End crawl, Clear
 * all). v0.5 item a: `path` — the leg's ROAD geometry ([[lat,lng],...],
 * js/geometry.js matchRoadLeg) — when present the dark overlay rides the
 * SAME road path as the yellow line above it (no misalignment); null keeps
 * the straight from→to line (fallback / unmatched leg).
 * The done phase keeps its overlay — the completed progress shows under the
 * stats/confetti until the crawl is ended or cleared — and from v0.4.18 it
 * INCLUDES the walk-home leg (last stop → depot): Finish! darkens the
 * circuit's final segment too. Weight matches the
 * yellow base (4) so a darkened leg covers its edge exactly; opacity 1 so the
 * yellow beneath does not tint through.
 */
export function renderTravelledLegs(legs) {
  layers.travelled.clearLayers();
  if (!legs || !legs.length) return;
  for (const leg of legs) {
    const { from, to, path = null } = leg;
    if (!from || !to) continue;
    if (!Number.isFinite(from.lat) || !Number.isFinite(from.lng)
      || !Number.isFinite(to.lat) || !Number.isFinite(to.lng)) continue;
    // v0.5 item a: ride the leg's ROAD path when one matches, else the
    // straight from→to line (fallback / unmatched leg).
    const pts = Array.isArray(path) && path.length >= 2
      ? path
      : [[from.lat, from.lng], [to.lat, to.lng]];
    L.polyline(pts, {
      color: TRAVELLED_COLOR, weight: 4, opacity: 1,
      interactive: false,
    }).addTo(layers.travelled);
  }
}

// ---- active travel leg (v0.4.15 item 5) ------------------------------------

/**
 * The GREEN active leg: while the crawl phase is TRAVEL, the edge being
 * travelled (the stop left → the stop arrived at) renders green ON TOP of the
 * yellow route line. An OVERLAY, never a replacement — the v0.4.12
 * visit-invariant full tour stays drawn underneath (renderRoute is untouched).
 * `from`/`to` null clears the highlight (arrival, planner mode, clear all).
 * v0.5 item a: `path` — the leg's ROAD geometry ([[lat,lng],...]): when given
 * the green leg rides the SAME road path as the yellow line (no misalignment);
 * null keeps the straight from→to line (fallback / unmatched leg).
 */
export function renderTravelLeg(from, to, path = null) {
  layers.travel.clearLayers();
  if (!from || !to) return;
  if (!Number.isFinite(from.lat) || !Number.isFinite(to.lat)) return;
  const pts = Array.isArray(path) && path.length >= 2
    ? path
    : [[from.lat, from.lng], [to.lat, to.lng]];
  L.polyline(pts, {
    color: RING_CURRENT, weight: 5, opacity: 0.95,
    interactive: false,
  }).addTo(layers.travel);
}

// ---- viewport helpers ---------------------------------------------------

export function fitArea(area) {
  if (!area) return;
  if (area.type === 'polygon') {
    map.fitBounds(L.polygon(area.points.map((p) => [p[0], p[1]])).getBounds(), {
      padding: [24, 24],
    });
  } else {
    const z = Math.max(10, Math.min(17, Math.round(16 - Math.log2(area.radius / 100))));
    map.setView([area.center.lat, area.center.lng], z);
  }
}

export function fitPubs(pois) {
  if (!pois || pois.length === 0) return;
  const bounds = L.latLngBounds(pois.map((p) => [p.lat, p.lng]));
  map.fitBounds(bounds, { padding: [30, 30], maxZoom: 16 });
}

// v0.4.13: back to the Lincolnshire default — Clear all wipes area/pois, so
// the map would otherwise stay zoomed into the cleared session's last view.
export function resetView() {
  map.setView([DEFAULT_VIEW.lat, DEFAULT_VIEW.lng], DEFAULT_VIEW.zoom);
}