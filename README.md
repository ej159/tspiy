# TSPIY — bar crawl planner

Pick an area on a map, find the pubs/bars inside it, get an efficient walking or
driving route through them, then run the night live with "on the crawl" mode.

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

## Test

```bash
npm test           # node test/solver.test.mjs
```

Covers the haversine/circle math and checks the open-TSP solver (nearest
neighbour + 2-opt) against brute force on small inputs.

## How it works

| File | Role |
|---|---|
| `js/geo.js` | haversine distance, speed-based time estimates, formatting, geolocation watch, circle→polygon |
| `js/route.js` | open-path TSP (nearest neighbour + 2-opt), on-crawl routing from a fixed position, drop suggestions |
| `js/overpass.js` | Overpass API lookup of `amenity=pub/bar` inside a polygon (nodes + ways, with mirror fallback) |
| `js/store.js` | app state + localStorage persistence |
| `js/oncrawl.js` | live view model: next hop, alternatives, skip/dismiss/visit, drop suggestion |
| `js/map.js` | Leaflet wiring: drawing, markers, route line, position, locate control |
| `js/app.js` | UI wiring for the two screens |
| `sw.js` | app-shell offline cache (tiles/Overpass deliberately not cached) |

## Known limits (by design, for now)

- **Straight-line distances.** Times are `haversine ÷ constant speed` (walk
  5 km/h, drive 30 km/h). Because time scales linearly with distance, driving
  and walking produce the **same route order** — only the estimates differ.
  Swapping in real routing (OSRM/ORS "matrix + TSP") is the planned upgrade;
  `js/route.js` takes a distance matrix, so only the matrix source changes.
- **Drop suggestions** re-solve the route per candidate pub — fine for a few
  dozen pubs, would need caching beyond that.
- **Auto "I'm here"** fires within ~40 m of the next stop; GPS jitter near a
  venue can occasionally trigger it early. The manual button always works.
- Pairwise-rating screen (phase 2) is not built yet.