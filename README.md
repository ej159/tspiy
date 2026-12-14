# TSPIY — bar crawl planner

Pick an area on a map, find the pubs/bars inside it, get an efficient route
through them, then run the night live with "on the crawl" mode.

The route (`routeIds`) is the single source of truth: Find pubs fills it and
solves it once (straight-line); every later edit is yours, and **Solve route**
re-optimises only when you ask. Toggling Plan ↔ On the crawl draws the
identical line — the crawl never re-solves behind your back.

No build step: vanilla ES modules + [Leaflet 1.9.4](https://leafletjs.com/) from a
pinned CDN. Installable as a PWA.

## Run it

```bash
npm start          # python3 -m http.server 8080
# or: python3 -m http.server 8080
```

Open <http://localhost:8080>. Geolocation needs a secure context, so use
`localhost` (or HTTPS) — `file://` won't give you live location. If GPS is
unavailable (or you just want to simulate), **Set on map** in On the crawl
mode drops your position by hand; it overrides GPS until you press **Use GPS**.
With GPS active, pubs within ~1 km are listed under **Near you** — tap one to
snap your position onto it (the GPS-drift fix).

## Test

```bash
npm test           # node test/solver.test.mjs
```

Covers the haversine/circle math, the open-TSP solver (nearest neighbour +
2-opt) against brute force, matrix-based solving (Drive basis) incl. null-cell
handling, OSRM response validation, the star-protection rule, the v0.1→v0.2
state migration and the km/mi distance formatting.

## How it works

| File | Role |
|---|---|
| `js/geo.js` | haversine distance, speed-based time estimates, formatting, geolocation watch, circle→polygon |
| `js/route.js` | open-path TSP (nearest neighbour + 2-opt) on straight-line **or** a road-time matrix; drop suggestions |
| `js/matrix.js` | OSRM Table API road-time matrix: validated, cached per pub-set in localStorage, crow fallback on any failure |
| `js/overpass.js` | Overpass API lookup of `amenity=pub/bar` inside a polygon (nodes + ways, with mirror fallback) |
| `js/store.js` | app state + localStorage persistence; `routeIds` is the source of truth; star protection |
| `js/oncrawl.js` | live view model: next hop = head of the remaining route, alternatives, skip/visit, drop suggestion |
| `js/map.js` | Leaflet wiring: drawing, markers, route line, position, locate control |
| `js/app.js` | UI wiring for the two screens |
| `sw.js` | app-shell offline cache (tiles/Overpass/OSRM deliberately not cached) |

Solve bases: **Crow** = straight-line NN+2-opt (always available, offline).
**Drive** = one OSRM Table call per pub-set (cached; re-solves and reloads cost
zero calls), solved on road times so the order can genuinely differ. Any OSRM
failure falls back to Crow with a visible hint — planning never blocks on the
network. Starred (★) pubs are "must visits": protected from removal until
un-starred, red on the map.

On the crawl, four boxes are always visible: **Route** (progress, remaining
distance/time + basis note), **Current location** (green — GPS ±m / manual /
snapped to a pub), **Selected location** (blue — tap a pub on the map or pick
one in the **Route from here** dropdown inside the orange **Next stop** box,
which also holds the alternatives). The selected point gets a blue ring and
blue lines to the next stop and alternatives; it can be removed from the route
(starred protected) or made your position with **I'm here**. Pubs already in
the route can be removed from the Find-pubs dropdown too. Every travel stat
states its basis: "straight-line crow estimates" or "OSRM driving times".
With Drive, a leg between two POIs (position snapped to a pub, or any two
route pubs) uses the cached OSRM road matrix; from a free GPS/manual point
that leg stays straight-line, computed at driving speed, labelled as such.
The **km ⇄ mi** toggle (beside Solve) is persisted; minutes are always
minutes.

## Known limits (by design, for now)

- **OSRM demo server** (`router.project-osrm.org`) is best-effort, no SLA,
  rate-limited. Self-hosting OSRM is the escape hatch — point `OSRM_BASE` in
  `js/matrix.js` at your own instance.
- **100-stop cap** per matrix call (OSRM hard limit: 100 OK, 101 → 400).
  Bigger pub-sets fall back to Crow; chunking the matrix is the documented
  upgrade path, not built yet.
- **Walking deferred.** The solve basis is Crow/Drive only; there's no real
  foot-routing source yet, so a Walk basis returns later. Crow-basis times are
  straight-line ÷ constant speed (walk 5 km/h).
- **Crow fallback** whenever road times are unavailable (offline, OSRM down,
  un-snappable coordinates) — the summary/stats then say "straight-line crow
  estimates".
- **Drop suggestions** re-solve the route per candidate pub (crow) — fine for a
  few dozen pubs, would need caching beyond that.
- **Auto "I'm here"** fires within ~40 m of the next stop; GPS jitter near a
  venue can occasionally trigger it early. The manual button always works.
- Pairwise-rating screen (phase 2) is not built yet.