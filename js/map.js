// map.js — Leaflet wiring: tiles, area drawing, POI markers, route line, position.

import { haversine } from './geo.js';

const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTR =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

let map = null;
const layers = {};
let handlers = {};

export function initMap(el, h) {
  handlers = h;
  map = L.map(el).setView([51.505, -0.09], 13);
  L.tileLayer(TILE_URL, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(map);
  // Position lives in its own pane above every marker (markerPane is 600).
  map.createPane('positionPane');
  map.getPane('positionPane').style.zIndex = 650;
  layers.draft = L.layerGroup().addTo(map);
  layers.area = L.layerGroup().addTo(map);
  layers.pois = L.layerGroup().addTo(map);
  layers.route = L.layerGroup().addTo(map);
  layers.special = L.layerGroup().addTo(map);
  layers.position = L.layerGroup().addTo(map);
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

// v0.4.4: a plain amber dot — no number badge (the user's ask) and no
// per-state text; the only state left is the star (red, via cls).
function pubIcon(cls) {
  return L.divIcon({
    className: 'pub-marker' + (cls ? ' ' + cls : ''),
    html: '<div class="pub-dot"></div>',
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

/**
 * Render pub markers.
 * opts: { routeIds:[], starredIds:[], highlightNextId,
 *         dinnerId, startId, onClick(pub), onRoleAction(pub, role) }
 * v0.4.4: every pub dot is amber — no numbers, and no colour change for
 * route/visited state (clicking no longer greys a pub out). The star stays
 * red; selection keeps its own cues (blue ring + lines + location card). The
 * pub whose id matches `dinnerId` gets the distinctive "D" reservation marker
 * (no candidacy toggle — the reservation is managed from the dinner card).
 * Every popup carries the v0.4.3 role buttons (▶️ start / 🍽️ dinner),
 * dispatched through onRoleAction — the same role-assignment path as the
 * list pickers.
 */
export function renderPois(pois, opts = {}) {
  layers.pois.clearLayers();
  const {
    routeIds = [], starredIds = [], highlightNextId = null,
    dinnerId = null, startId = null, onClick, onRoleAction,
  } = opts;
  const routeIndex = new Map(routeIds.map((id, i) => [id, i + 1]));
  const starred = new Set(starredIds);
  for (const pub of pois) {
    const isDinner = !!(dinnerId && pub.id === dinnerId);
    const isStart = !!(startId && pub.id === startId);
    let marker;
    if (isDinner) {
      marker = L.marker([pub.lat, pub.lng], {
        icon: specialIcon('D', 'dinner'),
        zIndexOffset: 1100,
      });
      marker.bindTooltip('Dinner reservation');
    } else {
      // num now drives z-order only (route markers above the rest) — the
      // number badge and the route/visited colour states are gone (v0.4.4).
      const num = routeIndex.get(pub.id);
      const cls = starred.has(pub.id) ? 'starred' : '';
      marker = L.marker([pub.lat, pub.lng], {
        icon: pubIcon(cls),
        zIndexOffset: num != null ? 1000 : 0,
      });
    }
    marker.bindPopup(pubPopupHtml(pub, { isStart, isDinner, isStarred: starred.has(pub.id) }));
    bindRoleButtons(marker, pub, onRoleAction);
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
 */
export function pubPopupHtml(pub, { isStart = false, isDinner = false, isStarred = false } = {}) {
  const label = pub.name || 'Unnamed ' + (pub.amenity || 'pub');
  let html = `<strong>${escapeHtml(label)}</strong>`;
  if (pub.amenity) html += `<br><span class="popup-badge">${escapeHtml(pub.amenity)}</span>`;
  if (pub.openingHours) html += `<br><span class="popup-hours">${escapeHtml(pub.openingHours)}</span>`;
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
 * path. opts.from (optional) draws a dashed leg from the user's position to
 * the first stop.
 */
export function renderRoute(pubs, opts = {}) {
  layers.route.clearLayers();
  if (!pubs || pubs.length === 0) return;
  const { from = null, start = null } = opts;
  if (from) {
    L.polyline([[from.lat, from.lng], [pubs[0].lat, pubs[0].lng]], {
      color: '#f2a33c', weight: 3, dashArray: '4 8', opacity: 0.7,
    }).addTo(layers.route);
  }
  if (start && pubs.length >= 1) {
    // Circuit: depot → stops → back to the depot.
    const pts = [[start.lat, start.lng], ...pubs.map((p) => [p.lat, p.lng]), [start.lat, start.lng]];
    L.polyline(pts, {
      color: '#f2a33c', weight: 4, opacity: 0.9,
    }).addTo(layers.route);
  } else if (pubs.length >= 2) {
    L.polyline(pubs.map((p) => [p.lat, p.lng]), {
      color: '#f2a33c', weight: 4, opacity: 0.9,
    }).addTo(layers.route);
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

// ---- user position ------------------------------------------------------

// Green, larger, and on the positionPane (above every marker). BOTH layers are
// non-interactive: otherwise they sit over the pub marker you're standing on
// and swallow its taps (popup/click never fire). Taps must fall through.
export function renderPosition(pos) {
  layers.position.clearLayers();
  if (!pos) return;
  if (pos.accuracy && pos.accuracy < 300) {
    L.circle([pos.lat, pos.lng], {
      pane: 'positionPane',
      radius: pos.accuracy, color: '#58c98a', weight: 1,
      fillColor: '#58c98a', fillOpacity: 0.12,
      interactive: false,
    }).addTo(layers.position);
  }
  L.circleMarker([pos.lat, pos.lng], {
    pane: 'positionPane',
    radius: 9, color: '#fff', weight: 3, fillColor: '#58c98a', fill: true,
    interactive: false,
  }).addTo(layers.position);
}

// ---- selection visuals (on-crawl) ----------------------------------------

// Selection-line labels appear once the map is zoomed in at least this far
// (folded v0.4 item: readable "when I zoom in up close to the POI"; hidden
// below to avoid clutter at overview zoom).
const SEL_LABEL_MIN_ZOOM = 15;
const SEL_PRIMARY = '#4f9ddc'; // official next-stop line — the vivid blue
const SEL_ALT = '#2c5c8f';     // alternative lines — a duller shade

let selState = null; // last {sel, lines} — kept so zoomend can re-render labels

/**
 * Blue selection: a ring around the selected pub (on the positionPane, above
 * the marker) plus one line per target.
 * `lines`: [{lat,lng, primary, label}] — primary = the official next stop
 * (bright, heavier); the rest are alternatives (duller). A line's `label`
 * (destination name + travel stats) is drawn at the line's midpoint in the
 * line's colour, but only at zoom >= SEL_LABEL_MIN_ZOOM.
 * `sel` null clears everything (deselect / mode switch). Everything is
 * non-interactive: taps must fall through to the pub markers underneath.
 */
export function renderSelection(sel, lines = []) {
  selState = sel ? { sel, lines } : null;
  if (map && !map.__selZoomBound) {
    map.__selZoomBound = true;
    map.on('zoomend', () => { if (selState) drawSelection(); });
  }
  drawSelection();
}

function drawSelection() {
  layers.selection.clearLayers();
  if (!selState) return;
  const { sel, lines } = selState;
  const showLabels = map.getZoom() >= SEL_LABEL_MIN_ZOOM;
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
  L.circleMarker([sel.lat, sel.lng], {
    pane: 'positionPane',
    radius: 18, color: SEL_PRIMARY, weight: 3, fill: false,
    interactive: false,
  }).addTo(layers.selection);
}

// ---- locate control (L.Control.extend, per the 1.9.x control API) -------

export function addLocateControl(onLocate) {
  const Ctrl = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd() {
      const div = L.DomUtil.create('div', 'leaflet-bar locate-control');
      const a = L.DomUtil.create('a', '', div);
      a.href = '#';
      a.title = 'Centre on my location';
      a.innerHTML = '&#8982;'; // ⌖
      L.DomEvent.on(a, 'click', (e) => {
        L.DomEvent.preventDefault(e);
        L.DomEvent.stopPropagation(e);
        onLocate();
      });
      return div;
    },
  });
  const ctrl = new Ctrl();
  ctrl.addTo(map);
  return ctrl;
}

export function removeLocateControl(ctrl) {
  if (ctrl && map) map.removeControl(ctrl);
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

export function flyToPosition(pos) {
  if (!pos) return;
  map.flyTo([pos.lat, pos.lng], Math.max(map.getZoom(), 15), { duration: 0.6 });
}