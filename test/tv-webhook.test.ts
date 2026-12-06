import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  mountTvWebhook, attachTvAlerts, resetTvAlertsForTests, flushTvAlerts,
  parseTvAlertQuery, holdTvAlerts, tvAlertsStatus, tvAlertSilenceStatus,
  usEquityMarketHours, alertSilenceThresholdSec, type TvAlertStore, type TvAlert,
} from "../src/lib/tv-webhook.js";

const SECRET = "tv-test-secret-xxxxxxxx";
process.env.TV_WEBHOOK_SECRET = SECRET;

function memStore(files: Record<string, string> = {}): TvAlertStore & { files: Record<string, string> } {
  return {
    name: "memory",
    files,
    async load() {
      const raw = files["tv-alerts-meta.json"];
      const meta = raw ? JSON.parse(raw) : null;
      const jsonl: Record<string, string> = {};
      for (const [n, b] of Object.entries(files)) if (n.endsWith(".jsonl")) jsonl[n] = b;
      return { meta, files: jsonl };
    },
    async write(docs) {
      for (const [n, b] of Object.entries(docs)) {
        if (b === null) delete files[n];
        else files[n] = b;
      }
    },
  };
}

async function withServer<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const app = express();
  mountTvWebhook(app);
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  try { return await fn(`http://127.0.0.1:${port}`); }
  finally { await new Promise<void>((r, j) => srv.close((e) => e ? j(e) : r())); }
}

async function post(url: string, body: unknown, key = SECRET) {
  const r = await fetch(`${url}/tv/webhook?key=${encodeURIComponent(key)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() as any };
}
async function get(url: string, q: Record<string, string | number> = {}, key = SECRET) {
  const qs = new URLSearchParams({ key, ...Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])) });
  const r = await fetch(`${url}/tv/alerts.json?${qs}`);
  return { status: r.status, json: await r.json() as any };
}

beforeEach(() => {
  delete process.env.TV_ALERTS_MAX;
  delete process.env.TV_ALERTS_MAX_AGE_MS;
  resetTvAlertsForTests();
  process.env.TV_WEBHOOK_SECRET = SECRET;
});

test("parseTvAlertQuery reads since and afterId", () => {
  assert.deepEqual(parseTvAlertQuery({ since: "100", afterId: "9" }), { since: 100, afterId: 9 });
  assert.deepEqual(parseTvAlertQuery({ since: "2010-01-01T00:00:00.000Z", after_id: "3" }), { since: Date.parse("2010-01-01T00:00:00.000Z"), afterId: 3 });
  assert.deepEqual(parseTvAlertQuery({}), { since: 0, afterId: 0 });
});

test("POST stores an alert and GET returns it; bad key is 401", async () => {
  await withServer(async (url) => {
    const p = await post(url, { symbol: "ETHUSD", pattern: "Bat" });
    assert.equal(p.status, 200);
    assert.equal(p.json.ok, true);
    assert.equal(typeof p.json.id, "number");
    const bad = await get(url, {}, "wrong-length");
    assert.equal(bad.status, 401);
    const g = await get(url);
    assert.equal(g.status, 200);
    assert.equal(g.json.alerts.length, 1);
    assert.equal(g.json.alerts[0].id, p.json.id);
    assert.equal(g.json.alerts[0].body.symbol, "ETHUSD");
    assert.equal(typeof g.json.cursor.id, "number");
    assert.equal(g.json.persist.rows, 1);
  });
});

test("since and afterId cursors filter correctly", async () => {
  await withServer(async (url) => {
    const a = await post(url, { n: 1 });
    const b = await post(url, { n: 2 });
    const c = await post(url, { n: 3 });
    const all = await get(url);
    assert.equal(all.json.alerts.length, 3);
    const after = await get(url, { afterId: a.json.id });
    assert.deepEqual(after.json.alerts.map((x: any) => x.id), [b.json.id, c.json.id]);
    const since = await get(url, { since: all.json.alerts[1].receivedMs });
    assert.deepEqual(since.json.alerts.map((x: any) => x.id), [c.json.id]);
  });
});

test("flush + attach restores alerts and continues ids after a simulated restart", async () => {
  const store = memStore();
  await withServer(async (url) => {
    await attachTvAlerts(store, { persistEveryMs: 0, signals: false });
    const p = await post(url, { symbol: "BTCUSD", pattern: "Shark" });
    await flushTvAlerts("test flush");
    assert.ok(store.files["tv-alerts-meta.json"]);
    assert.ok(Object.keys(store.files).some((n) => n.endsWith(".jsonl") && store.files[n].includes("Shark")));
    const id = p.json.id;
    resetTvAlertsForTests();
    process.env.TV_WEBHOOK_SECRET = SECRET;
    assert.equal(tvAlertsStatus().inMemory, 0);
    await attachTvAlerts(store, { persistEveryMs: 0, signals: false });
    const g = await get(url);
    assert.equal(g.json.alerts.length, 1);
    assert.equal(g.json.alerts[0].id, id);
    assert.equal(g.json.persist.restoredRows, 1);
    assert.equal(g.json.persist.store, "memory");
    const p2 = await post(url, { symbol: "ETHUSD" });
    assert.ok(p2.json.id > id, "ids continue after restore");
  });
});

test("age and count caps drop old rows", async () => {
  process.env.TV_ALERTS_MAX = "2";
  process.env.TV_ALERTS_MAX_AGE_MS = String(60_000);
  const store = memStore();
  const old = { id: 10, received: "2020-01-01T00:00:00.000Z", receivedMs: Date.parse("2020-01-01T00:00:00.000Z"), body: { old: true } };
  const mid = { id: 11, received: new Date().toISOString(), receivedMs: Date.now() - 1000, body: { mid: true } };
  const newer = { id: 12, received: new Date().toISOString(), receivedMs: Date.now(), body: { newer: true } };
  store.files["tv-alerts-compact.jsonl"] = [old, mid, newer].map((a) => JSON.stringify(a)).join("\n") + "\n";
  store.files["tv-alerts-meta.json"] = JSON.stringify({ v: 1, nextId: 13, savedAt: new Date().toISOString(), savedThroughId: 12 }) + "\n";
  await attachTvAlerts(store, { persistEveryMs: 0, signals: false });
  await withServer(async (url) => {
    const g = await get(url);
    assert.equal(g.json.alerts.length, 2);
    assert.deepEqual(g.json.alerts.map((x: any) => x.id), [11, 12]);
  });
});

test("holdTvAlerts blocks GET until released", async () => {
  const release = holdTvAlerts();
  const pending = withServer(async (url) => get(url));
  let done = false;
  pending.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(done, false, "should wait while held");
  release();
  const g = await pending;
  assert.equal(g.status, 200);
});

// Fixed instants for US equity hours. Dec 2026 is EST (UTC-5); Jul 2026 is EDT (UTC-4).
const MON_0930_EST = Date.parse("2026-12-07T14:30:00.000Z"); // Mon 09:30 ET, market open
const MON_0929_EST = Date.parse("2026-12-07T14:29:00.000Z"); // Mon 09:29 ET, before open
const MON_1559_EST = Date.parse("2026-12-07T20:59:00.000Z"); // Mon 15:59 ET, still open
const MON_1600_EST = Date.parse("2026-12-07T21:00:00.000Z"); // Mon 16:00 ET, closed
const SAT_NOON_EST = Date.parse("2026-12-05T17:00:00.000Z"); // Sat 12:00 ET
const WED_0930_EDT = Date.parse("2026-07-08T13:30:00.000Z"); // Wed 09:30 ET after DST
const WED_0929_EDT = Date.parse("2026-07-08T13:29:00.000Z"); // Wed 09:29 ET after DST

function seedAlert(receivedMs: number, id = receivedMs * 1000): TvAlert {
  return { id, received: new Date(receivedMs).toISOString(), receivedMs, body: { seed: true } };
}

async function statusOf(url: string) {
  const r = await fetch(`${url}/tv/alerts/status`);
  return { status: r.status, json: await r.json() as any };
}

test("usEquityMarketHours is Mon-Fri 09:30-16:00 America/New_York, including DST", () => {
  assert.equal(usEquityMarketHours(MON_0930_EST), true);
  assert.equal(usEquityMarketHours(MON_0929_EST), false);
  assert.equal(usEquityMarketHours(MON_1559_EST), true);
  assert.equal(usEquityMarketHours(MON_1600_EST), false);
  assert.equal(usEquityMarketHours(SAT_NOON_EST), false);
  assert.equal(usEquityMarketHours(WED_0930_EDT), true);
  assert.equal(usEquityMarketHours(WED_0929_EDT), false);
  assert.equal(alertSilenceThresholdSec(MON_0930_EST), 6 * 3600);
  assert.equal(alertSilenceThresholdSec(MON_1600_EST), 12 * 3600);
  assert.equal(alertSilenceThresholdSec(SAT_NOON_EST), 12 * 3600);
});

test("silence uses 6h in market hours and 12h otherwise; no alerts is silent", async () => {
  const marketNow = MON_1559_EST;
  const offNow = MON_1600_EST;
  assert.equal(tvAlertSilenceStatus(marketNow).silent, true);
  assert.equal(tvAlertSilenceStatus(marketNow).lastAlertMs, null);
  assert.equal(tvAlertSilenceStatus(marketNow).thresholdSec, 6 * 3600);
  assert.equal(tvAlertSilenceStatus(marketNow).silentForSec, null);

  const store = memStore();
  const sevenH = marketNow - 7 * 3600_000;
  store.files["tv-alerts-compact.jsonl"] = JSON.stringify(seedAlert(sevenH)) + "\n";
  store.files["tv-alerts-meta.json"] = JSON.stringify({ v: 1, nextId: sevenH * 1000 + 1, savedAt: new Date(sevenH).toISOString(), savedThroughId: sevenH * 1000 }) + "\n";
  await attachTvAlerts(store, { persistEveryMs: 0, signals: false });

  const inMarket = tvAlertSilenceStatus(marketNow);
  assert.equal(inMarket.silent, true);
  assert.equal(inMarket.marketHours, true);
  assert.equal(inMarket.thresholdSec, 6 * 3600);
  assert.equal(inMarket.lastAlertMs, sevenH);
  assert.equal(inMarket.silentForSec, 7 * 3600);

  const offHours = tvAlertSilenceStatus(offNow);
  assert.equal(offHours.silent, false);
  assert.equal(offHours.marketHours, false);
  assert.equal(offHours.thresholdSec, 12 * 3600);
  assert.equal(offHours.silentForSec, 7 * 3600 + 60);

  // 6h minus 1ms during market hours is not silent
  resetTvAlertsForTests();
  process.env.TV_WEBHOOK_SECRET = SECRET;
  const sixH = memStore();
  const almost = marketNow - (6 * 3600_000 - 1);
  sixH.files["tv-alerts-compact.jsonl"] = JSON.stringify(seedAlert(almost)) + "\n";
  sixH.files["tv-alerts-meta.json"] = JSON.stringify({ v: 1, nextId: almost * 1000 + 1, savedAt: new Date(almost).toISOString(), savedThroughId: almost * 1000 }) + "\n";
  await attachTvAlerts(sixH, { persistEveryMs: 0, signals: false });
  assert.equal(tvAlertSilenceStatus(marketNow).silent, false);

  resetTvAlertsForTests();
  process.env.TV_WEBHOOK_SECRET = SECRET;
  const exactly = memStore();
  const at6 = marketNow - 6 * 3600_000;
  exactly.files["tv-alerts-compact.jsonl"] = JSON.stringify(seedAlert(at6)) + "\n";
  exactly.files["tv-alerts-meta.json"] = JSON.stringify({ v: 1, nextId: at6 * 1000 + 1, savedAt: new Date(at6).toISOString(), savedThroughId: at6 * 1000 }) + "\n";
  await attachTvAlerts(exactly, { persistEveryMs: 0, signals: false });
  assert.equal(tvAlertSilenceStatus(marketNow).silent, true);

  resetTvAlertsForTests();
  process.env.TV_WEBHOOK_SECRET = SECRET;
  const off12 = memStore();
  const elevenH = offNow - 11 * 3600_000;
  off12.files["tv-alerts-compact.jsonl"] = JSON.stringify(seedAlert(elevenH)) + "\n";
  off12.files["tv-alerts-meta.json"] = JSON.stringify({ v: 1, nextId: elevenH * 1000 + 1, savedAt: new Date(elevenH).toISOString(), savedThroughId: elevenH * 1000 }) + "\n";
  await attachTvAlerts(off12, { persistEveryMs: 0, signals: false });
  assert.equal(tvAlertSilenceStatus(offNow).silent, false);
  const at12 = offNow - 12 * 3600_000;
  resetTvAlertsForTests();
  process.env.TV_WEBHOOK_SECRET = SECRET;
  const offExact = memStore();
  offExact.files["tv-alerts-compact.jsonl"] = JSON.stringify(seedAlert(at12)) + "\n";
  offExact.files["tv-alerts-meta.json"] = JSON.stringify({ v: 1, nextId: at12 * 1000 + 1, savedAt: new Date(at12).toISOString(), savedThroughId: at12 * 1000 }) + "\n";
  await attachTvAlerts(offExact, { persistEveryMs: 0, signals: false });
  assert.equal(tvAlertSilenceStatus(offNow).silent, true);
});

test("GET /tv/alerts/status needs no key, hides bodies, and leaves /tv/alerts.json auth unchanged", async () => {
  await withServer(async (url) => {
    const empty = await statusOf(url);
    assert.equal(empty.status, 200);
    assert.equal(empty.json.silent, true);
    assert.equal(empty.json.lastAlertMs, null);
    assert.equal(typeof empty.json.thresholdSec, "number");
    assert.equal(typeof empty.json.marketHours, "boolean");
    assert.ok(!("alerts" in empty.json));
    assert.ok(!("body" in empty.json));

    const p = await post(url, { symbol: "ETHUSD", pattern: "Bat" });
    assert.equal(p.status, 200);
    const st = await statusOf(url);
    assert.equal(st.status, 200);
    assert.equal(st.json.silent, false);
    assert.equal(st.json.lastAlertMs > 0, true);
    assert.equal(st.json.lastAlertTime, new Date(st.json.lastAlertMs).toISOString());
    assert.ok(!("alerts" in st.json));
    assert.ok(!String(JSON.stringify(st.json)).includes("ETHUSD"));

    const bad = await get(url, {}, "wrong-length");
    assert.equal(bad.status, 401);
    const g = await get(url);
    assert.equal(g.status, 200);
    assert.equal(g.json.alerts.length, 1);
    assert.equal(g.json.alerts[0].body.symbol, "ETHUSD");
  });
});
