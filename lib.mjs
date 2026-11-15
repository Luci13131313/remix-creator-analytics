// Remix creator analytics — data layer.
// Syncs every live game's recorded scores from the Remix v1 API into a local
// SQLite DB (incrementally — only days we haven't already read), then aggregates
// from the DB into the object the dashboard/snapshot render from.
// The API key stays here (server-side only) and is NEVER written into output HTML.
// See syncGame for how the sync works now that the API's raw score feed is gone.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  upsertGame, getSyncState, setSyncState, insertScores, aggregate,
  setStoreAvatars, checkpoint, resetSyncState, getMeta, setMeta,
  upsertGameMetrics, upsertDailyMetrics, storedMetricDays, metricsCoverage,
  metricsFillState, markMissingGames,
} from "./db.mjs";

// Bump when the sync algorithm changes in a way that requires re-pulling data
// already cached by an older version. "2" = the fix for the score-ordered feed
// (the old time-based early-stop under-counted; force one full re-backfill).
// "3" = the API retired the raw score feed; we now sample the leaderboard in day
// windows instead (see syncGame). Clearing the watermarks makes the next run
// re-walk the recent window under the new scheme. Stored rows are never dropped.
const SYNC_ALGO = "3";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = "https://remix.gg/api/v1";
const ENV_FILE = join(HERE, ".env");

function readEnvFile() {
  if (!existsSync(ENV_FILE)) return null;
  const m = readFileSync(ENV_FILE, "utf8").match(/^\s*REMIX_API_KEY\s*=\s*(.+?)\s*$/m);
  return m ? m[1].replace(/^["']|["']$/g, "").trim() : null;
}

// Key resolution order: process env -> .env file -> legacy .remix-key -> repo .mcp.json.
export function readKey() {
  if (process.env.REMIX_API_KEY) return process.env.REMIX_API_KEY.trim();
  const fromEnv = readEnvFile();
  if (fromEnv) return fromEnv;
  const local = join(HERE, ".remix-key");
  if (existsSync(local)) {
    const k = readFileSync(local, "utf8").trim();
    if (k) return k;
  }
  const mcp = join(HERE, "..", "..", ".mcp.json");
  if (existsSync(mcp)) {
    const j = JSON.parse(readFileSync(mcp, "utf8"));
    const k = j?.mcpServers?.["remix-mcp"]?.env?.REMIX_API_KEY;
    if (k) return k.trim();
  }
  throw new Error("No Remix API key found (env REMIX_API_KEY, .env, .remix-key, or .mcp.json).");
}

// Persist the key to a local, git-ignored .env (preserving any other vars).
// This is the ONLY place the key is written — never to the browser/localStorage.
export function saveKeyToEnv(key) {
  let lines = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8").split(/\r?\n/) : [];
  let found = false;
  lines = lines.map((l) =>
    /^\s*REMIX_API_KEY\s*=/.test(l) ? ((found = true), `REMIX_API_KEY=${key}`) : l
  );
  if (!found) lines.push(`REMIX_API_KEY=${key}`);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  writeFileSync(ENV_FILE, lines.join("\n") + "\n");
  return ENV_FILE;
}

// The leaderboard endpoint hard-caps at 100 entries and ignores cursor/offset/page.
const PAGE = 100;
// First run (or after a watermark reset): how many days back to walk, one day at
// a time. Bounded because there is no way to page further back than the API's
// own retention anyway.
const BACKFILL_DAYS = 30;
const BACKFILL_DAYS_FAST = 7;
const DAY_MS = 86400000;
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10); // UTC, API granularity

// Daily true-play metrics cost one request per game per day — the API has no
// bulk/series form (group_by, interval, granularity are all silently ignored).
// So each run fills at most this many missing days per game, newest first, and
// later runs continue where it left off. A past day never changes, so once a day
// is stored it is never re-fetched; only the last two days are refreshed.
const METRIC_DAYS_PER_RUN = 45;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Global adaptive request throttle. Syncing by day window trades a few big
// paged requests for many small ones, which runs straight into the API's rate
// limiter. The API sends no rate-limit headers, and the ceiling measures
// differently depending on how long you sustain it (a short burst manages ~4.5
// requests/s; held up over minutes, much less), so a fixed gap is guesswork:
// too fast and half the games fail, too slow and a backfill crawls.
//
// Instead the gap tunes itself — widen hard on a 429, ease back gently while
// requests are landing. Spacing request STARTS serialises pacing across the
// whole worker pool.
const GAP_MIN_MS = 250;
const GAP_MAX_MS = 3000;
const GAP_START_MS = 350;
let gapMs = GAP_START_MS;
let okStreak = 0;
let gate = Promise.resolve();

function throttle() {
  const wait = gate.then(() => sleep(gapMs));
  gate = wait;
  return wait;
}
function slowDown() {
  okStreak = 0;
  gapMs = Math.min(GAP_MAX_MS, Math.round(gapMs * 1.6));
}
function speedUp() {
  // Only after a solid run of successes, and only a little at a time.
  if (++okStreak < 25) return;
  okStreak = 0;
  gapMs = Math.max(GAP_MIN_MS, Math.round(gapMs * 0.85));
}

// GET with adaptive throttling + backoff. Retry-After is honoured when present,
// else exponential: 2s, 4s, 8s, 16s, 32s, 60s… A long backfill is worth more
// retries than a foreground call — a game dropped here costs a whole run.
async function api(path, key, { retries = 7 } = {}) {
  for (let attempt = 0; ; attempt++) {
    await throttle();
    const res = await fetch(BASE + path, {
      headers: { Authorization: "Bearer " + key },
    });
    if (res.ok) { speedUp(); return res.json(); }
    const retryable = res.status === 429 || res.status >= 500;
    if (res.status === 429) slowDown();
    if (!retryable || attempt >= retries) {
      throw new Error(`GET ${path} -> HTTP ${res.status}`);
    }
    const after = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0
      ? after * 1000
      : Math.min(60000, 2000 * 2 ** attempt));
  }
}

// Current pacing, for progress reporting.
export const paceMs = () => gapMs;

// Sync one game's recorded scores into the DB.
//
// IMPORTANT — the Remix v1 API no longer exposes a raw, paginated score feed.
// What used to be `GET /games/:id/scores` (a cursor-paged list of every score)
// is now an aggregate-metrics endpoint, and the per-player rows moved to
// `GET /games/:id/leaderboard`, which:
//   * returns ONE entry per player (their best score + when they set it),
//   * hard-caps at 100 entries, and
//   * ignores cursor / offset / page — there is no way to read past the cap.
// It does honour `start_date` / `end_date` (UTC day granularity), and that is
// the lever we have left. So instead of paging, we sample in day windows:
//   * one query per day since our watermark — a single day is almost always
//     well under the 100 cap, so a day window returns essentially every player
//     who scored that day, and
//   * one all-time query, which keeps the hall-of-fame top scores fresh even
//     when they were set before the window we walk.
// OR IGNORE on (game_no, user_no, ts) dedups the overlap between the two.
//
// Consequence, and why `fully_synced` is now always 0: this captures each
// player's BEST score per day, not their every play. Stored counts are a floor,
// so the dashboard keeps showing its "count capped, true total higher" marker.
// Rows collected by older versions from the old feed stay exactly as they are.
async function syncGame(game, key, { backfillDays }) {
  const gid = game.id;
  // Store/refresh the game record (map API's appImageUrl -> icon).
  upsertGame({
    id: gid,
    name: game.name,
    icon: game.appImageUrl || null,
    createdAt: game.createdAt || null,
    liveVersionId: game.liveVersionId || null,
  });

  const { lastSyncedAt } = getSyncState(gid); // epoch ms, or null on a first run
  const now = Date.now();
  // Re-walk from one day BEFORE the watermark day, bounded by backfillDays so a
  // first run doesn't fan out unboundedly. The extra day covers a run that
  // crosses UTC midnight: a score achieved late yesterday but submitted after
  // that run finished would otherwise fall just outside the next run's window.
  const floor = now - backfillDays * DAY_MS;
  const from = lastSyncedAt ? Math.max(lastSyncedAt - DAY_MS, floor) : floor;

  // null = the all-time board; each string = that single UTC day.
  const windows = [null];
  for (let t = Date.parse(dayStr(from)); t <= Date.parse(dayStr(now)); t += DAY_MS) {
    windows.push(dayStr(t));
  }

  let newMax = lastSyncedAt; // highest ts (epoch ms) we end up with
  let added = 0;
  let truncated = false;     // a window that came back full is hiding players

  for (const day of windows) {
    let p = `/games/${gid}/leaderboard?limit=${PAGE}`;
    if (day) p += `&start_date=${day}&end_date=${day}`;
    const d = await api(p, key);
    const entries = d.leaderboard || [];
    if (entries.length >= PAGE) truncated = true;

    const batch = [];
    for (const s of entries) {
      const ts = Date.parse(s.achieved_at); // ISO text -> epoch ms
      if (!Number.isFinite(ts)) continue;
      const u = s.user || {};
      batch.push({
        game_id: gid,
        user_id: u.id || u.username || "?",
        username: u.username ?? null,
        pfp: u.pfp ?? null,
        score: s.score ?? 0,
        ts,
      });
      if (!newMax || ts > newMax) newMax = ts;
    }
    added += insertScores(batch);
  }

  // The watermark is WHEN THIS WALK STARTED, not the newest score seen: we have
  // now read every day through `now`, so the next run only needs to pick up from
  // here. (Anchoring it to the newest score instead means a game with no recent
  // plays re-walks its whole empty window on every single refresh, forever.)
  // Never "fully synced" any more — see the note above. The flag is what drives
  // the dashboard's "+" marker, and a floor is exactly what we now have.
  setSyncState(gid, Math.max(now, newMax || 0), false);
  return { gid, added, fullySynced: false, truncated, windows: windows.length };
}

// --- True play metrics ---------------------------------------------------
// `GET /games/:id/scores` is now an aggregate-metrics endpoint. Unlike the
// leaderboard it has no 100-entry cap, so it is the only way to get real play
// counts: plays, qualified_plays, completed_plays, total_seconds, and a
// per-platform split. Its only filters are start_date / end_date.

const metricsOf = (d) => ({
  plays: d?.metrics?.plays ?? 0,
  qualified: d?.metrics?.qualified_plays ?? 0,
  completed: d?.metrics?.completed_plays ?? 0,
  seconds: d?.metrics?.total_seconds ?? 0,
});

// One game's all-time totals + platform split. A single request.
async function syncGameTotals(game, key) {
  const d = await api(`/games/${game.id}/scores`, key);
  upsertGameMetrics(game.id, {
    ...metricsOf(d),
    platforms: (d.platforms || []).map((p) => ({
      platform: p.platform,
      plays: p.plays ?? 0,
      qualified: p.qualified_plays ?? 0,
      completed: p.completed_plays ?? 0,
      seconds: p.total_seconds ?? 0,
    })),
  });
  return metricsOf(d);
}

// Fill in this game's per-day metrics, newest day first, up to `perRun` days.
// Days already stored are skipped (a past day's numbers don't change), except
// the last two, which are still accruing and get refreshed every run.
async function syncMetricDays(game, key, { perRun }) {
  const gid = game.id;
  const now = Date.now();
  const have = storedMetricDays(gid);
  const createdMs = game.createdAt ? Date.parse(game.createdAt) : NaN;
  const start = Date.parse(dayStr(Number.isFinite(createdMs) ? createdMs : now - BACKFILL_DAYS * DAY_MS));
  const today = Date.parse(dayStr(now));

  // Today and yesterday are still accruing, so they're re-read every run. They
  // must NOT come out of the per-run budget: with a small budget they would eat
  // it entirely and the backfill would never advance past them.
  const refreshing = [];
  for (const day of [dayStr(today), dayStr(today - DAY_MS)]) {
    if (have.has(day)) refreshing.push(day);
  }
  // Once the stored days sum to (nearly) the all-time total, the history is
  // complete back to its oldest stored day. For a game older than the API's
  // metrics pipeline (launched 2026-06-01) that happens the moment its catch-up
  // bucket day lands — every day before it reads 0, so walking on to the game's
  // creation day would burn hundreds of requests fetching nothing. So a
  // complete game stops walking at its oldest stored day — but it must still
  // fill every newer day it's missing. (It used to skip the walk entirely,
  // which meant a big game's new days were never stored until they added up
  // to 1% of its lifetime plays: hundreds of plays missing from the daily
  // charts and the 24h/7d/14d windows.)
  const { sum, total } = metricsFillState(gid);
  const complete = total > 0 && sum >= total * 0.99;
  const oldest = [...have].sort()[0];
  const floor = complete && oldest ? Date.parse(oldest) : start;
  const fresh = [];
  for (let t = today; t >= floor; t -= DAY_MS) {
    const day = dayStr(t);
    if (have.has(day)) continue;
    fresh.push(day);
    if (fresh.length >= perRun) break;
  }
  const wanted = [...refreshing, ...fresh];

  for (const day of wanted) {
    const d = await api(`/games/${gid}/scores?start_date=${day}&end_date=${day}`, key);
    upsertDailyMetrics(gid, day, metricsOf(d));
  }

  // How many days of this game's history are still unfilled, for progress.
  // A complete game counts only gaps above its floor: its pre-pipeline days
  // were never (and will never be) fetched — they don't exist to fetch.
  const after = new Set(have);
  for (const day of wanted) after.add(day);
  let remaining = 0;
  for (let t = today; t >= floor; t -= DAY_MS) if (!after.has(dayStr(t))) remaining++;

  return { filled: fresh.length, refreshed: refreshing.length, remaining };
}

// Validate a key by hitting /games. Returns { ok, count } or { ok:false, error }.
export async function validateKey(key) {
  try {
    const d = await api("/games", key);
    return { ok: true, count: (d.games || []).length };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// Simple promise pool so we don't hammer the API with all games at once.
async function pool(items, size, worker) {
  const out = new Array(items.length);
  let i = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return out;
}

// Incrementally sync all live games into the DB. opts.full=true (default) walks
// a 30-day window on a first run; --fast (full=false) settles for 7 days.
// opts.days overrides that explicitly.
// opts.avatars=false skips storing avatar URLs (usernames only, smaller DB).
export async function sync(opts = {}) {
  // Concurrency is deliberately modest: a day-window sync is many small requests
  // rather than a few big paged ones, and the API rate-limits on request count.
  const {
    full = true, concurrency = 3, onProgress, avatars = true,
    metrics = true, metricDaysPerRun = METRIC_DAYS_PER_RUN,
  } = opts;
  setStoreAvatars(avatars);
  const key = opts.key || readKey();
  const { games } = await api("/games", key);
  const backfillDays = Number(opts.days) || (full ? BACKFILL_DAYS : BACKFILL_DAYS_FAST);

  // One-time heal: an older sync early-stopped on the score-ordered feed and
  // missed scores. Clear every game's watermark so this run re-backfills fully;
  // subsequent runs use the correct date-window incremental.
  if (getMeta("sync_algo") !== SYNC_ALGO) {
    resetSyncState();
    setMeta("sync_algo", SYNC_ALGO);
  }

  // Keep every game record current (so a game that gets unpublished flips to
  // draft), but only pull scores for — and count — actually-published games.
  // The API flags a draft as a missing liveVersionId.
  for (const g of games) {
    upsertGame({
      id: g.id, name: g.name, icon: g.appImageUrl || null,
      createdAt: g.createdAt || null, liveVersionId: g.liveVersionId || null,
    });
  }
  // A game deleted on Remix just disappears from the response — flip anything
  // we hold that isn't in it to draft so it leaves the dashboard too.
  markMissingGames(games.map((g) => g.id));
  const live = games.filter((g) => g.liveVersionId);

  // Phase 1 — all-time metrics for every game. One request each, so it finishes
  // in seconds, and it makes the headline numbers exact straight away even when
  // the day-by-day fill in phase 2 has a long backlog to work through.
  if (metrics) {
    await pool(live, concurrency, async (g) => {
      try { await syncGameTotals(g, key); }
      catch { /* not fatal — phase 2 records the failure */ }
    });
  }

  let done = 0;
  let addedTotal = 0;
  let daysFilled = 0;
  let daysLeft = 0;
  const failed = [];
  await pool(live, concurrency, async (g) => {
    // One game's failure must not sink the refresh. A rate-limit burst that
    // outlasts the retries used to throw here and discard every other game's
    // work, leaving the dashboard with no data at all; now we record it, keep
    // that game's watermark untouched (so the next run retries its days) and
    // carry on with the rest.
    let r;
    try {
      r = await syncGame(g, key, { backfillDays });
      addedTotal += r.added;
      if (metrics) {
        const m = await syncMetricDays(g, key, { perRun: metricDaysPerRun });
        r.metricDays = m;
        daysFilled += m.filled;
        daysLeft += m.remaining;
      }
    } catch (e) {
      r = { gid: g.id, added: 0, error: String(e.message || e) };
      failed.push({ id: g.id, name: g.name, error: r.error });
    }
    done++;
    if (onProgress) onProgress(done, live.length, r);
  });

  checkpoint(); // keep the WAL from ballooning between full compactions
  return {
    games: live.length,
    drafts: games.length - live.length,
    added: addedTotal,
    failed,
    metricDaysFilled: daysFilled,
    metricDaysLeft: daysLeft,
    coverage: metricsCoverage(),
  };
}

// Sync (network) then aggregate (from the DB) into the dashboard payload.
// Kept named fetchAll so server.mjs / build-snapshot.mjs need no changes.
export async function fetchAll(opts = {}) {
  const s = await sync(opts);
  const data = aggregate({ generatedAt: new Date().toISOString() });
  data.full = opts.full !== false;
  // Games this run couldn't reach (rate limit, transient 5xx). Their stored rows
  // are still aggregated — the list just says which ones may be a refresh stale.
  data.syncFailed = s.failed || [];
  // Days of daily-metric history still to fetch. Non-zero means the charts are
  // still filling in backwards; the dashboard says so rather than pretending.
  data.metricDaysLeft = s.metricDaysLeft || 0;
  return data;
}
