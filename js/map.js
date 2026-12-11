// map.js — Leaflet wiring: tiles, area drawing, POI markers, route line, position.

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
  layers.draft = L.layerGroup().addTo(map);
  layers.area = L.layerGroup().addTo(map);
  layers.pois = L.layerGroup().addTo(map);
  layers.route = L.layerGroup().addTo(map);
  layers.position = L.layerGroup().addTo(map);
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

function renderDraft() {
  layers.draft.clearLayers();
  if (!draft) return;
  if (draft.mode === 'polygon' && draft.points.length) {
    const latlngs = draft.points.map((p) => [p.lat, p.lng]);
    L.polyline(latlngs, { color: '#e94f64', weight: 2, dashArray: '6 6' }).addTo(layers.draft);
    if (latlngs.length >= 2) {
      L.polyline([latlngs[latlngs.length - 1], latlngs[0]], {
        color: '#e94f64', weight: 2, dashArray: '6 6',
      }).addTo(layers.draft);
    }
    for (const p of draft.points) {
      L.circleMarker([p.lat, p.lng], {
        radius: 4, color: '#e94f64', weight: 2, fillColor: '#fff', fill: true,
      }).addTo(layers.draft);
    }
  }
  if (draft.mode === 'circle' && draft.center) {
    L.circle([draft.center.lat, draft.center.lng], {
      radius: draft.radius, color: '#e94f64', weight: 2, dashArray: '6 6',
      fillColor: '#e94f64', fillOpacity: 0.08,
    }).addTo(layers.draft);
    L.circleMarker([draft.center.lat, draft.center.lng], {
      radius: 4, color: '#e94f64', weight: 2, fillColor: '#fff', fill: true,
    }).addTo(layers.draft);
  }
}

// ---- confirmed area -----------------------------------------------------

export function showArea(area) {
  layers.area.clearLayers();
  if (!area) return;
  if (area.type === 'polygon') {
    L.polygon(area.points.map((p) => [p[0], p[1]]), {
      color: '#4f9ddc', weight: 2, fillColor: '#4f9ddc', fillOpacity: 0.08,
    }).addTo(layers.area);
  } else {
    L.circle([area.center.lat, area.center.lng], {
      radius: area.radius, color: '#4f9ddc', weight: 2,
      fillColor: '#4f9ddc', fillOpacity: 0.08,
    }).addTo(layers.area);
  }
}

// ---- POI markers --------------------------------------------------------

function pubIcon(num, cls) {
  return L.divIcon({
    className: 'pub-marker' + (cls ? ' ' + cls : ''),
    html: `<div class="pub-dot${num != null ? ' numbered' : ''}">${num != null ? num : ''}</div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

/**
 * Render pub markers.
 * opts: { selectedIds:[], routeIds:[], visitedIds:[], highlightNextId, onClick(pub) }
 */
export function renderPois(pois, opts = {}) {
  layers.pois.clearLayers();
  const { selectedIds = [], routeIds = [], visitedIds = [], highlightNextId = null, onClick } = opts;
  const routeIndex = new Map(routeIds.map((id, i) => [id, i + 1]));
  const visited = new Set(visitedIds);
  for (const pub of pois) {
    const num = routeIndex.get(pub.id);
    let cls = '';
    if (num != null) cls = 'on-route';
    else if (visited.has(pub.id)) cls = 'visited';
    else if (selectedIds.includes(pub.id)) cls = 'selected';
    markerFor(pub, num, cls, onClick);
  }
}

function markerFor(pub, num, cls, onClick) {
  const marker = L.marker([pub.lat, pub.lng], {
    icon: pubIcon(num, cls),
    zIndexOffset: num != null ? 1000 : (cls === 'selected' ? 500 : 0),
  });
  const label = pub.name || 'Unnamed ' + (pub.amenity || 'pub');
  let popup = `<strong>${escapeHtml(label)}</strong>`;
  if (pub.amenity) popup += `<br><span class="popup-badge">${pub.amenity}</span>`;
  if (pub.openingHours) popup += `<br><span class="popup-hours">${escapeHtml(pub.openingHours)}</span>`;
  marker.bindPopup(popup);
  marker.on('click', () => { if (onClick) onClick(pub); });
  marker.addTo(layers.pois);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---- route polyline -----------------------------------------------------

/**
 * Draw the crawl route. `from` (optional) draws a dashed leg from the user's
 * position to the first stop. pubs: [{lat,lng},...].
 */
export function renderRoute(pubs, opts = {}) {
  layers.route.clearLayers();
  if (!pubs || pubs.length === 0) return;
  const { from = null } = opts;
  if (from) {
    L.polyline([[from.lat, from.lng], [pubs[0].lat, pubs[0].lng]], {
      color: '#f2a33c', weight: 3, dashArray: '4 8', opacity: 0.7,
    }).addTo(layers.route);
  }
  if (pubs.length >= 2) {
    L.polyline(pubs.map((p) => [p.lat, p.lng]), {
      color: '#f2a33c', weight: 4, opacity: 0.9,
    }).addTo(layers.route);
  }
}

// ---- user position ------------------------------------------------------

export function renderPosition(pos) {
  layers.position.clearLayers();
 if (!pos) return;
  if (pos.accuracy && pos.accuracy < 300) {
    L.circle([pos.lat, pos.lng], {
      radius: pos.accuracy, color: '#4285f4', weight: 1,
      fillColor: '#4285f4', fillOpacity: 0.12,
    }).addTo(layers.position);
  }
  L.circleMarker([pos.lat, pos.lng], {
    radius: 7, color: '#fff', weight: 3, fillColor: '#4285f4', fill: true,
  }).addTo(layers.position);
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