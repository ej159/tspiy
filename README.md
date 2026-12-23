# TSPIY — bar crawl planner

Pick an area on a map, find the pubs/bars inside it, get an efficient
**closed-circuit** route from your start point (optionally weaving around a
dinner reservation), then run the night live with "on the crawl" mode.

The route (`routeIds`) is the single source of truth. **Find pubs** fills the
candidate pool — and nothing else: no route line until you press **Plan tour**,
which runs the selected solver — **TSP** (default): the circular tour visiting
EVERY pub; **OP** (orienteering): the most pubs that fit — and orders them.
Toggling Plan ↔ On the crawl draws the identical line — the crawl never
re-solves behind your back, and visiting a stop never changes the drawn route.

No build step: vanilla ES modules + [Leaflet 1.9.4](https://leafletjs.com/) from a
pinned CDN. Installable as a PWA.

## Google ratings (optional, v0.8.0)

Star ratings, "permanently closed" badges and Google Maps links beside pubs —
through YOUR OWN Cloudflare Worker (bring your own Google Places API key).
Off by default: paste the Worker URL into **Plan pane → Google ratings ▾** to
switch it on. Ratings are fetched live per session and never stored — only the
matched place ID is kept (exportable with a tour). Deploy it per
[proxy/setup-guide.md](proxy/setup-guide.md); the Worker source, the research
notes behind it and a no-network self-check (`node proxy/selftest.mjs`) live
in [proxy/](proxy/).

## v0.4.12: six bug fixes + in-place re-plan — no auto-plan after Find, undrop/star on dropped pubs, visit-invariant route line, one-reload shell updates

- **Find no longer plans.** Find pubs fills the candidate pool and stops
  there — no route line, no plan report until you press **Plan tour**. (The
  v0.4.2 auto-plan was deliberate, but it drew lines before anyone asked.)
- **Dropped pubs get per-row actions.** The dropped-pub report now mirrors
  the Found-pubs rows: **Undrop** + **★**. A dropped pub is NOT excluded —
  it stays a candidate the solver left out for budget reasons — so Undrop
  means: **force this pub into the NEXT plan** (it joins the mandatory tier
  with starred + dinner; if it cannot fit, the plan says INFEASIBLE instead
  of silently dropping it). Pins are ONE-SHOT: Plan tour spends them.
  Excluding a pub clears its pending pin; Find and Clear all clear all pins.
- **Clear all resets the start ENTIRELY** — a found-pub start AND a
  hand-picked map-point start (both were already nulled in the store; the
  report confirmed no dangling state).
- **The route line is visit-invariant.** On the crawl, the yellow line is
  the FULL planned tour — check-ins and skips shrink the "to go" counts but
  never the drawn line (the old bug drew the remaining route, so every
  visited pub visibly left the line). Visited markers still keep their
  number and darken. The line changes only when the route STRUCTURE changes
  (Plan tour, star/exclude/undrop, Clear all).
- **"Re-plan now" on the crawl.** The on-crawl "Plan changed" notice carries
  its own re-plan button — the SAME code path as the Plan pane's Plan tour
  button (no new mid-crawl semantics), so a star/exclude/undrop edit no
  longer forces a trip to Plan mode to re-apply.
- **Solve basis: Drive is the default** and the only source of truth
  (`state.solveBasis`) — no hardcoded crow anywhere; crow remains the
  automatic fallback when road times are unavailable.
- **No GPS auto check-in exists** — removed in v0.4.11; the stale README
  prose describing it is cleaned up here. The crawl's big button is the only
  way in.
- **Service worker: ONE reload serves a new shell.** The install retries a
  flaky shell fetch once and proceeds anyway (a single failed entry used to
  reject the whole install, so the stale shell survived every reload); the
  page reloads itself once when an update takes control (only for real
  updates, only once per load), and every load checks `registration.update()`
  (the browser's own check is throttled to ~24 h). CACHE → `tspiy-v31`.

## v0.4.11: no GPS, two solvers (TSP default), the start pub is stop 1, numbered map markers

- **GPS / position is GONE entirely.** No watchPosition tracking, no map
  position marker, no ~40 m auto check-in (and its settings checkbox), no
  "Use GPS" recovery button, no "move location here" fallback. "Current
  location" now means **the current tour stop** — the start pub, progressing
  as the crawl does. The green/blue XOR box stays (green = the tour stop,
  blue = the tapped pub); old saves with position fields load clean
  (migration strips them). The travel-time late alarm STAYS — it is timer-
  based, never GPS.
- **Two solvers, one toggle** (next to crow/drive · mi/km, the choice is
  remembered): **TSP** (default) plans the circular tour visiting **every**
  pool point — dinner is SOFT ("keep dinner, warn": it stays even outside its
  window, with how-far-off reported); start/end time + place are HARD, so a
  night that cannot fit all points **fails** — and then **OP runs
  automatically**: its best-fit tour is shown with the drop list ("Couldn't
  fit all pubs — showing the best tour that fits"). INFEASIBLE (top of
  5 · Tour, one gated home) only when BOTH fail. OP behaviour is unchanged.
  Both share the constraint engine (start time, finish-by budget at the
  LAST-PUB departure, untimed walk home) and the 100-coord OSRM cap (crow
  fallback). Algorithm: nearest-neighbour seed over all nodes + 2-opt, with
  the windowed repair passes minimising the soft dinner violation.
- **The start pub is stop 1 — and the current location.** Start → **Drinking
  at the start pub** straight away (the stay timer opens there, stop 1 is
  marked visited, NO travel leg) → Hit the Road → Travelling → Arrived →
  Drinking@2 → … → Finish!. Before Start the green box reads "At <start pub>
  — press Start to begin the crawl." and the dwell timer stays closed.
  Un-visiting stop 1 **un-begins** the crawl (phase returns to Start);
  un-visiting any other open stay returns the machine to Travelling (the stop
  is the next hop again). A hand-picked map-point start works the same way
  ("Start (map point)" is stop 1).
- **Route numbering on the map**, whenever a tour exists: route pubs are
  numbered by route order — stop 1 shows **S**, then 2…n; visited stops keep
  their number but **darken**; non-route pubs stay plain amber; dinner keeps
  **D**. (Supersedes v0.4.4's "no numbers" for route pubs.)
- **Next-stop box bug fixed.** The box was gated on a leftover GPS/manual
  position flag (`if (!state.position)`) while the location box already showed
  the tour stop — so it claimed "Next stop appears once we know where you
  are" even with a tour planned. It now gates on the **planned tour + crawl
  phase** only: a tour always shows the next stop; no tour says "Plan a tour
  to see your next stop". The "where you are" wording is gone for good.

## v0.4.10: one big crawl button, drive by default, the INFEASIBLE verdict has ONE home

- **No stale INFEASIBLE — root cause fixed.** The verdict was being re-derived
  in TWO places: the gated plan report (card 5) AND the dinner card's live
  simulation (card 4), which re-ran on every render — before any plan had ever
  run, and again after every reload. The dinner card now only PROJECTS ("about
  12 min EARLY for the window — Plan tour checks the window", quiet amber notes,
  never a verdict). The INFEASIBLE verdict lives in exactly ONE place — the top
  of the **5 · Tour** card — and appears only when the most recent plan attempt
  genuinely failed: never before an attempt, never after a later success, never
  spontaneously after a reload or Clear all (the report is transient; the Find
  status line points at the tour card instead of quoting a verdict).
- **Drive is the default kind of distance.** The Plan-basis default is Drive
  (crow is the visible fallback when road times can't be fetched), Find's
  automatic plan now uses the same drive-first solver as Plan tour, and the
  tour list's leg distances follow the active basis (road distance from the
  cached OSRM matrix when there is one) — the same treatment the v0.4.9 drop
  suggestion already had. A saved Crow choice is kept.
- **Miles are the default.** The distance-unit default is now mi; a saved km
  choice survives (migrated), Clear all resets to mi.
- **On-crawl pane order.** The location box now sits directly under the route
  header, ABOVE the next-stop box: header → location → next stop → (near you)
  → previous stops → suggestion → skipped.
- **The crawl is ONE big yellow button.** In the green Current-location box,
  one button drives the whole night: **Start** (begins the crawl, arms the
  first leg's travel timer) → **Arrived** (= check-in: the stay opens, the
  timer runs, the stop is visited; numbering unchanged) → **Hit the Road**
  (= check-out: the stay closes and is logged, the next leg's timer + late
  alarm arm) → … → **Finish!** at the last stop (one press, terminal). The
  separate Check-in/Check-out buttons and the next-stop box's Arrived button
  are gone. GPS auto check-in SURVIVES — it IS the Arrived press, and fires
  only while Travelling (never before Start, never while Drinking/Done); the
  setting still toggles it and the manual button is always there. The geo
  Navigate link, both timers and the stay log are unchanged. The phase is
  persisted: a mid-crawl reload lands you back in the right state (old
  v0.4.8/9 saves are migrated from their stay state). No route yet? The box
  says "Plan a tour first" instead of offering a dead button.

## v0.4.9: one dwell source, road-time drop suggestion, travel-leg timer

Four refinements to the on-crawl loop — no new machinery, the same plan and
stay state, made honest and consistent.

- **No stale INFEASIBLE.** The "Find pubs" status line is re-queried after
  EVERY plan attempt (Find pubs' auto-plan AND Plan tour), so a failed plan's
  "INFEASIBLE" verdict can never survive a new one: a success reads "tour
  planned (n stops)", a new failure quotes the new reason. The plan-report box
  hides itself when a clean success leaves nothing to report.
- **One per-stop dwell.** The "Per stop" input moved to the bottom of the
  **Start point** card and is now the ONLY dwell: the plan's budget dwell AND
  the check-in countdown read the same number (`state.dwellPerStop`, default
  20 min). The dinner card's separate per-stop slider and the Crawl settings'
  "Planned dwell" (45 min) are gone — no second, conflicting dwell. Old saves
  keep their value (migrated); the countdown's default moves 45 → 20 to match
  the plan budget. The budget math itself is unchanged.
- **Drop suggestion on road time.** The 💡 "Dropping X could save about …"
  box solves the saving on the DRIVE matrix when the Drive basis has one cached
  for the remaining stops (pub→pub road times; the free-position legs and any
  garbage cell fall back to crow-at-driving-speed, as everywhere else). The
  basis note quotes whichever estimate produced the number ("driving estimate"
  / "straight-line estimate"); on Crow the box is unchanged.
- **Travel-leg timer + measured travel.** After Check-out the green location
  box shows a travel timer — elapsed since leaving + a countdown of the
  planned leg, hitting zero exactly when the LATE alarm fires (one clock, no
  drift). The previous-stops list gains a quiet "🚶 N min between" separator
  between consecutive visited stops, measured from the log (next check-in −
  previous check-out) — shown only when both timestamps exist, never guessed.

## v0.4.8: check-in/check-out, one location box, starred always in the tour

The on-crawl pane's location box shows ONE state at a time — green **Current
Location** XOR blue **Selected Location** (select a pub → blue; "Return to
current location" / "Move position here" → green). "Set on map" and the
standing "Use GPS" are gone (a snap stops the GPS watch, so "Use GPS" appears
only while the position is manual — the only way back).

- **Check-in / Check-out** (green box): check-in starts the dwell timer — a
  countdown of the planned dwell (setting, default 45 min) with a "drink up"
  alarm at the stay-alarm threshold (setting, default 5 min left), plus the
  elapsed time. Check-out ends it and logs the stay.
- **GPS auto check-in** (setting, default ON): within ~40 m of the next stop
  checks you in automatically. **LATE alarm**: when the planned travel time to
  the next stop has passed and you haven't checked in, the next-stop box
  warns (only when the plan knows the leg time).
- **Arrived** (next-stop box): makes that stop the current location.
- **Previous stops**: each row shows its logged duration (check-out −
  check-in; entries without timestamps show no time) and a ✕ that UN-VISITS
  the stop — back in the route as not visited, log entry dropped.
- **Clear all / Find pubs**: a start that was a found pub leaves with its pub
  (no dangling role); a hand-picked map-point start stays. Clear all also
  clears the check-in state and stay log.
- **Starred always in the tour**: starring a pub un-excludes it (starred beats
  ✕); planTour already forces starred + dinner + start in (INFEASIBLE with
  the actionable reason if they don't fit). A planning edit since the last
  Plan tour now says so plainly — "Plan changed — press Plan tour" — the
  route stays gated on Plan tour (no auto-replan).

Settings (route card → "Crawl settings"): GPS auto check-in (on), stay alarm
(5 min left), planned dwell (45 min). No per-stop dwell override this round.

## v0.4.7: on-crawl pane redesign

The on-crawl pane is restructured top to bottom: route header → next stop
(with its route number) → a UNIFIED location box (green current location +
blue selected location + one control row: ‹ › browse the numbered route,
"I'm here ✓", move position, exclude, "Return to current location") →
**previous stops** — the stops the crawl has ACTUALLY visited, with their
numbers — then the drop suggestion and the skipped pool.

## v0.4.6: dynamic route numbers in the on-crawl pane

The route card now lists every stop with its **number in crawl order**
(1…n, matching "Stop x of n"). The numbers update whenever the route
changes — Plan tour edits, Go next, skip/unskip — and show progress:
visited stops get a ✓ and dim, the next stop is amber, skipped stops keep
their number. The map markers stay bare amber dots (v0.4.4).

## v0.4.5: star button in the pub popup

The popup's button row gains a third control: **☆/★** toggles the must-visit
star right from the map — the same mechanism as the list's star (starred pubs
stay mandatory in Plan tour and protected from removal until un-starred).

## v0.4.4: pub markers stay orange-yellow

The map's pub dots are now plain **amber circles** — no numbers, and no
colour change on clicking (they no longer grey out when excluded; visited
ones stay amber too). The star stays red, and selection keeps its blue ring +
lines + location card.

## v0.4.3: set start/dinner from the map popup

Tap a found pub's popup and press **▶️** to make it the start point or **🍽️**
to make it the dinner reservation — the same role-assignment path as the list
pickers (one pub, one role; a held role shows active and taps to clear).

## v0.4.2: orienteering tour planner

The planner now **selects** the night, not just orders it. **Plan tour** picks
the largest set of pubs that fits your start→finish-by budget — always including
the mandatory core (starred ★ + dinner + the start/depot) — then orders them.
Manual ↑/↓ reordering is gone; choosing the tour is the planner's job.

- **Candidate pool.** Found pubs minus the ones you **✕ excluded** and the
  role-locked ones (the start pub and dinner, which leave the visitable pool).
  Starred pubs and dinner are **mandatory** — always in, never dropped.
- **Objective.** Maximise the number of pubs; break ties by least total travel
  time. Greedy insertion (least extra time per pub) + true-reversal 2-opt,
  reusing the dinner-window machinery from the circuit solver.
- **Finish-by budget.** A new **Finish by** input (default midnight) bounds the
  night; a bound behind the start is read across midnight. The budget runs from
  the start's target time + start dwell. It ends at **departing the last pub** —
  arrival at the last stop plus its dwell must beat finish-by; the final leg home
  is untimed ("it doesn't matter how long it takes me to get home") but still
  counts toward the travel-time objective. If start ≥ finish-by the plan is
  **INFEASIBLE — no time**.
- **S and F are the same point.** The tour is a circuit back to the start, so the
  route list shows **S** (start) and **F** (finish) as endpoints around the pubs;
  the map's green **S** marker is unchanged. Stop numbering counts **pubs only**
  (S/F are endpoints, not stops).
- **Dropped pubs, explained.** The plan report lists every candidate the planner
  left out and why (collapsible, in the route card). Infeasible plans name the
  bound that broke: **mandatory-overflow** (the core alone exceeds the budget),
  **dinner window unmeetable**, or **no-time**.
- **No line until you plan.** The route polyline is withheld until you press
  **Plan tour** (markers still show), so an unpicked pool doesn't draw a bogus
  tour. The v0.3 blue selection lines are a separate feature, untouched.
- **Dinner, live.** The on-crawl pane badges the dinner stop with **D** and tells
  you late / too early / on track with the slack ("Dinner 20:30 — 15 min early",
  "8 min late", "on track, X to spare"), derived from the live timeline against
  the reservation window.
- **Navigate to the next stop.** The orange **Next stop** box gains a **📍
  Navigate** link — a `geo:` URI (latitude first) that hands your device's maps
  app the next stop's coordinates (Apple Maps / Google Maps). Omitted if the stop
  has no resolvable coordinates.
- **Migration.** Pre-OP saves load cleanly (`excludedIds` / `endTime` default;
  garbage → defaults, never crashes).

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

Open <http://localhost:8080> (any static server works — there is no build
step). The app needs no geolocation: since v0.4.11 there is no GPS at all —
"current location" on the crawl IS the current tour stop.

## Test

```bash
npm test           # node test/solver.test.mjs
```

Covers the haversine/circle math, clock helpers and the `geo:` Navigate-URI
builder; the open-TSP solver (nearest neighbour + 2-opt) against brute force;
the closed-circuit solver (depot pin, **dinner as a free node with a hard arrival
window**, asymmetric-matrix termination) against brute force; the **v0.4.2
orienteering `planTour`** (max-pub-count selection vs brute force, finish-by
budget ending at the last pub's departure, mandatory/excluded pools, dinner-window
rescue in both modes, dropped-pub reporting + INFEASIBLE reasons, least-travel
tie-break, midnight-wrap finish-by); matrix-based solving (Drive basis) incl.
null-cell handling; the dwell-inclusive windowed simulation (start dwell,
arrivals, slack, too-early/too-late infeasibility, midnight wrap, fallback legs,
`lastDepartMin`); OSRM response validation; the star-protection rule and
**pool exclusion for role-locked pubs (start/dinner leave the visitable pool;
removing the role returns it)**; dinner start/point/move/remove semantics; the
on-crawl `dinnerSlack` classifier; the v0.1→v0.2, v0.4, v0.4.1 and **v0.4.2**
state migrations; the km/mi distance formatting; and the **v0.4.12** round —
undrop-pin semantics, the visit-invariant route line (`routePubsAll`), and
the service worker's install retry / activate-claim (driven through stubbed
worker globals).

## How it works

| File | Role |
|---|---|
| `js/geo.js` | haversine distance, speed-based time estimates, formatting, clocks, circle→polygon, `geo:` navigate-URI builder |
| `js/route.js` | open-path TSP + closed-circuit solver (`solveCircuit`: depot pinned, dinner a free node constrained by a hard arrival window, true reversal gain on asymmetric matrices), **orienteering `planTour`** (greedy insertion + 2-opt selecting the max-pub-count subset within a finish-by budget), dwell-inclusive windowed forward simulation (`simulateRoute`: start dwell, dinner window, `lastDepartMin`), drop suggestions |
| `js/matrix.js` | OSRM Table API road-time matrix: validated, cached per pub-set in localStorage, crow fallback on any failure |
| `js/overpass.js` | Overpass API lookup of `amenity=pub/bar` inside a polygon (nodes + ways, with mirror fallback) |
| `js/store.js` | app state + localStorage persistence; `routeIds` is the source of truth; start point (with pub role), dinner reservation, star protection, **candidate-pool exclusion (`excludedIds`) + finish-by (`endTime`)**, v0.4.2 migration |
| `js/oncrawl.js` | live view model: next hop = head of the remaining route, alternatives, skip/visit, drop suggestion, display re-rooting, **dinner slack classifier** |
| `js/map.js` | Leaflet wiring: drawing, markers (S/D specials), circuit line, selection lines + labels |
| `js/app.js` | UI wiring for the two screens |
| `sw.js` | app-shell offline cache (tiles/Overpass/OSRM deliberately not cached) |

Solve bases: **Crow** = straight-line NN+2-opt (always available, offline).
**Drive** = one OSRM Table call per node-set (cached; re-solves and reloads
cost zero calls), solved on road times so the order can genuinely differ. Any
OSRM failure falls back to Crow with a visible hint — planning never blocks on
the network. Starred (★) pubs are "must visits": protected from removal until
un-starred, red on the map.

On the crawl, the boxes are always visible: **Route** (progress, remaining
distance/time + basis note), **Current location** (green — the CURRENT TOUR
STOP: the open stay, else the last logged stay, else the start stop),
**Selected location** (blue — tap a pub on the map or pick one in the
**Route from here** dropdown inside the orange **Next stop** box, which also
holds the alternatives). The selected point gets a blue ring and lines to the
next stop (bright) and alternatives (duller), labelled with their stats when
zoomed in; it can be removed from the route (starred protected). Pubs already
in the route can be removed from the Find-pubs dropdown too. Every travel
stat states its basis: "straight-line crow estimates" or "OSRM driving
times". With Drive, a leg between two route stops uses the cached OSRM road
matrix; any leg the matrix cannot answer stays straight-line, computed at
driving speed, labelled as such. The **km ⇄ mi** toggle (beside Plan tour) is
persisted; minutes are always minutes.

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
- Pairwise-rating screen (phase 2) is not built yet.