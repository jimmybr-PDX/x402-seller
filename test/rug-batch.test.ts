import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import express from "express";
import type { AddressInfo } from "node:net";
import { parseBatchInput, batchCount, batchPrice, validateItems, runBatch, batchBody, runBatchWithCredits, mcpRugBatch, compactItem, BATCH_MAX, __batchActive, type BatchDeps } from "../src/lib/rug-batch.js";
import { SolanaInputError } from "../src/lib/solana.js";
import { RugBusyError } from "../src/lib/rug.js";
import { registerRugradarWeb } from "../src/lib/rugradar-web.js";
import { rugradarAgentGuide } from "../src/lib/rugradar-skill.js";

const M = (c: string) => c.repeat(44).slice(0, 44);
const EVM = "0x532f27101965dd16442E59d40670FaF5eBB142E4";
const report = (token: string, chain: string, score = 40) => ({ product: "RugRadar", chain, token, riskScore: score, riskLevel: score >= 60 ? "high" : score >= 30 ? "medium" : "low", confidence: "high", verdict: "v", reasons: score ? ["Mint authority is still active."] : [], buyer: { canSell: true, devSold: 99, sniperCount: 4 }, facts: { creator: "SECRET_CREATOR" }, checks: [{ check: "x", points: 1, detail: "d" }] });
const deps = (over: Partial<BatchDeps> = {}): BatchDeps => ({ resolveChain: async (t, c) => c || (t.startsWith("0x") ? "base" : "solana"), check: async (t, c) => report(t, c), ...over });

test("parse: array, objects, comma string, dedupe, caps, price follows unique count", () => {
  assert.equal(BATCH_MAX, 10);
  assert.deepEqual(parseBatchInput({ tokens: [M("A"), M("A"), { token: EVM, chain: "base" }] }).items, [{ token: M("A") }, { token: EVM, chain: "base" }]);
  assert.equal(parseBatchInput({ tokens: [M("A"), M("A")] }).dropped, 1);
  assert.deepEqual(parseBatchInput(undefined, { tokens: `${M("A")}, ${M("B")}`, chain: "solana" }).items.map((i) => i.chain), ["solana", "solana"]);
  assert.equal(parseBatchInput({ tokens: [EVM, EVM.toLowerCase()] }).items.length, 1);
  assert.equal(batchCount({ tokens: [] }), 1); // 402 for an empty batch still has a price; the handler answers 400 uncharged
  assert.equal(batchCount({ tokens: Array.from({ length: 30 }, (_, i) => M(String.fromCharCode(65 + (i % 26))) + i) }), BATCH_MAX);
  assert.equal(batchPrice(1, "$0.01"), "$0.01"); assert.equal(batchPrice(7, "$0.01"), "$0.07"); assert.equal(batchPrice(10, "$0.01"), "$0.10"); assert.equal(batchPrice(3, "$0.005"), "$0.015");
});

test("validate: empty, too many, bad address, bad chain are all rejected before any check", () => {
  assert.match(validateItems([])!, /tokens is required/);
  assert.match(validateItems(Array.from({ length: BATCH_MAX + 1 }, (_, i) => ({ token: M("A") + i })))!, /At most 10/);
  assert.match(validateItems([{ token: "nope" }])!, /Not a valid token address/);
  assert.match(validateItems([{ token: M("A"), chain: "dogechain" }])!, /Not a valid/);
  assert.equal(validateItems([{ token: M("A") }, { token: EVM, chain: "base" }, { token: EVM, chain: "bsc" }]), null);
});

test("run: results keep order, concurrency <= 3, danger-only fields (no buyer/creator detail), cache flag passes through", async () => {
  let cur = 0, peak = 0;
  const items = Array.from({ length: 8 }, (_, i) => ({ token: M("ABCDEFGH"[i]!) }));
  const out = await runBatch(items, deps({ check: async (t, c) => { cur++; peak = Math.max(peak, cur); await new Promise((r) => setTimeout(r, 15)); cur--; return { ...report(t, c, 70), cached: t === items[0]!.token }; } }));
  assert.equal(out.status, 200); assert.ok(peak <= 3 && peak >= 2, `peak ${peak}`);
  assert.deepEqual(out.results.map((r) => r.token), items.map((i) => i.token));
  const body: any = batchBody(out, "$0.01");
  assert.equal(body.count, 8); assert.equal(body.priceUsd, 0.08); assert.equal(body.summary.highRisk, 8); assert.equal(body.results[0].cached, true);
  const txt = JSON.stringify(body);
  for (const bad of ["SECRET_CREATOR", "devSold", "sniper", "buyer", "creator", "checks", "inflow", "graduation", "named wallet"]) assert.ok(!txt.toLowerCase().includes(bad.toLowerCase()), bad);
  assert.equal(__batchActive(), 0);
});

test("partial failure: any failed token makes the whole call a 4xx/5xx (uncharged) that still lists finished items", async () => {
  const items = [{ token: M("A") }, { token: M("B") }, { token: M("C") }];
  const mixed = await runBatch(items, deps({ check: async (t, c) => { if (t === M("B")) throw new RugBusyError("busy"); return report(t, c); } }));
  assert.equal(mixed.status, 503); assert.deepEqual(mixed.results.map((r) => r.ok), [true, false, true]);
  const b: any = batchBody(mixed, "$0.01"); assert.equal(b.charged, false); assert.match(b.message, /not charged/); assert.equal(b.results[0].ok, true);
  const unsupported = await runBatch(items, deps({ check: async (t, c) => (t === M("A") ? { error: "not_found", message: "no market" } : report(t, c)) }));
  assert.equal(unsupported.status, 422);
  const badInput = await runBatch([items[0]!], deps({ check: async () => { throw new SolanaInputError("not a mint"); } }));
  assert.equal(badInput.status, 400);
  const timeout = await runBatch([items[0]!], deps({ check: async () => { throw new Error("socket hang up"); } }));
  assert.equal(timeout.status, 503);
  assert.equal(__batchActive(), 0);
});

test("server-wide cap: a third concurrent batch is busy (503, uncharged), then frees up", async () => {
  let release!: () => void; const gate = new Promise<void>((r) => (release = r));
  const slow = deps({ check: async (t, c) => { await gate; return report(t, c); } });
  const a = runBatch([{ token: M("A") }], slow), b = runBatch([{ token: M("B") }], slow);
  await assert.rejects(runBatch([{ token: M("C") }], slow), RugBusyError);
  release(); await Promise.all([a, b]); assert.equal(__batchActive(), 0);
  assert.equal((await runBatch([{ token: M("C") }], deps())).status, 200);
});

test("credits: one credit per unique token up front, refunded unless the whole batch succeeds", async () => {
  let bal = 5; const log: string[] = [];
  const cd = { spendN: async (_k: string, n: number) => { if (bal < n) return null; bal -= n; log.push(`spend${n}`); return bal; }, refundN: async (_k: string, n: number) => { bal += n; log.push(`refund${n}`); } };
  const ok = await runBatchWithCredits("k", parseBatchInput({ tokens: [M("A"), M("A"), M("B")] }), cd, deps());
  assert.equal(ok.kind, "done"); assert.equal((ok as any).left, 3); assert.equal(bal, 3);
  const failed = await runBatchWithCredits("k", parseBatchInput({ tokens: [M("A"), M("B")] }), cd, deps({ check: async () => { throw new Error("down"); } }));
  assert.equal((failed as any).outcome.status, 503); assert.equal(bal, 3); assert.deepEqual(log.slice(-2), ["spend2", "refund2"]);
  assert.equal((await runBatchWithCredits("k", parseBatchInput({ tokens: Array.from({ length: 4 }, (_, i) => M("ABCD"[i]!)) }), cd, deps())).kind, "no_credits");
  assert.equal(bal, 3);
  assert.equal((await runBatchWithCredits("k", parseBatchInput({ tokens: ["bad"] }), cd, deps())).kind, "bad"); assert.equal(bal, 3);
});

test("MCP tool: listed only with the batch dep; credit key path; no key returns the x402 requirement; bad input is free", async () => {
  const app = express(); app.use(express.json());
  const bal = new Map([["rr_good", 3]]);
  app.post("/rug-check/batch", (_q, r) => { r.set("payment-required", Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ amount: "20000" }] })).toString("base64")).status(402).json({}); });
  const srv = app.listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const credits = { spendN: async (k: string, n: number) => { const v = bal.get(k); if (v == null || v < n) return null; bal.set(k, v - n); return v - n; }, refundN: async (k: string, n: number) => { bal.set(k, (bal.get(k) ?? 0) + n); } };
  const d = deps();
  registerRugradarWeb(app, { publicUrl: base, port: 0, priceUsd: "0.01", speed: null, rugCheck: async (t) => report(t, "solana"), spend: async () => null, refund: async () => {}, batch: { max: BATCH_MAX, call: (args, key) => mcpRugBatch(args, key, { publicUrl: base, priceUnit: "$0.01", credits, deps: d }) } });
  try {
    const rpc = (body: object, h: Record<string, string> = {}) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) }).then((r) => r.json() as any);
    const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
    const t = tools.find((x: any) => x.name === "rug_check_batch");
    assert.ok(t); assert.equal(t.inputSchema.properties.tokens.maxItems, 10); assert.deepEqual(t.inputSchema.required, ["tokens"]); assert.match(t.description, /\$0\.01 per unique token/); assert.match(t.description, /not charged/);
    const call = (args: object, h: Record<string, string> = {}) => rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rug_check_batch", arguments: args } }, h);
    const paid = await call({ tokens: [M("A"), EVM] }, { "x-rugradar-key": "rr_good" });
    assert.equal(paid.result.isError, false); assert.equal(paid.result.structuredContent.paidWith, "credits"); assert.equal(paid.result.structuredContent.credits_remaining, 1); assert.equal(paid.result.structuredContent.results.length, 2);
    const poor = await call({ tokens: [M("A"), M("B")], api_key: "rr_good" }); // 1 credit left, needs 2
    assert.equal(poor.result.structuredContent.error, "payment_required"); assert.equal(poor.result.structuredContent.priceUsd, 0.02); assert.equal(poor.result.structuredContent.payWith.x402.method, "POST"); assert.equal(poor.result.structuredContent.payWith.x402.paymentRequired.x402Version, 2); assert.equal(bal.get("rr_good"), 1);
    const none = await call({ tokens: [M("A")] }); assert.equal(none.result.structuredContent.error, "payment_required");
    const bad = await call({ tokens: ["nope"] }, { "x-rugradar-key": "rr_good" }); assert.equal(bad.result.isError, true); assert.equal(bad.result.structuredContent.error, "invalid_input"); assert.equal(bal.get("rr_good"), 1);
    assert.equal((await call({ tokens: Array.from({ length: 11 }, (_, i) => M("A") + i) })).result.structuredContent.error, "invalid_input");
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("MCP tool is not listed when the server passes no batch dep (existing tool lists unchanged)", async () => {
  const app = express(); app.use(express.json());
  const srv = app.listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  registerRugradarWeb(app, { publicUrl: base, port: 0, priceUsd: "0.01", speed: null, rugCheck: async (t) => report(t, "solana"), spend: async () => null, refund: async () => {} });
  try {
    const r: any = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((x) => x.json());
    assert.ok(!r.result.tools.some((t: any) => t.name === "rug_check_batch"));
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("discovery: server wires the batch route into x402 routes, PAID, openapi, llms.txt, catalog; skill/agents.md mention it; copy stays danger-only", () => {
  const server = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  for (const needle of ['"GET /rug-check/batch": batchRoute(false)', '"POST /rug-check/batch": batchRoute(true)', '"/rug-check/batch": RUG_PRICE', 'new Set<string>(["/search", "/rug-check/batch"])', 'operationId: post ? "rugCheckBatchPost" : "rugCheckBatch"', "POST ${PUBLIC_URL}/rug-check/batch", "rug_check_batch (${RUG_PRICE} per token)", 'app.post("/rug-check/batch", batchHandler)']) assert.ok(server.includes(needle), needle);
  const guide = rugradarAgentGuide("https://example.com", "0.01");
  assert.match(guide, /POST https:\/\/example\.com\/rug-check\/batch/); assert.match(guide, /`rug_check_batch`/); assert.match(guide, /Seven RugRadar tools/);
  for (const bad of ["known-good dev", "creator family", "name history", "coinFactoryFunder", "named wallet", "inflow", "graduation", "winning wallet"]) assert.ok(!guide.toLowerCase().includes(bad.toLowerCase()), bad);
  const lib = fs.readFileSync(new URL("../src/lib/rug-batch.ts", import.meta.url), "utf8");
  assert.ok(!/paidRugCheck|rug-paid|heliusLaunchTrades/.test(lib.replace(/\/\*[\s\S]*?\*\//, "")), "batch must not call the Helius-using paid report");
  assert.equal(compactItem(report("T", "solana"), "T", "solana").ok, true);
});
