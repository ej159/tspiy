# TSPIY — agent guidance

Bar-crawl planning PWA: vanilla ES modules, no build step. See README.md for running and testing.

## Project rules
- Leaflet 1.9.4 from the pinned CDN; no new dependencies, no frameworks, no bundler.
- Bump the `CACHE` version in `sw.js` on EVERY shell change (index.html, css, js, sw). The browser needs a double-reload to pick it up.
- Overpass mirrors: query `ovp.dresel.systems` and `overpass.atownsend.org.uk` FIRST (the maintainer's IP is banned on overpass-api.de); fall back only after both fail.
- Drive matrix: OSRM Table API, coordinates are lon,lat; validate responses (reject null/zero/garbage — the server can return code Ok with all-zero durations); hard cap 100 coords → fall back to crow with a hint. The OSRM foot profile is FAKE (byte-identical to driving) — never use it for walking.
- Tests: `node --test test/` — all must pass before committing.
- Commit on `main` when verified (solo-commit history). A commit only lands after tests pass and the browser checklist is green.

## Harness limits (verified, don't rediscover these)
- Synthetic browser events CANNOT fire Leaflet marker clicks/drags, and geolocation is denied in automated tabs. Verify tap-driven features by code/geometry review or the manual-position workaround — and say so explicitly; never claim "browser-verified" for something synthetic events couldn't prove.
- The service worker caches the app shell: after a shell change, reload twice.

## Delegation & verification protocol
- A subagent that ends with "completed without a text response" (no report) is a FAILURE, not a success — it means the model step never ran (observed twice; both times it raced an opencode server restart). Check `git status` / `git log`, then relaunch it fresh on the settled server.
- Never close a strand of work on a subagent's claims alone: confirm with one command first (git log, test run).
- The lead verifies every commit personally before reporting it as done.