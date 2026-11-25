// Local score database (SQLite via Node's built-in node:sqlite — zero deps).
// We persist every recorded score so syncs are INCREMENTAL: after the first
// full backfill, each refresh only pulls scores newer than what we already have.
// The DB is git-ignored and stays on your machine — same privacy stance as the
// API key. Raw rows live here; the dashboard renders aggregates derived from them.
//
// Storage layout (schema v2): built to stay small over hundreds of thousands of
// score rows. A score row is the hot table, so every column on it is an integer:
//   * game_no  — compact serial per game (score rows reference this, not a
//                36-char UUID that would otherwise repeat in the row AND its
//                indexes).
//   * user_no  — compact serial per player (Remix user ids average ~28 chars;
//                stored once in `users`, referenced by integer everywhere else).
//   * ts       — integer epoch-milliseconds, not 23-char ISO text.
// Player identity (username + avatar URL) lives once per user in `users`.
// Avatars are optional — `setStoreAvatars(false)` (the --no-avatars flag) keeps
// only usernames. Older databases are migrated to this layout automatically on
// first launch.

import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
// Overridable so tooling/tests can point at a copy without touching the real DB.
const DB_FILE = process.env.ANALYTICS_DB || join(HERE, "analytics.db");

const SCHEMA_VERSION = 2;
let db = null;

// When false, avatar URLs are never stored (usernames only) — smaller `users`
// table for people who don't care about the pretty pictures. Toggled by lib.mjs
// from the --no-avatars flag before the first sync.
let STORE_AVATARS = true;
export function setStoreAvatars(v) { STORE_AVATARS = !!v; }

export function openDb() {
  if (db) return db;
  db = new DatabaseSync(DB_FILE);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS games (
      id              TEXT PRIMARY KEY,
      game_no         INTEGER,          -- compact serial id used by score rows
      name            TEXT,
      icon            TEXT,
      created_at      TEXT,
      live_version_id TEXT,
      last_synced_at  INTEGER,          -- max ts (epoch ms) we've stored for this game
      fully_synced    INTEGER DEFAULT 0 -- 1 once we've walked the whole feed to the end at least once
    );
    -- Player identity, one row per user. user_no is a compact serial referenced
    -- by score rows instead of the long user_id string. It is STORED (not the
    -- bare rowid) so it survives VACUUM.
    CREATE TABLE IF NOT EXISTS users (
      user_id  TEXT PRIMARY KEY,
      user_no  INTEGER,
      username TEXT,
      pfp      TEXT
    );
    -- Fresh installs get the lean shape directly; older DBs are migrated below.
    -- Every column is an integer — keeps each row (and its indexes) tiny.
    CREATE TABLE IF NOT EXISTS scores (
      game_no INTEGER NOT NULL,
      user_no INTEGER NOT NULL,
      score   INTEGER,
      ts      INTEGER NOT NULL,   -- epoch milliseconds
      PRIMARY KEY (game_no, user_no, ts)
    );
    -- Only index we actually need: per-user lookups across games (drill-downs).
    -- WHERE/GROUP BY game_no is already served by the PRIMARY KEY's leading column.
    CREATE INDEX IF NOT EXISTS idx_scores_user ON scores(user_no);
    -- True play metrics, from the API's aggregate endpoint. Score rows can only
    -- ever be a floor (the leaderboard gives one best score per player per day,
    -- and a play that never reaches game-over records nothing at all) — these
    -- are the real counts. The all-time row is the number remix.gg displays.
    CREATE TABLE IF NOT EXISTS game_metrics (
      game_no    INTEGER PRIMARY KEY,
      plays      INTEGER,
      qualified  INTEGER,
      completed  INTEGER,
      seconds    INTEGER,
      platforms  TEXT,           -- JSON [{platform, plays, qualified, completed, seconds}]
      updated_at INTEGER
    );
    -- The same metrics sliced per UTC day, so charts can plot real plays rather
    -- than recorded scores. Filled progressively (the API has no bulk series
    -- endpoint — it is one request per game per day), so a day that isn't here
    -- yet falls back to the score-derived series in the dashboard.
    CREATE TABLE IF NOT EXISTS game_metrics_daily (
      game_no   INTEGER NOT NULL,
      day       TEXT NOT NULL,   -- 'YYYY-MM-DD' (UTC)
      plays     INTEGER,
      qualified INTEGER,
      completed INTEGER,
      seconds   INTEGER,
      PRIMARY KEY (game_no, day)
    );
    -- Small key/value store for tool-level markers (e.g. sync-algorithm version).
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  migrate(db);
  return db;
}

// Bring an older database up to the current schema. Guarded by shape checks so
// it's safe to re-run, and by PRAGMA user_version so it runs once:
//   v0 -> v1: username+pfp lived on every score row (+ redundant indexes).
//             We fold identity into `users` and drop the dead indexes.
//   v1 -> v2: 36-char UUID game_id + long user_id + 23-char ISO achieved_at on
//             every row. We swap them for integer game_no / user_no and store the
//             timestamp as integer epoch-ms. This is where the big win is.
// VACUUMs at the end to reclaim the freed space.
function migrate(d) {
  const ver = d.prepare("PRAGMA user_version").get().user_version;
  if (ver >= SCHEMA_VERSION) return;

  const scoreCols = () => d.prepare("PRAGMA table_info(scores)").all().map((c) => c.name);
  let changed = false;

  // --- v0 -> v1: dedupe player identity out of the score rows ---
  let cols = scoreCols();
  if (cols.includes("pfp") || cols.includes("username")) {
    console.log("[db] migrating identity out of score rows (v0->v1)…");
    d.prepare("BEGIN").run();
    try {
      d.exec(`
        INSERT OR IGNORE INTO users (user_id, username, pfp)
        SELECT user_id, username, pfp FROM (
          SELECT user_id, username, pfp, MAX(achieved_at) FROM scores GROUP BY user_id
        );
      `);
      d.exec("ALTER TABLE scores DROP COLUMN pfp;");
      d.exec("ALTER TABLE scores DROP COLUMN username;");
      d.prepare("COMMIT").run();
    } catch (e) {
      d.prepare("ROLLBACK").run();
      throw e;
    }
    changed = true;
  }
  d.exec("DROP INDEX IF EXISTS idx_scores_game;");
  d.exec("DROP INDEX IF EXISTS idx_scores_at;");

  // --- v1 -> v2: integer game_no / user_no + integer epoch-ms timestamps ---
  cols = scoreCols();
  if (cols.includes("achieved_at") || cols.includes("user_id")) {
    console.log("[db] migrating to v2 (integer game/user ids + epoch-ms timestamps)… one-time, may take a moment for large DBs.");
    d.prepare("BEGIN").run();
    try {
      // Ensure games has a compact serial game_no.
      const gcols = d.prepare("PRAGMA table_info(games)").all().map((x) => x.name);
      if (!gcols.includes("game_no")) d.exec("ALTER TABLE games ADD COLUMN game_no INTEGER;");
      d.exec(`
        UPDATE games SET game_no = (
          SELECT COUNT(*) FROM games g2 WHERE g2.rowid <= games.rowid
        ) WHERE game_no IS NULL;
      `);
      // Ensure every user referenced by a score exists in `users`, then give
      // each a stable compact serial user_no.
      d.exec("INSERT OR IGNORE INTO users (user_id) SELECT DISTINCT user_id FROM scores;");
      const ucols = d.prepare("PRAGMA table_info(users)").all().map((x) => x.name);
      if (!ucols.includes("user_no")) d.exec("ALTER TABLE users ADD COLUMN user_no INTEGER;");
      d.exec(`
        UPDATE users SET user_no = (
          SELECT COUNT(*) FROM users u2 WHERE u2.rowid <= users.rowid
        ) WHERE user_no IS NULL;
      `);
      d.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_no ON users(user_no);");
      // Rebuild scores into the all-integer shape.
      d.exec("ALTER TABLE scores RENAME TO scores_old;");
      d.exec(`
        CREATE TABLE scores (
          game_no INTEGER NOT NULL,
          user_no INTEGER NOT NULL,
          score   INTEGER,
          ts      INTEGER NOT NULL,
          PRIMARY KEY (game_no, user_no, ts)
        );
      `);
      d.exec(`
        INSERT OR IGNORE INTO scores (game_no, user_no, score, ts)
        SELECT g.game_no, u.user_no, o.score,
               CAST(strftime('%s', o.achieved_at) AS INTEGER) * 1000
                 + (CAST(strftime('%f', o.achieved_at) * 1000 AS INTEGER) % 1000)
        FROM scores_old o
        JOIN games g ON g.id = o.game_id
        JOIN users u ON u.user_id = o.user_id;
      `);
      d.exec("DROP TABLE scores_old;");
      // last_synced_at: ISO text -> epoch ms (same conversion).
      d.exec(`
        UPDATE games SET last_synced_at =
          CAST(strftime('%s', last_synced_at) AS INTEGER) * 1000
            + (CAST(strftime('%f', last_synced_at) * 1000 AS INTEGER) % 1000)
        WHERE last_synced_at IS NOT NULL AND last_synced_at LIKE '%T%';
      `);
      d.prepare("COMMIT").run();
    } catch (e) {
      d.prepare("ROLLBACK").run();
      throw e;
    }
    changed = true;
  }

  // Created here (not in openDb) because on an old DB the user_no column only
  // exists after the v1->v2 step above; on a fresh install this just runs once.
  d.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_no ON users(user_no);");
  d.exec("CREATE INDEX IF NOT EXISTS idx_scores_user ON scores(user_no);");
  d.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

  if (changed) {
    d.exec("VACUUM;"); // reclaim the space freed by the rebuild
    console.log("[db] migration complete — database compacted.");
  }
}

// Reclaim free pages and truncate the WAL. Safe to run anytime; handy after big
// syncs. Exposed for `npm run compact`.
export function compact() {
  const d = openDb();
  d.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  d.exec("VACUUM;");
}

// Cheap WAL reset — keeps the -wal file from ballooning between full compactions.
// Called after each sync. No VACUUM, so it's fast.
export function checkpoint() {
  openDb().exec("PRAGMA wal_checkpoint(TRUNCATE);");
}

// Strip stored avatar URLs from an existing DB (for people who enabled
// --no-avatars after already building one). Reclaims the freed space.
export function dropAvatars() {
  const d = openDb();
  d.exec("UPDATE users SET pfp = NULL WHERE pfp IS NOT NULL;");
  d.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  d.exec("VACUUM;");
}

// game_id (UUID) -> game_no (integer). game_no is assigned by upsertGame on first
// insert, so it always exists by the time we insert scores. Cached.
const gameNoCache = new Map();
function gameNo(gameId) {
  if (gameNoCache.has(gameId)) return gameNoCache.get(gameId);
  const row = openDb().prepare("SELECT game_no FROM games WHERE id = ?").get(gameId);
  const n = row ? row.game_no : null;
  if (n != null) gameNoCache.set(gameId, n);
  return n;
}

// Upsert a game record (preserve last_synced_at — it's owned by the sync loop).
// Assigns a compact serial game_no on first insert.
export function upsertGame(g) {
  openDb().prepare(`
    INSERT INTO games (id, game_no, name, icon, created_at, live_version_id)
    VALUES (?, (SELECT COALESCE(MAX(game_no), 0) + 1 FROM games), ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      icon = excluded.icon,
      created_at = excluded.created_at,
      live_version_id = excluded.live_version_id
  `).run(g.id, g.name ?? null, g.icon ?? null, g.createdAt ?? null, g.liveVersionId ?? null);
}

// Games deleted on Remix simply vanish from /games — nothing marks them
// deleted. Without this, a deleted game's last known record (often still
// "live") haunts the dashboard forever. Clearing live_version_id drops it from
// every count and list exactly like a draft; the game row, its scores and its
// metrics stay in the DB as history.
export function markMissingGames(presentIds) {
  // An empty list is an API hiccup, not a mass deletion — never act on it.
  if (!presentIds || !presentIds.length) return;
  const d = openDb();
  const ph = presentIds.map(() => "?").join(",");
  d.prepare(`UPDATE games SET live_version_id = NULL WHERE id NOT IN (${ph})`).run(...presentIds);
}

export function getSyncState(gameId) {
  const row = openDb()
    .prepare("SELECT last_synced_at, fully_synced FROM games WHERE id = ?")
    .get(gameId);
  // Coerce to Number: on databases migrated from the old TEXT column, SQLite's
  // column affinity can hand this back as a numeric string.
  return {
    lastSyncedAt: row && row.last_synced_at != null ? Number(row.last_synced_at) : null, // epoch ms or null
    fullySynced: row ? !!row.fully_synced : false,
  };
}

export function setSyncState(gameId, tsMs, fullySynced) {
  openDb()
    .prepare("UPDATE games SET last_synced_at = ?, fully_synced = ? WHERE id = ?")
    .run(tsMs ?? null, fullySynced ? 1 : 0, gameId);
}

// Force every game to re-backfill from scratch on the next sync (clears the
// incremental watermark). Used to heal data pulled by an older, buggy sync.
export function resetSyncState() {
  openDb().exec("UPDATE games SET last_synced_at = NULL, fully_synced = 0;");
}

// --- True play metrics (see the game_metrics tables above) ---

// Store a game's all-time metrics block, as returned by the API.
export function upsertGameMetrics(gameId, m) {
  const gno = gameNo(gameId);
  if (gno == null) return;
  openDb().prepare(`
    INSERT INTO game_metrics (game_no, plays, qualified, completed, seconds, platforms, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(game_no) DO UPDATE SET
      plays = excluded.plays, qualified = excluded.qualified,
      completed = excluded.completed, seconds = excluded.seconds,
      platforms = excluded.platforms, updated_at = excluded.updated_at
  `).run(gno, m.plays ?? 0, m.qualified ?? 0, m.completed ?? 0, m.seconds ?? 0,
         m.platforms ? JSON.stringify(m.platforms) : null, Date.now());
}

// Store one day's metrics for a game.
export function upsertDailyMetrics(gameId, day, m) {
  const gno = gameNo(gameId);
  if (gno == null) return;
  openDb().prepare(`
    INSERT INTO game_metrics_daily (game_no, day, plays, qualified, completed, seconds)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(game_no, day) DO UPDATE SET
      plays = excluded.plays, qualified = excluded.qualified,
      completed = excluded.completed, seconds = excluded.seconds
  `).run(gno, day, m.plays ?? 0, m.qualified ?? 0, m.completed ?? 0, m.seconds ?? 0);
}

// Which days we already hold for a game, so the sync can skip them.
export function storedMetricDays(gameId) {
  const gno = gameNo(gameId);
  if (gno == null) return new Set();
  return new Set(
    openDb().prepare("SELECT day FROM game_metrics_daily WHERE game_no = ?").all(gno).map((r) => r.day)
  );
}

// Whether a game's daily-metric history is effectively complete: the stored
// days already sum to (nearly) the all-time total. A pre-pipeline game hits
// this the moment its catch-up bucket day lands — walking further back would
// only fetch zeros for days the API never tracked.
export function metricsFillState(gameId) {
  const gno = gameNo(gameId);
  if (gno == null) return { sum: 0, total: 0 };
  const d = openDb();
  const sum = d.prepare("SELECT COALESCE(SUM(plays),0) s FROM game_metrics_daily WHERE game_no = ?").get(gno).s;
  const total = d.prepare("SELECT plays FROM game_metrics WHERE game_no = ?").get(gno)?.plays ?? 0;
  return { sum, total };
}

// How much of the daily-metric history is filled in, for progress reporting.
export function metricsCoverage() {
  const d = openDb();
  return {
    games: d.prepare("SELECT COUNT(*) n FROM game_metrics").get().n,
    days: d.prepare("SELECT COUNT(*) n FROM game_metrics_daily").get().n,
  };
}

export function getMeta(key) {
  const row = openDb().prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}
export function setMeta(key, value) {
  openDb()
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value);
}

// Bulk-insert score rows (OR IGNORE dedups on the composite key — safe to re-run
// across the sync boundary where two rows can share an exact ts). Rows carry a
// text game_id + user_id (mapped to game_no / user_no here) and integer ts.
// Player identity is upserted into `users` first (assigning a stable user_no),
// keeping the latest non-null name/avatar — avatars skipped when STORE_AVATARS is
// off. Returns how many score rows were actually new.
export function insertScores(rows) {
  if (!rows.length) return 0;
  const d = openDb();
  const uStmt = d.prepare(`
    INSERT INTO users (user_id, user_no, username, pfp)
    VALUES (?, (SELECT COALESCE(MAX(user_no), 0) + 1 FROM users), ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username = COALESCE(excluded.username, users.username),
      pfp      = COALESCE(excluded.pfp, users.pfp)
  `);
  const userNoStmt = d.prepare("SELECT user_no FROM users WHERE user_id = ?");
  const sStmt = d.prepare(`
    INSERT OR IGNORE INTO scores (game_no, user_no, score, ts)
    VALUES (?, ?, ?, ?)
  `);
  const userNoCache = new Map();
  let added = 0;
  d.prepare("BEGIN").run();
  try {
    for (const r of rows) {
      const gno = gameNo(r.game_id);
      if (gno == null) continue; // game not registered yet — shouldn't happen
      uStmt.run(r.user_id, r.username ?? null, STORE_AVATARS ? (r.pfp ?? null) : null);
      let uno = userNoCache.get(r.user_id);
      if (uno == null) { uno = userNoStmt.get(r.user_id).user_no; userNoCache.set(r.user_id, uno); }
      added += sStmt.run(gno, uno, r.score ?? 0, r.ts).changes;
    }
    d.prepare("COMMIT").run();
  } catch (e) {
    d.prepare("ROLLBACK").run();
    throw e;
  }
  return added;
}

export function allGames() {
  return openDb().prepare("SELECT * FROM games").all();
}

// --- Player search (live server; the whole player base, not just the top list) ---

// Find players whose username matches `q` (substring, case-insensitive), ranked
// by recorded plays. Returns lightweight rows for the search dropdown.
export function searchPlayers(q, limit = 25) {
  const term = String(q || "").trim();
  if (term.length < 2) return [];
  // Escape LIKE wildcards in the user's input so they're matched literally.
  const like = "%" + term.replace(/[\\%_]/g, "\\$&") + "%";
  return openDb().prepare(`
    SELECT u.user_id uid, u.username, u.pfp,
           COUNT(*) plays, COUNT(DISTINCT s.game_no) games, MAX(s.ts) last
    FROM users u JOIN scores s ON s.user_no = u.user_no
    WHERE u.username LIKE ? ESCAPE '\\'
    GROUP BY u.user_no
    ORDER BY plays DESC, last DESC
    LIMIT ?
  `).all(like, limit).map((r) => ({
    uid: r.uid, username: r.username, pfp: r.pfp,
    plays: r.plays, games: r.games, last: iso(r.last),
  }));
}

// Average true play length per game (seconds/plays from the metrics table),
// used to ESTIMATE per-player time. The API only reports playtime as a per-game
// aggregate — there is no per-player figure anywhere — so player time is always
// an estimate: their recorded plays × the game's average play length. Anything
// that displays it must say so.
function avgSecsMap() {
  const m = new Map();
  for (const r of openDb().prepare("SELECT game_no, plays, seconds FROM game_metrics").all())
    if (r.plays > 0 && r.seconds != null) m.set(r.game_no, r.seconds / r.plays);
  return m;
}

// Build one player's full drill-down card on demand (summary + per-game
// breakdown with best-score rank). Used by the live server so search results for
// ANY of the ~28k players open a complete card without baking them all.
export function playerCard(uid) {
  const d = openDb();
  const u = d.prepare("SELECT user_no, user_id, username, pfp FROM users WHERE user_id = ?").get(uid);
  if (!u) return null;
  const s = d.prepare(`SELECT COUNT(*) plays, COUNT(DISTINCT game_no) games, MAX(ts) last
                       FROM scores WHERE user_no = ?`).get(u.user_no);
  const perGame = d.prepare(`SELECT game_no, COUNT(*) plays, MAX(score) best, MAX(ts) last
                             FROM scores WHERE user_no = ? GROUP BY game_no
                             ORDER BY plays DESC, best DESC`).all(u.user_no);
  const gameInfo = d.prepare("SELECT name, icon FROM games WHERE game_no = ?");
  const outOfStmt = d.prepare("SELECT COUNT(DISTINCT user_no) n FROM scores WHERE game_no = ?");
  const betterStmt = d.prepare(`SELECT COUNT(*) n FROM (
                                  SELECT MAX(score) b FROM scores WHERE game_no = ? GROUP BY user_no
                                ) WHERE b > ?`);
  const avg = avgSecsMap();
  let estSeconds = null;
  const breakdown = perGame.map((b) => {
    const g = gameInfo.get(b.game_no) || {};
    const a = avg.get(b.game_no);
    const est = a != null ? Math.round(b.plays * a) : null;
    if (est != null) estSeconds = (estSeconds || 0) + est;
    return {
      name: g.name || String(b.game_no),
      icon: g.icon || null,
      plays: b.plays,
      best: b.best,
      rank: betterStmt.get(b.game_no, b.best).n + 1,
      outOf: outOfStmt.get(b.game_no).n,
      last: iso(b.last),
      estSeconds: est,
    };
  });
  return {
    uid: u.user_id, username: u.username, pfp: u.pfp,
    plays: s.plays, games: s.games, last: iso(s.last), rank: null,
    estSeconds,
    breakdown,
  };
}

// Lightweight index of EVERY player (uid, name, plays, games) — baked into the
// static snapshot so its player search works offline (no server to query).
// Avatars are intentionally omitted here to keep the snapshot small; the live
// server's search returns them.
export function allPlayersIndex() {
  return openDb().prepare(`
    SELECT u.user_id uid, u.username,
           COUNT(*) plays, COUNT(DISTINCT s.game_no) games, MAX(s.ts) last
    FROM users u JOIN scores s ON s.user_no = u.user_no
    GROUP BY u.user_no
    ORDER BY plays DESC
  `).all().map((r) => ({
    uid: r.uid, username: r.username,
    plays: r.plays, games: r.games, last: iso(r.last),
  }));
}

export function totalScoreRows() {
  return openDb().prepare("SELECT COUNT(*) AS n FROM scores").get().n;
}

// log10 half-decade bucket (10^0..10^10) used by the score-distribution chart.
function scoreBucket(score) {
  const sb = Math.floor(Math.log10((score > 0 ? score : 0) + 1) * 2);
  return sb < 0 ? 0 : sb > 19 ? 19 : sb;
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

// Build the entire dashboard payload from stored rows — no network here.
// Shape matches what dashboard.html / snapshot expect, plus topPlayers + players
// and per-game activity windows (24h / 7d / 30d) for the trending filter.
// Internally everything is keyed by integer user_no; the long user_id string is
// surfaced only at the output leaves as `uid` (unchanged for the client).
export function aggregate({ generatedAt }) {
  const d = openDb();
  const now = generatedAt ? Date.parse(generatedAt) : Date.now();
  const DAY = 86400000;
  const w24 = now - DAY, w7 = now - 7 * DAY, w30 = now - 30 * DAY;
  // Only published games surface in the dashboard — drafts (no live version) are
  // kept in the DB but excluded from counts and lists.
  const games = d.prepare("SELECT * FROM games WHERE live_version_id IS NOT NULL").all();

  // Per-game full ranking (user_no -> {rank, best}) so we can show a player's
  // standing in every game they've played. Keyed by game_no. Built once, reused
  // for the per-game leaderboard and for each top player's drill-down breakdown.
  const gameRank = Object.create(null);
  // Per-game player lists ship this many rows (the modal shows 20 and expands
  // to the rest on "Show more"); only the first CARD_ROWS get a baked card.
  const LIST_ROWS = 100, CARD_ROWS = 20;

  // Rolling-window play counts per game, in one grouped pass over `scores`.
  const win = Object.create(null); // game_no -> {h24, d7, d30}
  for (const r of d.prepare(`
    SELECT game_no,
           SUM(ts >= ?) h24,
           SUM(ts >= ?) d7,
           SUM(ts >= ?) d30
    FROM scores GROUP BY game_no`).all(w24, w7, w30))
    win[r.game_no] = { h24: r.h24 || 0, d7: r.d7 || 0, d30: r.d30 || 0 };

  // True play metrics, where we have them. `plays` below stays score-derived (a
  // floor) because a lot of the UI is built on it; `truePlays` and friends carry
  // the real numbers alongside, and the dashboard prefers them when present.
  const metricRow = d.prepare("SELECT * FROM game_metrics WHERE game_no = ?");
  const metricDays = d.prepare("SELECT day, plays, seconds, completed FROM game_metrics_daily WHERE game_no = ?");

  // CATCH-UP BUCKETS / PIPELINE EPOCH. Remix's daily metrics only exist from
  // the day their pipeline launched (2026-06-01 at the time of writing). For
  // any older game the API reports a flat 0 for every earlier day and lumps
  // ALL pre-pipeline plays into one giant bucket on the first tracked day —
  // neither is real daily traffic. Detection: a game whose first score
  // predates its first nonzero metric day got a bucket (metrics obviously
  // missed those plays' days). The LATEST bucket day across games is the
  // pipeline epoch, and days before it are dropped for EVERY game — a
  // pre-epoch zero is "not tracked yet", never a real quiet day, even for a
  // game that happened to have no plays back then. Post-epoch zeros are real.
  // Dropped days simply fall back to score-derived counts in the dashboard.
  const firstNZByGame = new Map(
    d.prepare("SELECT game_no g, MIN(day) day FROM game_metrics_daily WHERE plays > 0 GROUP BY game_no")
      .all().map((r) => [r.g, r.day]));
  const firstScoreByGame = new Map(
    d.prepare("SELECT game_no g, MIN(ts) t FROM scores GROUP BY game_no")
      .all().map((r) => [r.g, new Date(Number(r.t)).toISOString().slice(0, 10)]));
  let epoch = null; // first RELIABLE metric day = the day after the latest bucket
  for (const [gno, nz] of firstNZByGame) {
    const fs = firstScoreByGame.get(gno);
    if (fs && fs < nz && (!epoch || nz >= epoch)) {
      // The bucket day itself is corrupted for everyone (that's where the
      // lumps sit, and other games report suspect zeros for it too), so the
      // first day we trust is the one after it.
      epoch = new Date(Date.parse(nz) + 86400000).toISOString().slice(0, 10);
    }
  }

  const detail = games.map((g) => {
    const gno = g.game_no;
    const base = d
      .prepare(`SELECT COUNT(*) plays, COUNT(DISTINCT user_no) uniq,
                       MIN(ts) firstPlay, MAX(ts) lastPlay
                FROM scores WHERE game_no = ?`)
      .get(gno);

    const topRow = d
      .prepare(`SELECT s.score, u.username
                FROM scores s LEFT JOIN users u ON u.user_no = s.user_no
                WHERE s.game_no = ? ORDER BY s.score DESC LIMIT 1`)
      .get(gno);

    const daily = Object.create(null);
    for (const r of d
      .prepare(`SELECT strftime('%Y-%m-%d', ts/1000, 'unixepoch') day, COUNT(*) n
                FROM scores WHERE game_no = ? GROUP BY day`)
      .all(gno))
      daily[r.day] = r.n;

    const hourHist = new Array(24).fill(0);
    for (const r of d
      .prepare(`SELECT CAST(strftime('%H', ts/1000, 'unixepoch') AS INTEGER) hr, COUNT(*) n
                FROM scores WHERE game_no = ? GROUP BY hr`)
      .all(gno))
      hourHist[r.hr] = r.n;

    const scoreHist = new Array(20).fill(0);
    for (const r of d
      .prepare(`SELECT score, COUNT(*) n FROM scores WHERE game_no = ? GROUP BY score`)
      .all(gno))
      scoreHist[scoreBucket(r.score)] += r.n;

    // Full best-score ranking for this game (every player), ordered desc.
    const ranked = d
      .prepare(`SELECT s.user_no, u.user_id uid, u.username, u.pfp, MAX(s.score) score
                FROM scores s LEFT JOIN users u ON u.user_no = s.user_no
                WHERE s.game_no = ? GROUP BY s.user_no
                ORDER BY score DESC`)
      .all(gno);
    const ranks = new Map();
    ranked.forEach((r, i) => ranks.set(r.user_no, { rank: i + 1, best: r.score }));
    gameRank[gno] = { name: g.name, icon: g.icon || null, total: ranked.length, ranks };

    const leaderboard = ranked
      .slice(0, LIST_ROWS)
      .map((r, i) => ({ rank: i + 1, score: r.score, username: r.username, pfp: r.pfp, uid: r.uid }));

    const recent = d
      .prepare(`SELECT u.user_id uid, u.username, u.pfp, s.score, s.ts
                FROM scores s LEFT JOIN users u ON u.user_no = s.user_no
                WHERE s.game_no = ? ORDER BY s.ts DESC LIMIT 20`)
      .all(gno)
      .map((r) => ({ at: iso(r.ts), score: r.score, username: r.username, pfp: r.pfp, uid: r.uid }));

    // Per-game most-active players (by recorded plays, not by score).
    const topPlayers = d
      .prepare(`SELECT u.user_id uid, u.username, u.pfp, COUNT(*) plays, MAX(s.ts) last
                FROM scores s LEFT JOIN users u ON u.user_no = s.user_no
                WHERE s.game_no = ? GROUP BY s.user_no
                ORDER BY plays DESC, last DESC LIMIT ?`)
      .all(gno, LIST_ROWS)
      .map((r, i) => ({
        rank: i + 1, plays: r.plays, last: iso(r.last),
        username: r.username, pfp: r.pfp, uid: r.uid,
      }));

    const w = win[gno] || { h24: 0, d7: 0, d30: 0 };

    const mr = metricRow.get(gno);
    let platforms = null;
    if (mr && mr.platforms) { try { platforms = JSON.parse(mr.platforms); } catch { platforms = null; } }
    // Real plays per day, for the charts. Days not yet filled are simply
    // absent, and days before the pipeline epoch — bucket lumps and
    // never-tracked zeros alike — are dropped (see the epoch detection
    // above). The dashboard falls back to score-derived counts for all of
    // those.
    const dailyPlays = Object.create(null);
    const dailySeconds = Object.create(null);
    for (const r of metricDays.all(gno)) {
      if (epoch && r.day < epoch) continue; // pre-pipeline: never real
      dailyPlays[r.day] = r.plays;
      dailySeconds[r.day] = r.seconds;
    }

    return {
      id: g.id,
      name: g.name,
      icon: g.icon || null,
      liveVersionId: g.live_version_id || null,
      createdAt: g.created_at || null,
      plays: base.plays,
      truePlays: mr ? mr.plays : null,
      trueQualified: mr ? mr.qualified : null,
      trueCompleted: mr ? mr.completed : null,
      seconds: mr ? mr.seconds : null,
      platforms,
      dailyPlays,
      dailySeconds,
      plays24h: w.h24,
      plays7d: w.d7,
      plays30d: w.d30,
      capped: !g.fully_synced,
      unique: base.uniq,
      topScore: topRow ? topRow.score : 0,
      topUser: topRow ? topRow.username : null,
      firstPlay: iso(base.firstPlay),
      lastPlay: iso(base.lastPlay),
      daily,
      hourHist,
      scoreHist,
      leaderboard,
      recent,
      topPlayers,
    };
  });

  detail.sort((a, b) => b.plays - a.plays);

  // Cross-game overview aggregates.
  const dailyAll = Object.create(null);
  for (const r of d
    .prepare(`SELECT strftime('%Y-%m-%d', ts/1000, 'unixepoch') day, COUNT(*) n FROM scores GROUP BY day`)
    .all())
    dailyAll[r.day] = r.n;

  const hourAll = new Array(24).fill(0);
  for (const r of d
    .prepare(`SELECT CAST(strftime('%H', ts/1000, 'unixepoch') AS INTEGER) hr, COUNT(*) n
              FROM scores GROUP BY hr`)
    .all())
    hourAll[r.hr] = r.n;

  const totalPlays = d.prepare("SELECT COUNT(*) n FROM scores").get().n;
  const globalUnique = d.prepare("SELECT COUNT(DISTINCT user_no) n FROM scores").get().n;

  // New players per day: bucket each player's first-ever recorded score by day.
  // Powers the "New players over time" acquisition chart.
  const newPlayersDaily = Object.create(null);
  for (const r of d.prepare(`
    SELECT strftime('%Y-%m-%d', firstTs/1000, 'unixepoch') day, COUNT(*) n
    FROM (SELECT user_no, MIN(ts) firstTs FROM scores GROUP BY user_no)
    GROUP BY day`).all())
    newPlayersDaily[r.day] = r.n;

  // Global recent-activity feed (who played what, most recent first) — a small
  // cross-game slice for the "Recent activity" popup. Resolve game name/icon from
  // a full game map (drafts included — activity is activity).
  const gmap = new Map(
    d.prepare("SELECT game_no, id, name, icon FROM games").all().map((g) => [g.game_no, g])
  );
  const recentActivity = d.prepare(`
    SELECT s.ts, s.score, s.game_no, u.user_id uid, u.username, u.pfp
    FROM scores s JOIN users u ON u.user_no = s.user_no
    ORDER BY s.ts DESC LIMIT 60`).all().map((r) => {
    const g = gmap.get(r.game_no) || {};
    return {
      at: iso(r.ts), score: r.score,
      game: g.name || null, icon: g.icon || null, gameId: g.id || null,
      uid: r.uid, username: r.username, pfp: r.pfp,
    };
  });

  // Reusable per-player builders, shared by the global most-active list and by
  // the per-player drill-down cards baked into `players`. Keyed by integer
  // user_no; identity resolved from `users`.
  const idNameStmt = d.prepare(`SELECT user_id, username, pfp FROM users WHERE user_no = ?`);
  const summaryStmt = d.prepare(`SELECT COUNT(*) plays, COUNT(DISTINCT game_no) games, MAX(ts) last
                                 FROM scores WHERE user_no = ?`);
  // Per-player, per-game breakdown (plays + best score + standing) for the popup.
  const perGameStmt = d.prepare(`SELECT game_no, COUNT(*) plays, MAX(score) best, MAX(ts) last
                                 FROM scores WHERE user_no = ? GROUP BY game_no
                                 ORDER BY plays DESC, best DESC`);
  // Per-game average play length, for the estimated player-time figures (the
  // API has no per-player time — see avgSecsMap).
  const avgSecs = avgSecsMap();
  // gameRank only covers live games; a player's history can include deleted or
  // draft ones, whose names still live in the games table.
  const anyGameInfo = d.prepare("SELECT name, icon FROM games WHERE game_no = ?");
  const buildBreakdown = (userNo) =>
    perGameStmt.all(userNo).map((b) => {
      const gr = gameRank[b.game_no];
      const standing = gr && gr.ranks.get(userNo);
      const a = avgSecs.get(b.game_no);
      const gi = gr || anyGameInfo.get(b.game_no) || {};
      return {
        name: gi.name || String(b.game_no),
        icon: gi.icon || null,
        plays: b.plays,
        best: b.best,
        rank: standing ? standing.rank : null,
        outOf: gr ? gr.total : null,
        last: iso(b.last),
        estSeconds: a != null ? Math.round(b.plays * a) : null,
      };
    });
  // Full drill-down card for one player. `rank` = global most-active rank if known.
  const buildPlayer = (userNo, rank = null) => {
    const id = idNameStmt.get(userNo) || {};
    const s = summaryStmt.get(userNo) || { plays: 0, games: 0, last: null };
    const breakdown = buildBreakdown(userNo);
    let estSeconds = null;
    for (const b of breakdown)
      if (b.estSeconds != null) estSeconds = (estSeconds || 0) + b.estSeconds;
    return {
      uid: id.user_id, username: id.username, pfp: id.pfp,
      plays: s.plays, games: s.games, last: iso(s.last), rank,
      estSeconds,
      breakdown,
    };
  };

  // Global most-active players: total plays + how many distinct games they touched.
  const topAgg = d
    .prepare(`SELECT s.user_no, u.user_id uid, u.username, u.pfp,
                     COUNT(*) plays, COUNT(DISTINCT s.game_no) games, MAX(s.ts) last
              FROM scores s LEFT JOIN users u ON u.user_no = s.user_no
              GROUP BY s.user_no ORDER BY plays DESC, last DESC LIMIT 50`)
    .all();
  const globalTopPlayers = topAgg.map((r, i) => ({
    rank: i + 1, uid: r.uid, plays: r.plays, games: r.games, last: iso(r.last),
    username: r.username, pfp: r.pfp, _no: r.user_no,
  }));

  // Bake a uid -> full-card map for every player in the lists' first CARD_ROWS
  // rows, so the names shown by default open with zero extra requests (live +
  // snapshot). Rows past that ("Show more") build their card on demand via
  // /api/player — baking all 100 per list would multiply the payload.
  // We need the user_no to build a card; resolve it once per uid on demand.
  const noByUid = d.prepare("SELECT user_no FROM users WHERE user_id = ?");
  const players = Object.create(null);
  const addCard = (uid, userNo, rank = null) => {
    if (uid == null || players[uid]) return;
    const uno = userNo ?? noByUid.get(uid)?.user_no;
    if (uno != null) players[uid] = buildPlayer(uno, rank);
  };
  for (const p of globalTopPlayers) addCard(p.uid, p._no, p.rank);
  for (const p of globalTopPlayers) delete p._no; // internal-only, keep payload clean
  for (const g of detail) {
    for (const list of [g.leaderboard, g.topPlayers, g.recent]) {
      for (const r of list.slice(0, CARD_ROWS)) addCard(r.uid, null);
    }
  }

  // Cross-game true-metric totals. A game whose metrics haven't been fetched yet
  // simply doesn't contribute, so these stay honest while a backfill is running.
  let truePlaysTotal = 0, trueCompletedTotal = 0, secondsTotal = 0, withMetrics = 0;
  const platformTotals = Object.create(null);
  const dailyPlaysAll = Object.create(null);
  const dailySecondsAll = Object.create(null);
  for (const g of detail) {
    if (g.truePlays != null) {
      truePlaysTotal += g.truePlays;
      trueCompletedTotal += g.trueCompleted || 0;
      secondsTotal += g.seconds || 0;
      withMetrics++;
    }
    for (const p of g.platforms || [])
      platformTotals[p.platform] = (platformTotals[p.platform] || 0) + (p.plays || 0);
    for (const day of Object.keys(g.dailyPlays))
      dailyPlaysAll[day] = (dailyPlaysAll[day] || 0) + g.dailyPlays[day];
    for (const day of Object.keys(g.dailySeconds))
      dailySecondsAll[day] = (dailySecondsAll[day] || 0) + g.dailySeconds[day];
  }
  const platformsAll = Object.entries(platformTotals)
    .map(([platform, plays]) => ({ platform, plays }))
    .sort((a, b) => b.plays - a.plays);

  return {
    generatedAt: generatedAt || null,
    full: true,
    totalGames: detail.length,
    totalPlays,
    globalUnique,
    // True metrics (null until the first metrics sync has run).
    truePlays: withMetrics ? truePlaysTotal : null,
    trueCompleted: withMetrics ? trueCompletedTotal : null,
    totalSeconds: withMetrics ? secondsTotal : null,
    metricGames: withMetrics,
    metricsEpoch: epoch,
    platformsAll,
    dailyPlaysAll,
    dailySecondsAll,
    anyCapped: detail.some((g) => g.capped),
    dailyAll,
    hourAll,
    newPlayersDaily,
    recentActivity,
    games: detail,
    topPlayers: globalTopPlayers,
    players,
  };
}
