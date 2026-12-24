# TSPIY — agent guidance

Bar-crawl planning PWA: vanilla ES modules, no build step. See README.md for running and testing.

## Project rules
- Leaflet 1.9.4 from the pinned CDN; no new dependencies, no frameworks, no bundler.
- d3@7.9.2 from the pinned CDN is the ONE exception (user-authorised 2026-12-24): permitted for the Rank tab's ranking graph only (js/app.js drawRankChart). The no-dependency rule stands for everything else.
- Bump the `CACHE` version in `sw.js` on EVERY shell change (index.html, css, js, sw). The browser needs a double-reload to pick it up.
- Overpass mirrors: query `ovp.dresel.systems` and `overpass.atownsend.org.uk` FIRST (the maintainer's IP is banned on overpass-api.de); fall back only after both fail.
- Drive matrix: OSRM Table API, coordinates are lon,lat; validate responses (reject null/zero/garbage — the server can return code Ok with all-zero durations); hard cap 100 coords → fall back to crow with a hint. The OSRM foot profile is FAKE (byte-identical to driving) — never use it for walking.
- Tests: `node test/solver.test.mjs` (or `npm test`) — all must pass before committing. NOTE: the directory form `node --test test/` is BROKEN on Node v25 here — it fails with MODULE_NOT_FOUND even when the suite passes.
- Commit on `main` when verified (solo-commit history). A commit only lands after tests pass and the browser checklist is green.
- EVERY version is tagged (user rule): on each release bump the `version` in `package.json`, commit, then `git tag -a vX.Y.Z` on the release commit. (v0.2.0 is tagged at 1054a87.)

## Harness limits (verified, don't rediscover these)
- Synthetic browser events CANNOT fire Leaflet marker clicks/drags, and geolocation is denied in automated tabs. Verify tap-driven features by code/geometry review or the manual-position workaround — and say so explicitly; never claim "browser-verified" for something synthetic events couldn't prove.
- The service worker caches the app shell: after a shell change, reload twice.

## Delegation & verification protocol
- A subagent that ends with "completed without a text response" (no report) is a FAILURE, not a success. Two observed modes (2026-12-14): (a) the model step produced nothing at all — zero assistant messages; that launch raced an opencode server restart; (b) on a settled server, the model emitted one opening line ("Let me read all the key files.") and ended the turn without executing any tool call. Cure: check `git status` / `git log` first, then send the child a "continue" follow-up; if it dies again, relaunch it fresh.
- Never close a strand of work on a subagent's claims alone: confirm with one command first (git log, test run).
- The lead verifies every commit personally before reporting it as done.