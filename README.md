# TMA Leaks

Anonymous post board. Text and images, no accounts. One Vercel project —
frontend and backend deploy together, no Render, no GitHub Pages.

## What's here

```
tma-leaks/
├── public/            Static frontend (served directly by Vercel's CDN)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── config.js        <- API_BASE_URL (empty = same origin, see below)
├── server.js           Express API (deploys as a single Vercel Function)
├── db.js               Postgres (Neon) setup + queries
├── moderation.js        text filter + Sightengine image check
└── .env.example          copy to .env for local dev
```

Same-origin by default: the frontend calls `/api/...` on whatever domain it's
served from, so frontend and backend share one URL once deployed — no CORS
config to maintain, no two-URLs-to-keep-in-sync.

Images live in Vercel Blob and the database is Postgres (Neon), not local
files — Vercel Functions have a read-only filesystem (only `/tmp`, and it
doesn't persist between requests), so anything that needs to survive between
requests has to live outside the function itself. See "Deploy to Vercel" below.

## How the safety stuff works (read this before you launch)

You asked for "post anything," so this is intentionally light-touch, but it's not
zero-moderation — a fully open anonymous image board is how you end up hosting
something illegal without meaning to. Here's what's actually in place, and what's still on you:

- **Text filter** (`moderation.js`): blocks phone numbers, emails, social handles, and
  a starter list of blocked terms (empty by default — add your own words to
  `BLOCKED_TERMS`). It does **not** block real names or general harassment — see
  "Still on you" below.
- **Images**: every upload is sent to Sightengine's nudity model (`checkImage()` in
  `moderation.js`) *before* anything is saved; flagged images are rejected outright.
  Approved images are then re-encoded and stripped of EXIF/GPS metadata (so posters
  don't accidentally leak their own location), capped at 4MB, resized.
  **Image uploads are disabled until you set `SIGHTENGINE_API_USER` /
  `SIGHTENGINE_API_SECRET`** — see "Set up image moderation" below. This fails
  *closed* on purpose: a missing key means uploads don't work, not that moderation
  is silently skipped. Images are uploaded from the server, not straight from the
  browser, specifically so this check always runs before anything is public.
- **Reports**: one per IP per post, auto-hides at the threshold (`REPORT_HIDE_THRESHOLD`
  in `.env`, default 3). Hidden posts stay in the database so you can review and
  permanently delete or restore them from the admin panel.
- **Admin access**: `GET/POST/DELETE /api/admin/...` routes require an `x-admin-key`
  header matching `ADMIN_KEY` in your `.env`. There's no UI for this yet — see
  "Checking reports" below for a quick way to use it without building one.
- **Rate limiting**: 5 posts per IP per 10 minutes, to stop flooding. This needs
  `trust proxy` set correctly to work at all behind Vercel — already handled in
  `server.js`, just flagging it so it doesn't look like unexplained magic.

### Set up image moderation (required — image posting won't work without this)

1. Create a free account at [sightengine.com](https://sightengine.com) — 2,000 checks/month
   on the free tier, no credit card needed to start.
2. Grab your API user + API secret from the dashboard.
3. Add them to `.env` (locally) and to your Vercel project's environment variables:
   ```
   SIGHTENGINE_API_USER=your-api-user
   SIGHTENGINE_API_SECRET=your-api-secret
   ```
4. (Optional) Tune `NUDITY_THRESHOLD` in `.env` — 0 to 1, lower is stricter. Defaults to 0.5.

Text-only posts work with none of this configured. Posts with an image attached
will get a "not accepted yet" error until the keys are set.

### Still on you

A few things no starter kit fully solves — worth sitting with before you share the link:

- **Sightengine is general adult-content detection, not a CSAM-specific tool.**
  For an anonymous image board — especially one tied to a real-world community —
  it's worth also layering in [Thorn's Safer](https://safer.io): purpose-built
  CSAM hash-matching, explicitly designed for "any platform with an upload button,"
  and positioned as a quick API integration. It complements the Sightengine check,
  it doesn't replace it. Say the word if you want help wiring it in once you have access.
- **The text filter doesn't stop someone posting a real person's name** alongside
  whatever they want said about them — it only blocks phone numbers, emails, and
  handles. That's a product decision, not just a code one: is full, permanent
  anonymity (no accounts, ever, for anyone) actually what you want here?
- **Report-based takedown removes content after it's been seen, not before.**
  Whatever gets posted is live the moment it's submitted; by the time 3 reports
  roll in, anyone who loaded the feed has already seen it — and possibly
  screenshotted it. Automated checks reduce how often that happens; they don't
  make it a non-issue. Checking the admin panel often (not just when reports come
  in) matters more than any default in this repo.

## 1. Deploy to Vercel (frontend + backend together)

Express deploys to Vercel with zero config as long as it exports the app or calls
`app.listen()` — `server.js` does both — and static assets in `public/**` are
served by Vercel's CDN automatically. So this is one deploy, one project, no
`vercel.json` needed.

1. Push this whole `tma-leaks` folder to a GitHub repo.
2. Go to [vercel.com/new](https://vercel.com/new) → import your repo. Leave
   **Root Directory** as the repo root (don't point it at a subfolder).
3. Add a Postgres database: Project → **Storage** → **Marketplace** → **Neon** →
   install. This automatically injects `DATABASE_URL` — you don't set it by hand.
4. Add a Blob store: Project → **Storage** → **Create Database** → **Blob** →
   create, and **choose Public access** when prompted (Vercel's create dialog
   defaults to Private now, and this setting is locked in permanently once the
   store exists — no changing it later). This app needs public: uploaded images
   are meant to show up directly in the feed via a plain image URL, and that
   only works with public blobs. Creating it automatically injects
   `BLOB_READ_WRITE_TOKEN`.
5. Add the remaining environment variables (Project → Settings → Environment Variables):
   - `ADMIN_KEY` = a long random string (this is your admin password — keep it secret)
   - `IP_SALT` = another random string
   - `REPORT_HIDE_THRESHOLD` = `3` (or whatever you want)
   - `SIGHTENGINE_API_USER` / `SIGHTENGINE_API_SECRET` — see "Set up image moderation" above
6. Deploy. Vercel gives you one URL, e.g. `https://tma-leaks.vercel.app` — the
   site and the API both live there (`/` for the board, `/api/...` for the API).
   `public/config.js` already defaults `API_BASE_URL` to same-origin, so there's
   nothing to edit for this to work.

**Why Postgres + Blob instead of the SQLite file this started with**: Vercel
Functions have a read-only filesystem (only `/tmp` is writable, and it doesn't
persist between requests), so a local `.db` file and locally-saved images would
get silently wiped constantly. Neon (Postgres) and Vercel Blob are both real,
persistent, external stores, so this holds up for actual use, not just messing around.

**Image size note**: uploads are capped at 4MB (`server.js`), a bit under Vercel's
hard 4.5MB request-body limit for Functions, so a valid image never gets rejected
by Vercel itself before your code even sees it.

## 2. Checking reports / moderating (no UI yet)

Until you want an actual admin dashboard page, you can hit the admin API directly.
In a terminal:

```bash
# List all posts (including hidden ones) with report counts
curl https://tma-leaks.vercel.app/api/admin/posts \
  -H "x-admin-key: YOUR_ADMIN_KEY"

# Permanently delete a post by id
curl -X DELETE https://tma-leaks.vercel.app/api/admin/posts/POST_ID \
  -H "x-admin-key: YOUR_ADMIN_KEY"

# Restore a post that got auto-hidden by mistake
curl -X POST https://tma-leaks.vercel.app/api/admin/posts/POST_ID/unhide \
  -H "x-admin-key: YOUR_ADMIN_KEY"
```

Say the word if you'd like a proper password-protected admin page instead of curl commands —
it's a quick add.

## 3. Running it locally first (recommended before deploying)

Local dev needs a real (free) Postgres and Blob store, since the app talks to
both directly rather than using local files. Easiest path: deploy once (steps
above), then pull those values down:

```bash
npm install -g vercel        # if you don't have the CLI yet
vercel link                  # connect this folder to your Vercel project
vercel env pull .env         # writes DATABASE_URL + BLOB_READ_WRITE_TOKEN into .env
```

Then open `.env` and fill in the rest (`ADMIN_KEY`, `IP_SALT`,
`SIGHTENGINE_API_USER`/`SECRET`) the same as before. From here you have two options:

```bash
# Option A -- closest to how it actually runs on Vercel
vercel dev              # serves public/ AND the API together on one local port

# Option B -- no Vercel CLI needed
npm install
npm start                # runs on http://localhost:3001, serves public/ too
```

(If you'd rather not deploy first: create a free project at
[neon.com](https://neon.com) and a Blob store at
[vercel.com/dashboard/stores](https://vercel.com/dashboard/stores) directly, and
copy their connection strings into `.env` by hand.)
