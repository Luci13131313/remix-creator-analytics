# Changelog

## 2.2.0 — 2026-11-25

- **Top 100 in the game modal.** "Top players" and "Most active" each get a
  "Show more · top 100" toggle (games with 20 or fewer players show no
  button). The server now ships up to 100 rows per list but still bakes
  player cards only for the first 20, so the payload grows ~1 MB instead of
  multiplying; rows past 20 build their card on demand via `/api/player`
  (in an offline snapshot they open a summary card).
- **fix: an empty orange banner sat above the cards.** The sync-health
  banner's `display:flex` beat the `hidden` attribute, so it showed with no
  error to report. It now appears only when a sync actually fails.

## 2.1.1 — 2026-11-15

- **fix: recent days were undercounted for older games.** Once a game's
  stored days summed to 99% of its lifetime plays, the metrics sync skipped
  it entirely, so its new days were never stored until they added up to 1%
  of its lifetime total: hundreds of plays on a big game. The daily charts
  and the 24h/7d/14d windows ran low (Nov 14 showed 626 plays where Remix
  Studio shows 692). A complete game now only stops walking *back* past its
  oldest stored day and still fills every newer day it's missing. Gaps from
  before the fix self-heal over the next few syncs.

## 2.1.0 — 2026-11-12

- **14-day window.** Remix pays creator rewards on the last 14 days of
  performance, so Top games gets a 14D range, the overview gets a
  "Plays · 14d" card (vs the previous 14 days) and every game modal shows
  "Plays 14d".
- **Launch dates.** The API no longer exposes a publish date (`createdAt` is
  the Studio project date and can predate launch by months), so the games
  table's "First play" column becomes a sortable **Launched** column: the
  first day the game was played, from the score feed or the daily metrics,
  whichever is earlier. Score-less games now get a real date instead of the
  record-creation fallback; `~` marks an approximate one. The game modal
  shows "launched … (Nd live)" and the CSV column is renamed to match.
- **Sync-health banner.** A failing sync used to leave a normal-looking
  dashboard that silently stopped updating. The server now reports when the
  last error happened, whether the key was rejected (401/403), and the last
  successful sync (persisted across restarts); the dashboard polls it and
  shows a warning, or a red banner for a dead key.
- **Jam winners panel (optional).** `/api/jam` serves a local
  `jam-data.json` (not in the repo); when present, the dashboard shows a jam
  leaderboard with per-creator records and jam badges on game modals. Without
  the file the feature stays hidden.
- **fix:** long unbroken player names (wallet addresses) pushed the game
  modal's player lists past its edge; they now truncate with an ellipsis.

## 2.0.3 — 2026-09-15

- **honesty: per-player counts are now labelled "recorded scores", not
  "plays".** Since the API change the leaderboard keeps only each player's
  daily best, so a player's count reads closer to *days active* than raw
  plays — on a brand-new game the "most active" numbers max out around the
  game's age in days no matter how much it's been played (e.g. 103 true plays
  by 32 players, yet nobody above 3). The API has no per-player play counts
  to fix this with; the labels, tooltips and banner now say exactly what the
  numbers are instead of implying plays.

## 2.0.2 — 2026-08-25

- **fix: sorting the games table by Plays was visibly wrong.** The column
  displays true plays but sorted by the hidden score-record count, so rows
  landed out of order wherever the two figures diverge. It now sorts what it
  shows.
- **fix: a game deleted on Remix stayed on the dashboard forever.** Deleted
  games just vanish from `/games`; their last known "live" record in the local
  DB now gets flipped to draft on the next refresh (scores and metrics are
  kept locally as history). An empty API response is treated as a hiccup, not
  a mass deletion.
- **fix:** player cards showed a bare internal number instead of the game name
  for games that are no longer live.

## 2.0.1 — 2026-08-09

- **fix: single-day mega-spike in the daily charts.** Remix's daily metrics
  only exist since their pipeline launched (2026-06-01): for older games the
  API lumps every earlier play into one giant catch-up bucket on the first
  tracked day and reports fake zeros for the days before it. Daily charts now
  drop everything up to the first reliable day and fall back to score-derived
  history there — the pre-June curve is back, the busiest-day callout is real
  again, and genuinely viral days (which score data corroborates) are kept.
- **fix: bars rendered as empty tracks.** The lime fills in Top games, Most
  active players and the platform lists are `<span>`s — width/height never
  apply to inline elements, so the bars have been invisible all along. Now
  `display:block`. (Pre-existing bug, spotted thanks to a screenshot.)
- **fix: metric backfill stops at the pipeline epoch** once a game's stored
  days account for its all-time total, instead of walking back to the game's
  creation day fetching zeros — saves thousands of requests on a first sync.
- **ui:** proper spacing between the platform panel and the players panel; the
  banner now states the date Remix's daily metrics begin.

## 2.0.0 — 2026-08-09

### Why you must update

Remix changed their creator API, and **v1.x can no longer sync at all** — it
dies on the first refresh with `d.scores is not iterable`:

- `GET /games/:id/scores` is no longer a score feed. It now returns **aggregate
  play metrics**: `plays`, `qualified_plays`, `completed_plays`,
  `total_seconds`, and a per-platform split.
- Per-player rows moved to `GET /games/:id/leaderboard`, which returns **one
  entry per player** (their best score), is **hard-capped at 100 entries**, and
  ignores every pagination parameter. Only `start_date`/`end_date` filters work.

The silver lining: the new metrics endpoint reports **every** play — including
plays that never reached game-over, which the old score feed never saw. Your
play counts will **go up** after updating (ours went from 341.7K recorded
scores to 376.6K true plays), and they now match the figure remix.gg shows on
your profile.

### Upgrading

```bash
git pull
node server.mjs
```

Nothing else. Your existing `analytics.db` is kept — all previously collected
history stays, new tables are added automatically. The first refresh re-walks
the last 30 days of leaderboards (a few minutes), then progressively backfills
daily metric history in the background (~45 days per game per refresh; the
banner shows how many days are left). The panel opens immediately from your
stored data while that runs.

**Requires Node 22.13+** (the built-in `node:sqlite`). This was always true
since the SQLite storage landed, but `package.json` wrongly said `>=18` — now
fixed.

### New

- **True play counts** — headline numbers come from Remix's own metrics and
  match your remix.gg profile. Score-derived counts are demoted to
  "score records" (visible in tooltips, the plays modal, and the CSV).
- **Play time** — total hours played and average seconds per play, overall and
  per game.
- **Completion rate** — how many plays reached game-over, overall and per game.
- **Plays by platform** — web / iOS / Android / Telegram / Farcaster / World…
  as a panel, in each game's drill-down, and in the new "Plays · the full
  picture" modal (click the Total plays card).
- **Estimated player play time** — player cards show `≈` time per game and in
  total, estimated as recorded plays × that game's average play length (the API
  has no per-player time, so it's clearly labelled an estimate).
- **Daily true-play charts** — the trend, sparklines and per-game daily charts
  plot real plays for every day the backfill has reached, falling back to score
  counts for older days (the banner says how much is left).
- **Instant open** — the server answers from the local DB immediately and syncs
  in the background ("⟳ syncing…" in the header), instead of blocking the panel
  on the first network refresh.
- **Adaptive rate-limit pacing** — the API rate-limits aggressively and sends
  no rate-limit headers; the sync now tunes its own request spacing (widens on
  429, eases back on success) and one failing game no longer aborts the whole
  refresh — it's skipped and retried next round.

### Changed / breaking

- **CSV export columns changed**: `Plays` is now true plays; new columns
  `Score records`, `Completed plays`, `Play time (hours)`.
- **"capped" pills and `+` suffixes are gone** wherever true metrics exist —
  the count is exact, so there is nothing to hedge.
- **Player-name lists are explicitly top-100-per-day.** The API cap means that
  on a day a game had more than 100 distinct players, the *names* are that
  day's top 100 while the *counts* stay complete. The banner explains this
  honestly instead of the old "true total higher" hedge.
- `--fast` now means a 7-day first backfill (was: a page cap on the old feed).

### Still not possible (API limits, not ours)

- Per-player playtime (only per-game aggregates exist — hence the estimate).
- Reading past the 100-entry leaderboard cap.
- Likes, favourites, comments, ratings, remix counts, shares, revenue,
  retention — no endpoint exposes them.
