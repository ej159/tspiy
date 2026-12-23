# TSPIY × Google Places — setup guide (Google Cloud + Cloudflare Worker)

**What you're building:** your PWA (https://ej159.github.io/tspiy/) will call a small
Cloudflare Worker, and the Worker calls Google Places. Your Google API key lives only
inside the Worker as an encrypted secret — it never appears in the website's code, so
nobody can steal it from your page.

**What it costs (verified against Google's pricing page, 23 Dec 2026):**

- Each pub lookup = **1 Google "Text Search (New)" call**. A 15-pub crawl = 15 calls.
- Free tier: **1,000 of these calls every month, free**. TSPIY's expected usage (~15–450/month)
  is far below that → **expected cost: $0.00/month**.
- If you ever exceed 1,000/month: **$35.00 per 1,000 calls** (= $0.035 per pub).
- ⚠️ **Correction to what you may have been told ("~$25/1,000"):** the free tier figure
  (1,000/month) is right, but the current price for this SKU is **$35/1,000, not $25**.
  ($25/1,000 belongs to a different product — Place Details Enterprise + Atmosphere.)
  This does **not** change anything you sign up for; it only means the quoted price was
  stale, and at your scale the difference is $0 either way.
- **Attribution heads-up for the app round:** when the PWA shows a pub's rating, Google's
  current rules require a visible **"Google Maps"** attribution (logo or styled text) next
  to it — the old "Powered by Google" wording is superseded for new apps. Details in
  NOTES.md §5. Also: don't store ratings in your repo/data files — fetch them live
  (only place IDs may be stored long-term).

You'll need: a card (for Google billing — you won't be charged at this usage), ~30
minutes, and the `worker.js` file from this folder.

---

## Part A — Google Cloud (the API key + your money safeguards)

1. Go to **https://console.cloud.google.com** and sign in with the Google account you
   want to own this. Accept any terms prompts.

2. Create the project: in the top bar click the project picker (next to the Google Cloud
   logo) → **New Project** → Project name: `tspiy` → **Create**. Wait a few seconds, then
   confirm the top bar shows `tspiy`.

3. Enable the API: left menu → **APIs & Services** → **Library** → search
   `Places API (New)` → click the result whose name includes **(New)** → **Enable**.
   (Ignore any plain "Places API" result — that's the legacy one, which new projects
   can't enable anyway.)

4. Create billing: left menu → **Billing** (or visit https://console.cloud.google.com/billing)
   → if it offers to "link" or "create" a billing account, do so, assign it to the `tspiy`
   project, and follow the prompts to add a card. **A card is required, but you are only
   charged for usage beyond the free tier — which at TSPIY's scale is never. Expect $0.00/month.**

5. Set a budget alert (an email tripwire — see step 8 for the actual hard stop):
   Billing → **Budgets & alerts** (left menu, under Billing) → **Create budget** →
   choose **Spend budget** → Budget amount: `10` (USD) → Next → under alert thresholds
   tick **50%**, **90%**, **100%** → enter your email address → **Create budget**.
   Note: budgets only *email you*; they do not stop spending on their own.

6. Create the API key: left menu → **APIs & Services** → **Credentials** →
   **+ CREATE CREDENTIALS** → **API key**. A popup shows the key (starts with `AIza`).
   **Copy it now** into a private note — you'll paste it into Cloudflare in Part B, step 5.
   (Don't email it or paste it anywhere public.)

7. Restrict the key (so a leaked copy can't be used for anything else): on the
   Credentials page click the key's name to open it →
   - **Application restrictions:** choose **None**. (This key is called *server-side* by
     your Worker, not from a browser — a website-referrer restriction would break it, and
     referrer restrictions simply don't apply to server-side calls.)
   - **API restrictions:** choose **Restrict key** → in the filter box type `Places` →
     tick **Places API (New)** only → **Save**.

8. Set a hard daily quota (defence-in-depth — the real ceiling on runaway spend):
   left menu → **APIs & Services** → **Quotas & System Limits** (or type "quotas" in the
   top search bar) → in the filter box type `Places` → look for the Places API (New)
   quota covering **Text Search** → open it → set the **daily** limit to `200` →
   **Submit request**. 200/day is far above your ~15–45/month usage but caps any runaway
   script at ~$7/month worst case. *If you can't find a Places quota on that page, skip
   this step — steps 5 and 7 still protect you; tell me and we'll revisit.*

---

## Part B — Cloudflare (the Worker that holds the key)

1. Go to **https://dash.cloudflare.com/sign-up** and create a free account (email +
   password; no card needed).

2. Create the Worker: left menu → **Workers & Pages** (may sit under "Compute") →
   **Create** → **Create Worker** → Name: `tspiy-places` → **Deploy**. You'll get a
   temporary "Hello World" worker.

3. Create the rate-limit storage: left menu → **Storage & Databases** → **KV** →
   create a namespace named `tspiy-rl` → confirm. (This is where the Worker counts calls
   per day. Free tier: 100,000 reads + 1,000 writes per day — plenty.)

4. Connect the KV storage to the Worker: back in **Workers & Pages** → click
   `tspiy-places` → **Settings** tab → **Bindings** section → **Add** → choose
   **KV namespace** → Variable name: `RATE_KV` → KV namespace: `tspiy-rl` → **Save/Deploy**.

5. Add your Google key as an **encrypted secret**: still in the Worker's **Settings** tab →
   **Variables and Secrets** section → **Add** → **Type: Secret** (NOT plain-text
   variable — Secret values are encrypted and hidden after saving) → Variable name:
   `GOOGLE_PLACES_API_KEY` → Value: paste the `AIza…` key from Part A step 6 →
   **Save/Deploy**.

6. Install the Worker code: on the Worker's page click **Edit code** (this opens the
   online Quick Edit editor) → select all the existing code and delete it → paste the
   **entire contents of `worker.js`** from this folder → **Deploy**.

7. Copy your Worker URL: go back to the Worker's overview page — the URL looks like
   `https://tspiy-places.<your-subdomain>.workers.dev`. Copy it; you'll use it in Part C
   and later in the PWA's settings. (Keep it private-ish: it's not a secret password, but
   anyone with it can spend your *capped* quota — the caps in A5/A7/A8 and the Worker's
   own per-IP limit are what make that safe-ish.)

---

## Part C — Test it

1. Open a terminal and run this (replace the URL with yours):

```bash
curl -sS -X POST 'https://tspiy-places.YOUR-SUBDOMAIN.workers.dev' \
  -H 'Content-Type: application/json' \
  -d '{"name":"The Falcon","lat":51.5225,"lon":-0.0789}'
```

2. **A good response** looks like this (HTTP 200):

```json
{
  "found": true,
  "candidates": [
    {
      "placeId": "ChIJxxxxxxxxxxxxxxxxxxx",
      "name": "The Falcon",
      "address": "324 ... , London",
      "rating": 4.3,
      "userRatingsTotal": 1234,
      "businessStatus": "OPERATIONAL",
      "mapsUrl": "https://maps.google.com/?cid=..."
    }
  ]
}
```

   `found: true` means at least one candidate came back within 2 km of the coordinates.
   `businessStatus` will be `OPERATIONAL`, `CLOSED_TEMPORARILY` or `CLOSED_PERMANENTLY`
   (match on the substring in the app, in case of wording changes).

3. **Garbage-in test** (should cost nothing — the Worker rejects it before calling Google):

```bash
curl -sS -X POST 'https://tspiy-places.YOUR-SUBDOMAIN.workers.dev' \
  -H 'Content-Type: application/json' \
  -d '{"name":"X","lat":999,"lon":0}'
```

   Expected: `{"error":"lat out of range"}` with HTTP 400.

4. **Rate-limit test** (optional): the Worker allows 60 calls/day per IP. Send the test
   call 61+ times in a day and the last ones return
   `{"error":"daily call limit reached, try again tomorrow"}` (HTTP 429). The counter
   resets at midnight UTC.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `{"error":"worker not configured: missing GOOGLE_PLACES_API_KEY secret"}` | Part B step 5 — the secret wasn't added (or was added as a plain variable, or you forgot to Deploy after adding it). |
| `{"error":"worker not configured: missing RATE_KV binding"}` | Part B step 4 — the KV binding is missing or named something other than `RATE_KV`. |
| `{"error":"google error 403"}` / `REQUEST_DENIED` | Key restrictions: the key's API restriction must include **Places API (New)** (Part A step 7). Changes take ~1 minute to propagate. |
| `{"error":"google error 400"}` | Usually a malformed request — check the JSON you sent; also confirm Places API (New) is *enabled* on the project (Part A step 3). |
| `found: false` or empty `candidates` | The pub name/coords didn't match anything nearby. Try adding the town to the name (`"The Falcon, Finsbury"`) or pass `"address"`. |
| 429 on every call | You've hit the 60/day per-IP cap from this device — wait until midnight UTC, or I can raise the cap in `worker.js` (`DAILY_CAP_PER_IP`). |

## After setup — for the app-side round

1. Point the PWA's pub-lookup code at your Worker URL (POST JSON, same shape as the curl test).
2. Add the **"Google Maps" attribution** next to any displayed rating (NOTES.md §5 has the
   exact styling rules — text "Google Maps", Roboto/sans-serif 400, grey #5E5E5E,
   `translate="no"`, near the rating, visually separated).
3. Fetch ratings live per session; persist only `placeId`s (Google's caching rules —
   NOTES.md §5).
4. Bump the `CACHE` version in `sw.js` per the project rule when the app changes.