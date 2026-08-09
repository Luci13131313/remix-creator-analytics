# Remix Creator Analytics

A self-hosted, Remix-branded analytics dashboard for [Remix](https://remix.gg)
game creators. **Bring your own API key**, run one command, and see every live
game's scores, players, leaderboards, activity and trends in one panel.

Zero dependencies — just Node 22.13+ (uses the built-in `node:sqlite`). Your API
key never leaves your machine, and your score data is cached in a local,
git-ignored SQLite DB so refreshes are **incremental** (only new scores).

```bash
git clone <this-repo> && cd remix-creator-analytics
node server.mjs
# open http://localhost:8787 → paste your API key → done
```

## Features

- **Overview** — **true total plays** (Remix's own metrics, the same figure your
  remix.gg profile shows), total **play time**, **completion rate**, unique
  players (de-duped across all your games), 24h / 7d activity, most-played game.
- **Plays by platform** — where your plays come from (web / iOS / Android /
  Telegram / Farcaster / World…), across all games and per game.
- **Trending games** — the "Top games" panel has a **24h / 7d / 30d / All-time**
  filter, so you can see which of your games are hot *right now*, not just
  lifetime totals (the rolling windows drop games with no plays in that period).
- **Charts** — plays-per-day trend, activity by hour-of-day, top games bar,
  players-vs-plays comparison.
- **Per-game drill-down** — daily plays, play time, completion rate, platform
  split, score distribution histogram, hourly activity, top-20 leaderboard with
  avatars, and the most recent plays.
- **First play** — the earliest recorded-score date (the API exposes no
  `publishedAt` / launch date), with the game record's `createdAt` in the tooltip.
- **Most active players** — a leaderboard of who *plays* the most (recorded
  plays, not score), both across all your games and per-game in the drill-down.
  Click any player to open their card: every game they've played, with their
  play count, best-score rank (e.g. `#5 / 4082`), best score and an **estimated
  play time** per game (recorded plays × that game's average play length —
  Remix reports playtime per game only, never per player, so it's marked `≈`).
- **Incremental sync** — every score and metric is cached in a local SQLite DB
  (`analytics.db`, git-ignored), so refreshes only re-read the days since the
  last sync (see *How it works* for the day-window scheme the current API
  forces). The store is built to stay small: each score row is **all integers** — games
  and players are referenced by a compact serial id (not their 36-char UUID / long
  handle), and timestamps are integer epoch-ms (not ISO text). Names + avatars
  live once per user in a separate table. In practice this is **~70 % smaller**
  than the naive layout. Run `npm run compact` anytime to VACUUM and reclaim free
  space (older databases are migrated to this leaner layout automatically on first
  launch).
- **Optional avatars** — pass `--no-avatars` to skip storing profile-picture URLs
  entirely (usernames only), shrinking the `users` table for people who don't need
  the pictures. The UI just falls back to a blank avatar.
- **Two modes** — a live auto-refreshing server, or a static self-contained
  `snapshot.html` you can share (no key inside).

## Your key stays private

This is the whole point. The dashboard is split so the key is **never** exposed:

- You paste the key into the **onboarding screen**, which `POST`s it to your
  **local** server (`localhost`) — never to us, never to any third party.
- The server keeps the key in memory and, **only if you leave the checkbox
  ticked**, writes it to a local, **git-ignored `.env`** file (as
  `REMIX_API_KEY=…`). It is never written to `localStorage` or the browser.
- The browser only ever receives **aggregated stats** from `/api/data` — the
  key is never sent back to the page and never appears in `snapshot.html`.
- Don't want to type it into a UI at all? Put `REMIX_API_KEY=sk_live_…` in a
  `.env` file next to the server and just start it — onboarding is skipped.

> Treat your `sk_live_...` key like a password — it can create and modify your
> games. Never paste it into a website you don't control, and never commit it.

## Usage

### Live server (recommended)
```bash
node server.mjs                 # 30-day first backfill, refresh every 5 min, port 8787
node server.mjs --fast          # 7-day first backfill (much faster to get going)
node server.mjs --no-avatars    # usernames only, smaller DB
node server.mjs --port 9000 --interval 120
```
Open the URL, paste your key once, and the panel auto-builds. Tick
**auto-refresh** for 30s polling or hit **↻** to refresh on demand.

### Static snapshot (shareable, no key inside)
```bash
# put your key in .remix-key (or export REMIX_API_KEY=...), then:
node build-snapshot.mjs                # 30-day first backfill
node build-snapshot.mjs --fast         # 7-day first backfill
node build-snapshot.mjs --no-avatars   # usernames only, smaller DB
```
Produces `snapshot.html` (data baked in, **no key**) — double-click to open or
send to a teammate. Also writes `data.json` (raw aggregate).

### Where the key is read from
In priority order: `REMIX_API_KEY` env var → local `.env` file → legacy
`.remix-key` file → the onboarding screen (server mode). Get a key at
**<https://remix.gg/api>**.

## How it works

Built on the Remix creator API (`https://remix.gg/api/v1`, bearer auth):

| Endpoint | Used for |
|----------|----------|
| `GET /games` | your games + `createdAt` |
| `GET /games/:id/scores` | **true play metrics** — `plays`, `qualified_plays`, `completed_plays`, `total_seconds` and a per-platform split, for any `start_date`/`end_date` window |
| `GET /games/:id/leaderboard` | ranked entries — one per player (their best), **capped at 100**, same date filters |

Those three are the entire analytics surface (probed empirically — there is no
reachable OpenAPI document). Notably **absent**: likes, favourites, comments,
ratings, remix counts, shares, revenue/purchases, retention.

Games returned by `/games` **without a live version are treated as drafts** and
excluded from the counts and lists.

### Two sources, two kinds of number

The dashboard deliberately keeps both apart:

- **Counts** — plays, play time, completion, platform split — come from the
  metrics endpoint. They are exact and uncapped, and the all-time play count is
  the same figure remix.gg shows on your profile.
- **People** — player names, leaderboards, rankings, per-player history — can
  only come from the leaderboard feed, and that is capped at 100 entries per
  query. On a day when a game had more than 100 distinct players, the names are
  that day's top 100 while the count stays complete.

Leaderboards, ranks and per-player stats are all derived locally from stored
rows; the metrics are stored alongside them and never mixed in.

### How the sync works around the 100-entry cap

The API used to serve a raw, cursor-paged feed of *every* score at
`GET /games/:id/scores`. That feed is gone: `/scores` now returns aggregate
metrics, and per-player rows live on `/leaderboard`, which caps at 100 entries
and ignores `cursor` / `offset` / `page`. There is no way to read past the cap.

What it does honour is `start_date` / `end_date` (UTC day granularity), so the
sync samples in **day windows** — one request per game per day, plus one
all-time request to keep the top scores fresh. A single day is usually well
under 100 entries, so a day window returns nearly every player who scored that
day. Busy games do exceed it, and those days are truncated to the top 100.

Daily metrics work the same way and for the same reason — the endpoint has no
bulk/series form (`group_by`, `interval`, `granularity` are all silently
ignored), so a daily chart costs one request per game per day. Those are filled
**progressively**: each refresh tops up the newest missing days (45 per game by
default) and later refreshes reach further back, so the charts deepen over the
first hour or so rather than blocking the first load. A day already stored is
never re-fetched; only the last two, which are still accruing, are refreshed.
Days not yet filled fall back to the score-derived series, and the dashboard
banner says how many are outstanding.

The API rate-limits and exposes no rate-limit headers to pace against. The
ceiling also depends on how long you sustain it — a short burst manages ~4.5
requests/s, held up over minutes it is far less — so a fixed delay either fails
half the games or crawls. The client instead **tunes its own pacing**: it widens
the gap sharply on a 429 and eases back after a run of clean responses. A game
that still fails is skipped and retried next refresh rather than sinking the
whole run.

> **Play counts are exact.** They include plays that never reached game-over,
> which no score record ever captures. The smaller "score records" figure — kept
> in the CSV export and behind the Total plays card — is how many plays left a
> leaderboard entry, and it is the ceiling on how much *per-player* detail this
> tool can show.

## Files
| File | Role |
|------|------|
| `db.mjs` | local SQLite store (`node:sqlite`) — raw scores + aggregation queries |
| `lib.mjs` | API client + incremental sync into the DB |
| `server.mjs` | live server + onboarding (`/`, `/api/status`, `/api/key`, `/api/data`, `/api/refresh`) |
| `build-snapshot.mjs` | fetch → bake `snapshot.html` |
| `dashboard.html` | UI (Remix-branded; data source: `/api/data` live, or inlined for snapshot) |

## License

MIT — see [LICENSE](./LICENSE). Not affiliated with or endorsed by Remix;
"Remix" branding/colors belong to Remix and are used here for a creator tool.
