// Live analytics server with in-app onboarding.
// The API key is held in server memory (and optionally saved to a gitignored
// .remix-key file). The browser sends the key once via POST /api/key over
// localhost and never receives it back — only aggregated stats are served.
// Usage: node server.mjs [--port 8787] [--fast] [--interval 300]
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { fetchAll, validateKey, readKey, saveKeyToEnv } from "./lib.mjs";
import { searchPlayers, playerCard, aggregate, totalScoreRows, getMeta, setMeta } from "./db.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (flag, def) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const PORT = Number(arg("--port", 8787));
const FULL = !process.argv.includes("--fast");
const AVATARS = !process.argv.includes("--no-avatars");
const INTERVAL = Number(arg("--interval", 300)) * 1000;

let apiKey = null;
let cache = null;
let refreshing = false;
let lastError = null;
let lastErrorAt = null;
// A rejected key (401/403) is the one failure that never heals on its own, so
// the dashboard treats it differently from a transient network/rate-limit hiccup.
const isAuthError = (msg) => /HTTP 40[13](?!\d)/.test(msg || "");

// Seed from env/.remix-key/.mcp.json if present (so power users skip onboarding).
try {
  apiKey = readKey();
  console.log("Key found via env/.remix-key/.mcp.json — onboarding skipped.");
} catch {
  console.log("No key configured — open the dashboard to paste your Remix API key.");
}

async function refresh() {
  if (refreshing || !apiKey) return;
  refreshing = true;
  const t = Date.now();
  try {
    cache = await fetchAll({ full: FULL, avatars: AVATARS, key: apiKey });
    lastError = null;
    lastErrorAt = null;
    // Persisted so the "last successful sync" survives a server restart, which
    // is exactly when a dead key would otherwise leave the panel with no date.
    try { setMeta("last_sync_ok", cache.generatedAt); } catch {}
    const bad = cache.syncFailed || [];
    console.log(`[refresh] ${cache.totalGames} games · ${cache.totalPlays} scores · ${cache.globalUnique} players (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    // Partial failures are a warning, not an error: we still have data to serve,
    // and the affected games retry on the next refresh.
    if (bad.length) console.warn(`[refresh] ${bad.length} game(s) not refreshed this run: ${bad.map((b) => b.name).join(", ")}`);
    if (cache.truePlays != null)
      console.log(`[refresh] true plays: ${cache.truePlays} · ${Math.round((cache.totalSeconds || 0) / 3600)}h played`
        + (cache.metricDaysLeft ? ` · ${cache.metricDaysLeft} day(s) of history still to fill` : " · daily history complete"));
  } catch (e) {
    lastError = String(e.message || e);
    lastErrorAt = new Date().toISOString();
    console.error("[refresh] failed:", lastError);
  } finally {
    refreshing = false;
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); }
    });
  });
}

function send(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

const html = readFileSync(join(HERE, "dashboard.html"), "utf8");

createServer(async (req, res) => {
  const url = req.url.split("?")[0];

  if (url === "/api/status") {
    // hasStored: the local DB already holds rows we can render right now, even
    // though this run's sync hasn't finished. The client uses it to open the
    // panel immediately instead of sitting on the loading screen.
    let hasStored = false;
    try { hasStored = totalScoreRows() > 0; } catch {}
    return send(res, 200, {
      hasKey: !!apiKey,
      hasData: !!cache,
      hasStored,
      refreshing,
      generatedAt: cache?.generatedAt || null,
      error: lastError,
      errorAt: lastErrorAt,
      authFailed: isAuthError(lastError),
      lastSyncOk: (() => { try { return getMeta("last_sync_ok"); } catch { return null; } })(),
    });
  }

  if (url === "/api/key" && req.method === "POST") {
    const { key, save } = await readBody(req);
    if (!key || typeof key !== "string") return send(res, 400, { ok: false, error: "missing key" });
    const v = await validateKey(key.trim());
    if (!v.ok) return send(res, 401, { ok: false, error: v.error });
    apiKey = key.trim();
    // Held in memory for this run. Written to a local .env ONLY if the user opted in.
    let saved = false;
    if (save !== false) { try { saveKeyToEnv(apiKey); saved = true; } catch {} }
    refresh(); // kick off in background
    return send(res, 200, { ok: true, games: v.count, saved });
  }

  if (url === "/api/data") {
    if (!apiKey) return send(res, 401, { needKey: true });
    // Everything the dashboard renders comes out of the local DB, so if we have
    // stored rows we can answer instantly and let the sync catch up in the
    // background — no reason to make the panel wait on the network. Only a
    // genuinely empty DB has to block on the first refresh.
    if (!cache) {
      let rows = 0;
      try { rows = totalScoreRows(); } catch {}
      if (rows > 0) {
        refresh(); // background; picks up on the next poll
        const data = aggregate({ generatedAt: new Date().toISOString() });
        data.full = FULL;
        data.stale = true; // a sync is in flight; the client re-polls
        return send(res, 200, data);
      }
      await refresh();
    }
    return send(res, 200, cache || {});
  }

  // Player search over the whole DB (not just the baked top list).
  if (url === "/api/players") {
    const q = new URL(req.url, "http://x").searchParams.get("q") || "";
    try { return send(res, 200, { players: searchPlayers(q) }); }
    catch (e) { return send(res, 500, { error: String(e.message || e) }); }
  }
  // One player's full drill-down card, built on demand.
  if (url === "/api/player") {
    const uid = new URL(req.url, "http://x").searchParams.get("uid") || "";
    try { const p = playerCard(uid); return p ? send(res, 200, p) : send(res, 404, { error: "not found" }); }
    catch (e) { return send(res, 500, { error: String(e.message || e) }); }
  }

  // Optional local jam results (jam-data.json is untracked; 404 when absent
  // and the dashboard hides the feature entirely).
  if (url === "/api/jam") {
    try {
      return send(res, 200, JSON.parse(readFileSync(join(HERE, "jam-data.json"), "utf8")));
    } catch {
      return send(res, 404, { error: "no jam data" });
    }
  }

  if (url === "/api/refresh" && req.method === "POST") {
    await refresh();
    return send(res, 200, { ok: true, generatedAt: cache?.generatedAt, error: lastError });
  }

  if (url === "/" || url === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  res.writeHead(404);
  res.end("not found");
}).listen(PORT, () => {
  console.log(`Remix Analytics → http://localhost:${PORT}`);
  console.log(`  mode: ${FULL ? "full counts" : "fast/capped"}${AVATARS ? "" : " · no avatars"} · refresh every ${INTERVAL / 1000}s`);
  refresh(); // no-op until a key exists
  setInterval(refresh, INTERVAL); // picks up automatically after onboarding
});
