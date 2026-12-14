# TSPIY — bar crawl planner

Pick an area on a map, find the pubs/bars inside it, get an efficient
**closed-circuit** route from your start point (optionally weaving around a
dinner reservation), then run the night live with "on the crawl" mode.

The route (`routeIds`) is the single source of truth: Find pubs fills it and
solves it once (straight-line); every later edit is yours, and **Solve route**
re-optimises only when you ask. Toggling Plan ↔ On the crawl draws the
identical line — the crawl never re-solves behind your back.

No build step: vanilla ES modules + [Leaflet 1.9.4](https://leafletjs.com/) from a
pinned CDN. Installable as a PWA.

## v0.4.1: dinner joins the optimisation; selectable start

- **Closed circuits.** Routes are cycles: start → stops → … → back to start.
  The line visibly closes in both modes. With no resolvable start (no explicit
  point, no GPS) the route degrades gracefully to an open path.
- **Start point** ("S", green). Defaults to your current location and follows
  GPS; set it explicitly by **picking a found pub** or placing a point on the
  map (an explicit start never moves with you; reset with **Use my current
  location**). The start gains a **target time** (the crawl departs at target +
  dwell) and a **dwell** — minutes at the start before departure; none on the
  way back. A found pub used as the start **leaves the visitable pool** until
  you reset it: one pub, one role, so it cannot also be dinner.
- **Dinner reservation** — a found pub or a hand-picked map point ("D", amber).
  Dinner is a **free constrained waypoint**: the optimiser places it anywhere
  in the circuit so the projected arrival lands inside your window, at minimum
  route cost. Two modes, toggled on the card:
  - **Fixed time** — hard window [T−30 min, T]: arrive no earlier than 30 min
    before the reservation, never later.
  - **Free within a range** — you give [earliest, latest]; the optimiser picks
    the order and the dinner slot, and the chosen arrival becomes the
    **effective reservation** (shown on the card, used by the simulation).
  Removing the dinner cancels the reservation; it is *not* star-protected.
- **Dwell-inclusive timing.** Per-stop dwell (default 20 min), dinner dwell
  (default 90 min) and start dwell, each a slider + box. The card simulates
  the night forward from the departure time and flags the projected dinner
  arrival: slack ("on time, X to spare"), **INFEASIBLE — too early / too late**
  naming the bound that broke it, or (range mode) the effective reservation.
  The window is hard: it is never relaxed and starred stops are never dropped
  automatically — you decide (move dinner, drop a stop, re-book). A latest
  bound behind the crawl start is read across midnight.
- **Selection-line labels.** On the crawl, the selected pub's lines to the next
  stop (bright blue) and alternatives (duller blue) carry their stats —
  destination name, distance, time — at the line's midpoint in the line's
  colour, on the active basis and your km/mi units. Labels appear from zoom 15
  up (hidden below to avoid clutter).
- **Numbering from the selected pub.** Picking a pub ("Route from here")
  re-roots the displayed stop numbering at it (it becomes stop 1, "from here");
  earlier stops wrap to the end. Display only — "Go next" is what reorders the
  journey.
- **Search radius up to 25 km** (was 5 km; default stays 500 m).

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

Covers the haversine/circle math and clock helpers, the open-TSP solver
(nearest neighbour + 2-opt) against brute force, the closed-circuit solver
(depot pin, **dinner as a free node with a hard arrival window**,
asymmetric-matrix termination) against brute force, matrix-based solving
(Drive basis) incl. null-cell handling, the dwell-inclusive windowed
simulation (start dwell, arrivals, slack, too-early/too-late infeasibility,
midnight wrap, fallback legs), OSRM response validation, the star-protection
rule, **pool exclusion for role-locked pubs (start/dinner leave the visitable
pool; removing the role returns it)**, dinner start/point/move/remove
semantics, the v0.1→v0.2, v0.4 and v0.4.1 state migrations and the km/mi
distance formatting.

## How it works

| File | Role |
|---|---|
| `js/geo.js` | haversine distance, speed-based time estimates, formatting, clocks, geolocation watch, circle→polygon |
| `js/route.js` | open-path TSP + closed-circuit solver (`solveCircuit`: depot pinned, dinner a free node constrained by a hard arrival window, true reversal gain on asymmetric matrices), dwell-inclusive windowed forward simulation (`simulateRoute`: start dwell, dinner window), drop suggestions |
| `js/matrix.js` | OSRM Table API road-time matrix: validated, cached per pub-set in localStorage, crow fallback on any failure |
| `js/overpass.js` | Overpass API lookup of `amenity=pub/bar` inside a polygon (nodes + ways, with mirror fallback) |
| `js/store.js` | app state + localStorage persistence; `routeIds` is the source of truth; start point (with pub role), dinner reservation, star protection, pool exclusion for role-locked pubs |
| `js/oncrawl.js` | live view model: next hop = head of the remaining route, alternatives, skip/visit, drop suggestion, display re-rooting |
| `js/map.js` | Leaflet wiring: drawing, markers (S/D specials), circuit line, selection lines + labels, position, locate control |
| `js/app.js` | UI wiring for the two screens |
| `sw.js` | app-shell offline cache (tiles/Overpass/OSRM deliberately not cached) |

Solve bases: **Crow** = straight-line NN+2-opt (always available, offline).
**Drive** = one OSRM Table call per node-set (cached; re-solves and reloads
cost zero calls), solved on road times so the order can genuinely differ. Any
OSRM failure falls back to Crow with a visible hint — planning never blocks on
the network. Starred (★) pubs are "must visits": protected from removal until
un-starred, red on the map.

On the crawl, four boxes are always visible: **Route** (progress, remaining
distance/time + basis note), **Current location** (green — GPS ±m / manual /
snapped to a pub), **Selected location** (blue — tap a pub on the map or pick
one in the **Route from here** dropdown inside the orange **Next stop** box,
which also holds the alternatives). The selected point gets a blue ring and
lines to the next stop (bright) and alternatives (duller), labelled with their
stats when zoomed in; it can be removed from the route (starred protected) or
made your position with **I'm here**. Pubs already in the route can be removed
from the Find-pubs dropdown too. Every travel stat states its basis:
"straight-line crow estimates" or "OSRM driving times". With Drive, a leg
between two POIs (position snapped to a pub, or any two route stops) uses the
cached OSRM road matrix; from a free GPS/manual point that leg stays
straight-line, computed at driving speed, labelled as such. The **km ⇄ mi**
toggle (beside Solve) is persisted; minutes are always minutes.

## Known limits (by design, for now)

- **OSRM demo server** (`router.project-osrm.org`) is best-effort, no SLA,
  rate-limited. Self-hosting OSRM is the escape hatch — point `OSRM_BASE` in
  `js/matrix.js` at your own instance.
- **100-stop cap** per matrix call (OSRM hard limit: 100 OK, 101 → 400).
  Bigger node-sets (depot + stops + dinner point) fall back to Crow; chunking
  the matrix is the documented upgrade path, not built yet.
- **Walking deferred.** The solve basis is Crow/Drive only; there's no real
  foot-routing source yet, so a Walk basis returns later. Crow-basis times are
  straight-line ÷ constant speed (walk 5 km/h). The OSRM foot profile is
  byte-identical to driving and is never used.
- **Crow fallback** whenever road times are unavailable (offline, OSRM down,
  un-snappable coordinates) — the summary/stats then say "straight-line crow
  estimates", and the simulation counts its fallback legs.
- **No timer/alarm**: the dinner check is a projection you set up front, not a
  live alert during the crawl. Journey logging, ranking and "more time"
  buttons are out of scope for v0.4.
- **Drop suggestions** re-solve the route per candidate pub (crow) — fine for
  a few dozen pubs, would need caching beyond that.
- **Auto "I'm here"** fires within ~40 m of the next stop; GPS jitter near a
  venue can occasionally trigger it early. The manual button always works.
- Pairwise-rating screen (phase 2) is not built yet.