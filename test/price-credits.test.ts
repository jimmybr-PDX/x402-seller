import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import type { AddressInfo } from "node:net";
process.env.CREDITS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pc-")), "credits.json"); delete process.env.RENDER; delete process.env.RUGRADAR_OWNER_KEY_HASHES;
const c = await import("../src/lib/credits.js");
const { priceCredits, priceKeyMiddleware } = await import("../src/lib/price-credits.js");
const { registerRugradarWeb } = await import("../src/lib/rugradar-web.js");

class BadInput extends Error {}
let mode: "ok" | "none" | "throw" | "bad" = "ok";
let runs = 0;
const deps = { cost: priceCredits("$0.005", "$0.01"), spend: c.spendFrac, refund: c.refundFrac, isBadInput: (e: unknown) => e instanceof BadInput,
  run: async (t: string) => { runs++; if (mode === "none") return { error: "no_pools", message: "no pools" }; if (mode === "throw") throw new Error("rpc down"); if (mode === "bad") throw new BadInput("bad token"); return { token: t, priceUsd: 1.5 }; } };

async function start() {
  const app = express(); app.use(express.json());
  const pay402 = (_q: any, r: any) => r.status(402).json({ x402: true }); // stands in for the x402 paywall
  app.use(priceKeyMiddleware(deps, c.balance));
  app.get("/price", pay402);
  const srv = app.listen(0); return { srv, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
}

test("accounting: 1 credit = $0.01, /price = 0.5 credit; spend/refund keep 1e-6 and whole-credit spends need a whole credit", async () => {
  assert.equal(deps.cost, 0.5);
  const { key } = await c.issueKey(1, "pc1");
  assert.equal(await c.spendFrac(key, 0.5), 0.5);
  assert.equal(await c.spend(key), null); // 0.5 left cannot pay a whole credit (no negative balance)
  assert.equal(await c.spendFrac(key, 0.5), 0); assert.equal(await c.spendFrac(key, 0.5), null);
  await c.refundFrac(key, 0.5); assert.equal(await c.balance(key), 0.5);
  assert.equal(await c.spendN(key, 1), null);
});

test("HTTP /price: key pays 0.5 credit and returns the price", async () => {
  mode = "ok"; const { srv, base } = await start();
  try {
    const { key } = await c.issueKey(3, "pc2");
    const r = await fetch(`${base}/price?token=ETH`, { headers: { "x-rugradar-key": key } });
    assert.equal(r.status, 200); const j = await r.json();
    assert.equal(j.priceUsd, 1.5); assert.equal(j.paidWith, "credits"); assert.equal(j.creditsCharged, 0.5); assert.equal(j.credits_remaining, 2.5);
    assert.equal(r.headers.get("x-rugradar-credits"), "2.5"); assert.equal(await c.balance(key), 2.5);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("HTTP /price: insufficient balance or unknown key falls back to the normal x402 402, nothing spent", async () => {
  mode = "ok"; const { srv, base } = await start();
  try {
    const { key } = await c.issueKey(1, "pc3"); await c.spendFrac(key, 0.75); // 0.25 left < 0.5
    runs = 0;
    const r = await fetch(`${base}/price?token=ETH`, { headers: { "x-rugradar-key": key } });
    assert.equal(r.status, 402); assert.equal(r.headers.get("x-rugradar-credits"), "0.25"); assert.equal(await c.balance(key), 0.25); assert.equal(runs, 0);
    const u = await fetch(`${base}/price?token=ETH`, { headers: { "x-rugradar-key": "rr_unknown" } }); assert.equal(u.status, 402); assert.equal(u.headers.get("x-rugradar-credits"), "0");
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("HTTP /price: failed calls (no pools 422, rpc 503, bad input 400) refund the credits", async () => {
  const { srv, base } = await start();
  try {
    const { key } = await c.issueKey(2, "pc4");
    for (const [m, status] of [["none", 422], ["throw", 503], ["bad", 400]] as const) {
      mode = m; const r = await fetch(`${base}/price?token=ETH`, { headers: { "x-rugradar-key": key } });
      assert.equal(r.status, status); const j = await r.json(); assert.match(j.message, /refunded/); assert.equal(j.credits_remaining, 2); assert.equal(await c.balance(key), 2);
    }
    mode = "ok"; runs = 0;
    const r = await fetch(`${base}/price`, { headers: { "x-rugradar-key": key } }); assert.equal(r.status, 400); assert.equal(runs, 0); assert.equal(await c.balance(key), 2); // empty token: never spent
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("HTTP /price: no key keeps the plain x402 path unchanged", async () => {
  mode = "ok"; const { srv, base } = await start(); runs = 0;
  try {
    const r = await fetch(`${base}/price?token=ETH`); assert.equal(r.status, 402); assert.equal(r.headers.get("x-rugradar-credits"), null); assert.equal(runs, 0);
    const o = await fetch(`${base}/price?token=ETH`, { method: "HEAD" }); assert.equal(o.status, 402);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("MCP token_price: key pays half a credit, failure refunds, no key / low balance returns payment_required with the credits route", async () => {
  const app = express(); app.use(express.json());
  app.get("/price", (_q, r) => r.status(402).json({}));
  const srv = app.listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  registerRugradarWeb(app, { publicUrl: base, port: 0, priceUsd: "0.01", speed: null, rugCheck: async () => ({}), spend: c.spend, refund: c.refund, priceKey: deps });
  try {
    const rpc = (args: object, h: Record<string, string> = {}) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "token_price", arguments: args } }) }).then((r) => r.json() as any);
    const { key } = await c.issueKey(1, "pc5");
    mode = "ok";
    let j = await rpc({ token: "ETH" }, { "x-rugradar-key": key }); assert.equal(j.result.isError, false); assert.equal(j.result.structuredContent.creditsCharged, 0.5); assert.equal(await c.balance(key), 0.5);
    mode = "throw"; j = await rpc({ token: "ETH", api_key: key }); assert.equal(j.result.isError, true); assert.equal(await c.balance(key), 0.5);
    mode = "ok"; await rpc({ token: "ETH", api_key: key }); assert.equal(await c.balance(key), 0);
    j = await rpc({ token: "ETH", api_key: key }); const sc = j.result.structuredContent; // empty balance
    assert.equal(sc.error, "payment_required"); assert.match(sc.payWith.credits.buy, /credits\/buy/); assert.equal(sc.payWith.credits.creditsPerCall, 0.5);
    j = await rpc({ token: "ETH" }); assert.equal(j.result.structuredContent.error, "payment_required");
  } finally { srv.closeAllConnections(); srv.close(); }
});
