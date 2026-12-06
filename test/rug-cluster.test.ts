import test from "node:test";
import assert from "node:assert/strict";
import { bestCluster, judge, applySameBuyer, sameBuyerText, analyzeSameBuyer, sameBuyerFor, clusterAllowed, clusterSpent, __resetClusterGuard, DAILY_CREDITS } from "../src/lib/rug-cluster.js";
import { warningsOf, warnDetails, WARN } from "../src/lib/rugradar-web.js";
import { totalScore } from "../src/lib/rug-score.js";

const M = 60_000, T0 = 1_800_000_000_000;
const h = (i: number, pct: number, min: number) => ({ wallet: `W${i}`, pct, firstTs: T0 + min * M });

test("cluster: finds the biggest-share group inside 6 minutes, ignores later buyers", () => {
  const rows = [h(1, 6, 0), h(2, 5, 1), h(3, 5, 3), h(4, 4, 5.5), h(5, 9, 40), h(6, 3, 90)];
  const c = bestCluster(rows);
  assert.deepEqual(c.members.map((m) => m.wallet), ["W1", "W2", "W3", "W4"]); assert.equal(c.pct, 20);
  assert.equal(bestCluster([]).members.length, 0);
});
test("judge: needs 4+ wallets AND 25%+ of supply", () => {
  const same = judge([h(1, 8, 0), h(2, 7, 1), h(3, 6, 2), h(4, 5, 4), h(5, 2, 120)], 20);
  assert.equal(same.flagged, true); assert.equal(same.wallets, 4); assert.equal(same.supplyPct, 26); assert.equal(same.windowMin, 4); assert.equal(same.top20Pct, 28); assert.equal(same.credits, 20);
  assert.equal(judge([h(1, 8, 0), h(2, 7, 1), h(3, 6, 2), h(4, 2, 4)]).flagged, false, "only 23%");
  assert.equal(judge([h(1, 20, 0), h(2, 10, 1), h(3, 6, 2)]).flagged, false, "only 3 wallets");
  assert.equal(judge([h(1, 8, 0), h(2, 7, 10), h(3, 6, 20), h(4, 5, 30), h(5, 6, 40)]).flagged, false, "spread over time");
  assert.match(sameBuyerText(same), /26% of supply is held by 4 wallets.*within 4 minutes.*one buyer/);
});
test("apply: adds a shown-only danger warning, score and level unchanged, not-flagged report untouched", () => {
  const out = { riskScore: 20, riskLevel: "low", checks: [{ check: "holders", points: 12, detail: "x" }], reasons: ["x"], buyer: { a: 1 } };
  const r = judge([h(1, 8, 0), h(2, 7, 1), h(3, 6, 2), h(4, 5, 4)]);
  const a: any = applySameBuyer(out, r);
  assert.equal(a.riskScore, 20); assert.equal(a.riskLevel, "low"); assert.equal(totalScore(a.checks), totalScore(out.checks));
  const c = a.checks.find((x: any) => x.check === "same_buyer"); assert.equal(c.shownOnly, true); assert.equal(c.points, 15);
  assert.equal(a.buyer.sameBuyerWallets, 4); assert.equal(a.buyer.sameBuyerSupplyPct, 26); assert.equal(a.buyer.a, 1);
  const w = warningsOf(a.checks, warnDetails({ checks: a.checks, buyer: a.buyer }));
  assert.equal(w[0]!.sev, "DANGER"); assert.match(w[0]!.line, /26% of supply is held by 4 wallets/);
  assert.ok(WARN.same_buyer);
  const n: any = applySameBuyer(out, judge([h(1, 1, 0), h(2, 1, 1), h(3, 1, 2), h(4, 1, 4)]));
  assert.ok(!n.checks.some((x: any) => x.check === "same_buyer")); assert.equal(n.buyer.sameBuyerWallets, 0);
  assert.equal(applySameBuyer(out, null), out);
  assert.ok(!JSON.stringify(a).match(/named|inflow|graduat|funder|winning/i));
});

// Fixture RPC: 6 token accounts (A..F). Pool owner is a program-derived (off-curve) address, so it is dropped.
const MINT = "CKPQco1aa1piwuMCWEyUHDz4UrY8nZUT4XXnPsmhpump";
const POOL_PDA = "4oVNsq2WJbd7W3yqDnq3Sp4ZsXj875D8BQvrrF8wZqLu"; // pump.fun curve PDA (off curve)
const { generateKeyPair, getAddressFromPublicKey } = await import("@solana/kit");
const WALLETS = await Promise.all([1, 2, 3, 4, 5].map(async () => getAddressFromPublicKey((await generateKeyPair()).publicKey))); // real on-curve wallet addresses
const accts = ["accA", "accB", "accC", "accD", "accE", "accPool"];
function mockFetchAndRpc(times: Record<string, number[] | "many">, calls: { rpc: string[]; helius: number }) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: any, init: any) => {
    const body = JSON.parse(init.body);
    assert.ok(String(u).includes("helius-rpc.com"), "only Helius is called");
    if (Array.isArray(body)) {
      calls.helius += body.length;
      return new Response(JSON.stringify(body.map((q: any) => { const t = times[q.params[0]]; return { id: q.id, result: t === "many" ? Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}`, blockTime: 1, err: null })) : (t ?? []).slice().sort((a, b) => b - a).map((bt, i) => ({ signature: `s${i}`, blockTime: bt, err: null })) }; })));
    }
    calls.helius += 1; calls.rpc.push(body.method);
    if (body.method === "getTokenLargestAccounts") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { value: accts.map((a, i) => ({ address: a, uiAmount: [8, 7, 6, 5, 4, 30][i] })) } }));
    if (body.method === "getMultipleAccounts") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { value: [...WALLETS, POOL_PDA].map((o) => ({ data: { parsed: { info: { owner: o } } } })) } }));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: null }));
  }) as any;
  return () => { globalThis.fetch = real; };
}
const S = (min: number) => Math.floor(T0 / 1000) + min * 60;

test("analyze: pool dropped, 2 + 1 credit per wallet, cluster flagged", async () => {
  const oldKey = process.env.HELIUS_API_KEY; process.env.HELIUS_API_KEY = "test-key"; __resetClusterGuard();
  const calls = { rpc: [] as string[], helius: 0 };
  const undo = mockFetchAndRpc({ accA: [S(0), S(50)], accB: [S(1)], accC: [S(2)], accD: [S(3)], accE: [S(300)], accPool: [S(0)] }, calls);
  try {
    const r = await analyzeSameBuyer(MINT, 100);
    assert.equal(calls.helius, 7, "2 lookups + 5 wallets, pool skipped"); assert.equal(clusterSpent(), 7); assert.ok(calls.helius <= 22);
    assert.ok(calls.rpc.includes("getTokenLargestAccounts"));
    assert.deepEqual([r!.flagged, r!.wallets, r!.supplyPct, r!.analyzed, r!.credits], [true, 4, 26, 5, 7]);
  } finally { undo(); if (oldKey === undefined) delete process.env.HELIUS_API_KEY; else process.env.HELIUS_API_KEY = oldKey; }
});
test("analyze: busy wallets (1000+ signatures) are skipped, too few wallets returns null, no key returns null", async () => {
  const oldKey = process.env.HELIUS_API_KEY; process.env.HELIUS_API_KEY = "test-key"; __resetClusterGuard();
  const calls = { rpc: [] as string[], helius: 0 };
  const undo = mockFetchAndRpc({ accA: "many", accB: "many", accC: "many", accD: [S(3)], accE: [S(300)] }, calls);
  try {
    assert.equal(await analyzeSameBuyer(MINT, 100), null);
    delete process.env.HELIUS_API_KEY; const g = process.env.GROKBOT_API_KEY; delete process.env.GROKBOT_API_KEY; assert.equal(clusterAllowed(), false); assert.equal(await analyzeSameBuyer(MINT, 100), null); if (g !== undefined) process.env.GROKBOT_API_KEY = g;
  } finally { undo(); if (oldKey === undefined) delete process.env.HELIUS_API_KEY; else process.env.HELIUS_API_KEY = oldKey; }
});
test("daily guard blocks at the cap; brand-new tokens (under 1 h) are never looked up; repeat checks hit the cache (0 extra credits)", async () => {
  const oldKey = process.env.HELIUS_API_KEY; process.env.HELIUS_API_KEY = "test-key"; __resetClusterGuard();
  const calls = { rpc: [] as string[], helius: 0 };
  const undo = mockFetchAndRpc({ accA: [S(0)], accB: [S(1)], accC: [S(2)], accD: [S(3)], accE: [S(4)] }, calls);
  try {
    assert.equal(await sameBuyerFor(MINT, 100, 0.9), null); assert.equal(calls.helius, 0);
    const a = await sameBuyerFor(MINT, 100, 5), b = await sameBuyerFor(MINT, 100, 5);
    assert.equal(calls.helius, 7); assert.deepEqual(a, b);
    assert.ok(DAILY_CREDITS <= 5000); __resetClusterGuard();
    // fill the guard to the cap
    for (let i = 0; clusterAllowed() && i < 2000; i++) { await analyzeSameBuyer(`m${i}`, 100); }
    assert.equal(clusterAllowed(), false); assert.ok(clusterSpent() <= DAILY_CREDITS);
  } finally { undo(); if (oldKey === undefined) delete process.env.HELIUS_API_KEY; else process.env.HELIUS_API_KEY = oldKey; }
});
