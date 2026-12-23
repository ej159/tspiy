# Research notes — Google Places for TSPIY

All Google pages below were fetched live on **23 Dec 2026**. Cloudflare facts via the
current Cloudflare docs (context7 mirror). Prices are USD.

---

## 1. Recommended endpoint: Places API (New) → Text Search, ONE call per pub

**Legacy is a dead end for new projects.** The legacy overview page states:
*"As of October 2026, Places API (Legacy) can no longer be enabled for new Google Cloud
projects. Existing projects remain fully supported."* The user is creating a NEW project,
so only **Places API (New)** is available. (Source: `places/web-service/overview-legacy`.)

**Text Search (New)** — `POST https://places.googleapis.com/v1/places:searchText` — is the
right single endpoint:

- Takes a free-text query (pub name, optionally + address) plus `locationBias`
  (circle: center lat/lon + radius, max 50,000 m) — exactly "match a pub by name +
  approximate location".
- Returns up to 20 results per page (`pageSize` 1–20; max 60 across pages) as `Place`
  objects, selected by an `X-Goog-FieldMask` header (no default fields; omitting it is an error).
- Can return **everything needed in one call**: `places.id`, `places.displayName`,
  `places.formattedAddress`, `places.businessStatus`, `places.rating`,
  `places.userRatingCount`, `places.googleMapsUri` (+ `places.location` for distance checks).

**Why not the alternatives:**

| Option | Verdict |
|---|---|
| Place Details (New) | Needs a place_id first → 2 calls per pub (Text Search + Details) = double the calls and no extra data we need. Only useful later if we want to re-fetch a known pub's details (Place Details Enterprise = 1,000 free/mo, then $20/1,000). |
| Nearby Search (New) | Categorical queries only — "does not support text input" (per Google's own migration table), so it cannot search "The Falcon" by name. |
| Legacy Text Search / Place Details | Cannot be enabled on new projects (Oct 2026). Done. |

**Field mask the Worker uses:**

```
places.id,places.displayName,places.formattedAddress,places.businessStatus,places.rating,places.userRatingCount,places.googleMapsUri,places.location
```

(Spaces are not allowed in the mask. Do NOT add `places.reviews`/`reviewSummary` — those
jump the call to the Enterprise **+ Atmosphere** SKU, $40/1,000.)

---

## 2. Pricing — verified 23 Dec 2026 (⚠️ the "$25/1,000" assumption is WRONG)

From `developers.google.com/maps/billing-and-pricing/pricing` (Places API (New) table):

| SKU | Free/month | Then (per 1,000, ≤100k) | What it covers |
|---|---|---|---|
| Text Search **Essentials (IDs Only)** | **Unlimited** | $0 | `places.id` only (plus `name` resource-name, `attributions`, `consumerAlert`, moved-place fields) |
| Text Search **Pro** | **5,000** | **$32.00** | + `businessStatus`, `displayName`, `formattedAddress`, `googleMapsUri`, `location`, `types`, photo IDs … |
| Text Search **Enterprise** | **1,000** | **$35.00** | + `rating`, `userRatingCount`, `priceLevel`, `websiteUri`, opening hours, phone numbers |
| Text Search **Enterprise + Atmosphere** | 1,000 | $40.00 | + `reviews`, `reviewSummary`, AI summaries, attributes |
| Place Details Enterprise (for reference) | 1,000 | $20.00 | rating/count via a second call |

**Field→SKU rule** (verified on the "Place Data Fields (New)" page): a request is billed at
the tier of its most expensive requested field. `rating` and `userRatingCount` are
**Enterprise** fields, so our one-call-per-pub mask bills as **Text Search Enterprise**.

### Verdict on "1,000 calls/month free, then ~$25/1,000 (Enterprise SKU)"

- **Free tier: CORRECT.** Enterprise SKUs do get a 1,000-calls/month free cap.
- **Price: WRONG.** Text Search (New) Enterprise is **$35.00 per 1,000**, not $25.
  ($25/1,000 exists only for *Place Details Enterprise + Atmosphere* and *Navigation
  Request* — different products.) Volume tiers beyond 100k: $28 → $21 → $10.50 → $2.63.
- **What changes for the user:** nothing about the sign-up (still a billing account, still
  Enterprise-tier usage because ratings are required). Only the quoted per-call price was
  stale — and at TSPIY's scale the difference is irrelevant (below).

### Cost per pub / per crawl

- 1 Text Search call per pub → **15-pub crawl = 15 calls**.
- 15 ≪ 1,000 free/month → **$0.00 per crawl, $0.00/month expected**. You could crawl
  ~66 full 15-pub routes per month for free.
- Worst case if the free tier were ever exhausted: **$0.035 per pub** ($35/1,000).
- Aside: the pricing page now advertises a no-billing **Maps Demo Key** (daily limits,
  covers Places API (New)) — usable for casual prototyping, but the real key + billing
  account is the production path and is what the setup guide covers.

---

## 3. business_status — AVAILABLE from Text Search (New) ✓

- `places.businessStatus` is a **Pro-tier** field, requestable from Text Search (New)
  (confirmed in both the Text Search field list and the data-fields table).
- Observed wire values in Google's own doc examples (New API): `CLOSED_PERMANENTLY`,
  `FUTURE_OPENING` — i.e. **unprefixed** in the New API (the Legacy API used
  `BUSINESS_STATUS_OPERATIONAL` etc.). The full set: operational / closed temporarily /
  closed permanently / future opening / unspecified.
- **App-side advice:** match case-insensitively on `includes("CLOSED_PERMANENTLY")`;
  treat missing/unknown status as "assume open". (The Worker passes the raw string through.)
- Bonus (not needed now): Place Details (New) also returns `movedPlace`/`movedPlaceId`
  for relocated businesses.

## 4. Google Maps URL — RETURNED by the API ✓

- `places.googleMapsUri` (Pro tier) gives a ready-made Maps URL per place — the Worker
  maps it straight to `mapsUrl`. No construction from place_id needed.
- (Fallback if ever missing: `https://www.google.com/maps/place/?q=place_id:<placeId>` —
  a known pattern but NOT re-verified this round; prefer `googleMapsUri`.)

## 5. Attribution — "Powered by Google" is OUTDATED → use "Google Maps"

Current policy (`places/web-service/policies`, fetched 23 Dec 2026):

- Displaying Google Maps Content (our case: rating, rating count, business status,
  name/address from the API) **requires Google Maps attribution**.
- The docs now say: attribution should be the **Google Maps logo** whenever possible;
  where space is limited, the **text "Google Maps"** is acceptable. Older apps that use
  "Google"/"Powered by Google" may keep it *for now*, but **new implementations must use
  "Google Maps"** — TSPIY is a new implementation, so plan for "Google Maps".
  ⚠️ Flag this for the app-side round: the brief assumed "Powered by Google"; that wording
  is superseded.
- Text rules: don't change capitalisation, don't wrap, don't localise, add
  `translate="no"`; Roboto or the product's existing sans-serif, weight 400, colour
  white / `#1F1F1F` / `#5E5E5E`, 12–16sp, ≥4.5:1 contrast.
- Logo rules: unmodified, aspect ratio kept, 16–19dp height, clear space, accessible
  label "Google Maps". (Asset zip linked from the policies page.)
- Placement: near the content (top/bottom/side, same visual container); visually
  distinguish Google content (border/background/whitespace); never hide/obscure it.
- We do NOT show reviews or photos, so the heavy UGC rules (author attribution,
  `flagContentUri` reporting, ordering notices) don't apply. A "how results are ranked"
  notice is *recommended*, not required.
- Linking each pub to its `googleMapsUri` satisfies the "direct access to source content
  on Google Maps" requirement.

**Caching rules that bind the app round** (same policies page):

- **Place IDs: exempt** — may be stored indefinitely (e.g. cached in the pub list).
- **Lat/lon: cache ≤ 30 consecutive days**, then delete.
- **Ratings, names, addresses, reviews: do NOT pre-fetch, persist, or bake into the
  repo/JSON fixtures.** Fetch live per crawl session and display; store only the place ID.

---

## 6. Cloudflare facts (verified via current Cloudflare docs)

- **KV, Free plan:** 100,000 reads/day, **1,000 writes/day** (distinct keys), max
  1 write/sec per key, 1 GB storage, key ≤512 B. Daily limits reset 00:00 UTC; exceeded
  operations fail with an error.
- **Workers, Free plan:** 100,000 requests/day — far above TSPIY's needs.
- **Secrets:** Workers & Pages → select Worker → Settings → **Variables and Secrets** →
  Add → type **Secret** (value hidden after saving; never visible in the dashboard again).
- **Cost-guard design (in worker.js):** per-IP daily counter in KV (`rl:<ip>:<UTC-date>`),
  hard cap `DAILY_CAP_PER_IP = 60`, 48 h TTL on keys.
  - **Stops:** casual abuse — anyone who finds the public Worker URL and runs a script
    from one IP/computer gets 60 paid Google calls/day, then 429s. Also stops a stuck
    client loop from one device.
  - **Fails OPEN** on KV read/write errors (availability first).
  - **Residual risk (documented, accepted):** a distributed attacker rotating >1,000 IPs/day
    exhausts the free KV write budget and degrades the counter; non-browser clients can
    call the Worker without any Origin header (CORS only binds browsers). **Backstops:**
    the Google key is API-restricted to Places API (New), carries a lowered daily quota
    (guide step A8), and the billing budget emails alerts — the hard money ceiling.

---

## Sources (all fetched 23 Dec 2026)

1. https://developers.google.com/maps/billing-and-pricing/pricing — all SKU prices/free caps
2. https://developers.google.com/maps/documentation/places/web-service/overview — "(New) is the current version"
3. https://developers.google.com/maps/documentation/places/web-service/overview-legacy — legacy un-enableable for new projects as of Oct 2026; Text Search (New) replaces legacy Text Search & Find Place; Nearby Search (New) has no text input
4. https://developers.google.com/maps/documentation/places/web-service/text-search — request format, field-mask→SKU lists, locationBias, pageSize, textQuery caveats
5. https://developers.google.com/maps/documentation/places/web-service/data-fields — per-field SKU table (rating/userRatingCount = Enterprise; businessStatus/displayName/formattedAddress/googleMapsUri = Pro)
6. https://developers.google.com/maps/documentation/places/web-service/place-details — businessStatus values, movedPlace, rating/userRatingCount billing notes
7. https://developers.google.com/maps/documentation/places/web-service/policies — attribution ("Google Maps"), caching/storage restrictions
8. https://developers.cloudflare.com/kv/platform/pricing/ + /kv/platform/limits/ — KV free-tier numbers
9. https://developers.cloudflare.com/workers/configuration/secrets/ + /workers/configuration/environment-variables/ — secret setup flow