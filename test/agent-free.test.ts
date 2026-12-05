import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import express from "express";
import type { AddressInfo } from "node:net";
import { agentFreeMiddleware, type AgentFreeDeps } from "../src/lib/agent-free-http.js";
import { __resetAgentFree, agentEligible, agentFreeCap, agentFreeStats, agentKey, claimAgentFree, dangerHint, refundAgentFree } from "../src/lib/agent-free.js";
import { __resetShare, primeShare } from "../src/lib/rugradar-share.js";
import { registerRugradarWeb, __resetFree } from "../src/lib/rugradar-web.js";

const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const MINT2 = "So11111111111111111111111111111111111111112";
const EVM = "0x532f27101965dd16442E59d40670FaF5eBB142E4";
const UA = "my-agent/1.0 (python-httpx)";
let runs = 0, failNext = false, delayMs = 0;
beforeEach(() => { delete process.env.RUGRADAR_AGENT_FREE_DAILY_CAP; __resetAgentFree(); __resetShare(); runs = 0; failNext = false; delayMs = 0; });

async function start(over: Partial<AgentFreeDeps> = {}) {
  const app = express(); app.set("trust proxy", 1);
  // Mimic the x402 middleware: unpaid -> 402 JSON body; with a payment header -> "paid" content.
  const paid = (req: express.Request, res: express.Response) => { if (req.header("payment-signature")) { res.json({ paid: true }); return; } res.status(402).json({ error: "payment_required", tool: "RugRadar", priceUsd: 0.01 }); };
  app.use(agentFreeMiddleware({
    paths: new Set(["/rug-check", "/token-safety", "/honeypot-check"]), priceUsd: "0.01",
    run: async (token, chain) => { runs++; if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); if (failNext) { failNext = false; throw new Error("rpc down"); } return { product: "RugRadar", token, chain, riskScore: 42, riskLevel: "medium", reasons: ["x"] }; },
    resolveChain: async (_t, c) => c || "solana", decorate: () => ({ tensionLine: null }), errorKind: () => "other", ...over,
  }));
  for (const p of ["/rug-check", "/token-safety", "/honeypot-check"]) app.get(p, paid);
  const srv = app.listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const get = (path: string, ip: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers: { "x-forwarded-for": ip, "user-agent": UA, ...headers } });
  return { srv, base, get };
}
const close = (srv: any) => { srv.closeAllConnections(); srv.close(); };
const share = (token: string, n: number, chain = "solana") => primeShare({ token, chain, name: "T", score: 70, level: "high", label: "HIGH RISK", warnings: Array.from({ length: Math.min(3, n) }, (_, i) => ({ severity: "DANGER" as const, title: `secret warning ${i}` })), more: Math.max(0, n - 3), facts: [] });

test("first free call per IP gets the full report with no payment; second same IP same day gets 402 saying it is used", async () => {
  const { srv, get } = await start();
  try {
    const a = await get(`/rug-check?token=${MINT}`, "1.1.1.1"); assert.equal(a.status, 200);
    const j = await a.json(); assert.equal(j.paidWith, "free_agent_report"); assert.equal(j.riskScore, 42); assert.equal(j.freeReport.used, true); assert.equal(runs, 1);
    const b = await get(`/rug-check?token=${MINT2}`, "1.1.1.1"); assert.equal(b.status, 402);
    const bj = await b.json(); assert.match(bj.freeReport, /1 free full report per agent per day \(up to 50 free a day across all agents\), then \$0\.01 per check\./); assert.match(bj.freeReport, /Free report used for today/);
    const c = await get(`/honeypot-check?token=${MINT2}`, "1.1.1.1"); assert.equal(c.status, 402); // shared across the three routes
    const d = await get(`/rug-check?token=${MINT2}`, "2.2.2.2"); assert.equal(d.status, 200); // another agent still gets one
    assert.equal(runs, 2);
  } finally { close(srv); }
});

test("a 51st agent is refused when the 50 cap is used up; env var changes the cap; cap 0 turns it off", async () => {
  const { srv, get } = await start();
  try {
    assert.equal(agentFreeCap(), 50);
    for (let i = 1; i <= 50; i++) assert.equal((await get(`/token-safety?token=${MINT}`, `10.0.0.${i}`)).status, 200, `agent ${i}`);
    const over = await get(`/token-safety?token=${MINT}`, "10.0.1.1"); assert.equal(over.status, 402);
    assert.match((await over.json()).freeReport, /Today's free reports are used up/);
    assert.equal(runs, 50); assert.equal(agentFreeStats().today.given, 50); assert.equal(agentFreeStats().today.deniedCap, 1);
    process.env.RUGRADAR_AGENT_FREE_DAILY_CAP = "51"; assert.equal((await get(`/token-safety?token=${MINT}`, "10.0.1.2")).status, 200);
    process.env.RUGRADAR_AGENT_FREE_DAILY_CAP = "0"; assert.equal((await get(`/token-safety?token=${MINT}`, "10.0.1.3")).status, 402);
  } finally { close(srv); }
});

test("failed free check is refunded: the agent keeps its free report and the cap slot is freed", async () => {
  process.env.RUGRADAR_AGENT_FREE_DAILY_CAP = "1";
  const { srv, get } = await start();
  try {
    failNext = true; const bad = await get(`/rug-check?token=${MINT}`, "3.3.3.3"); assert.equal(bad.status, 503);
    assert.match((await bad.json()).message, /did not use your free report/);
    assert.equal(agentFreeStats().today.refunded, 1);
    const other = await get(`/rug-check?token=${MINT}`, "4.4.4.4"); assert.equal(other.status, 200); // the cap of 1 was freed, then used here
    const again = await get(`/rug-check?token=${MINT}`, "3.3.3.3"); assert.equal(again.status, 402); // cap now used by 4.4.4.4
    assert.match((await again.json()).freeReport, /used up/);
  } finally { close(srv); }
  __resetAgentFree(); delete process.env.RUGRADAR_AGENT_FREE_DAILY_CAP;
  const s2 = await start();
  try {
    failNext = true; assert.equal((await s2.get(`/rug-check?token=${MINT}`, "3.3.3.3")).status, 503);
    assert.equal((await s2.get(`/rug-check?token=${MINT}`, "3.3.3.3")).status, 200); // same agent retries and still gets its free one
    // bad input does not use it either (not a token shape: falls through to the normal 402, no claim)
    assert.equal((await s2.get(`/rug-check?token=nope`, "5.5.5.5")).status, 402); assert.equal((await s2.get(`/rug-check?token=${MINT}`, "5.5.5.5")).status, 200);
  } finally { close(s2.srv); }
});

test("two parallel calls from one agent get one free report", async () => {
  delayMs = 60; const { srv, get } = await start();
  try {
    const r = await Promise.all([get(`/rug-check?token=${MINT}`, "6.6.6.6"), get(`/rug-check?token=${MINT2}`, "6.6.6.6")]);
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 402]);
  } finally { close(srv); }
});

test("no free report for crawlers, directory probes, pingers, empty/bot UAs, HEAD, or our own MCP self-fetch", async () => {
  const { srv, get, base } = await start();
  try {
    for (const ua of ["x402scan", "Coinbase-CDP-Bazaar/1.0", "UptimeRobot/2.0", "Googlebot/2.1", "", "rugradar-mcp-self (self)"]) {
      const r = await get(`/rug-check?token=${MINT}`, "7.7.7.7", { "user-agent": ua }); assert.equal(r.status, 402, `UA "${ua}"`);
      const j = await r.json(); assert.match(j.freeReport, /1 free full report per agent per day/); assert.doesNotMatch(j.freeReport, /used for today|available/);
    }
    assert.equal((await fetch(`${base}/rug-check?token=${MINT}`, { method: "HEAD", headers: { "x-forwarded-for": "7.7.7.7", "user-agent": UA } })).status, 402);
    assert.equal(runs, 0);
    assert.equal(agentEligible("GET", UA, true), false); assert.equal(agentEligible("HEAD", UA), false); assert.equal(agentEligible("GET", UA), true);
    assert.equal((await get(`/rug-check?token=${MINT}`, "7.7.7.7")).status, 200); // a real client from the same IP is unaffected
  } finally { close(srv); }
});

test("paid x402 (payment header) is never intercepted and does not touch free counters", async () => {
  const { srv, get } = await start();
  try {
    const r = await get(`/rug-check?token=${MINT}`, "8.8.8.8", { "payment-signature": "abc" }); assert.equal(r.status, 200); assert.deepEqual(await r.json(), { paid: true });
    assert.equal(runs, 0); assert.equal(agentFreeStats().today.given ?? 0, 0);
    assert.equal((await get(`/rug-check?token=${MINT}`, "8.8.8.8")).status, 200); // free one still available afterwards
  } finally { close(srv); }
});

test("danger hint: vague range from cache only, never exact, never runs a check", async () => {
  const { srv, get } = await start();
  try {
    assert.equal((await get(`/rug-check?token=${MINT}`, "9.0.0.1")).status, 200); runs = 0; // use up the free one for this IP
    const body = async (token: string, chain = "") => (await (await get(`/rug-check?token=${token}${chain ? `&chain=${chain}` : ""}`, "9.0.0.1")).json());
    let j = await body(MINT2); assert.equal(j.dangerHint, undefined); // nothing cached: no hint
    share(MINT2, 5); j = await body(MINT2); assert.equal(j.dangerHint, "RugRadar found 3 or more danger signs on this token in its last check.");
    share(MINT2, 2); j = await body(MINT2); assert.equal(j.dangerHint, "RugRadar found 1-2 danger signs on this token in its last check.");
    share(MINT2, 1); j = await body(MINT2); assert.match(j.dangerHint, /1-2 danger signs/);
    share(MINT2, 0); j = await body(MINT2); assert.equal(j.dangerHint, "RugRadar found no major danger signs on this token in its last check.");
    share(EVM, 4, "bnb"); j = await body(EVM); assert.match(j.dangerHint, /3 or more/); // 0x token without chain: looks through the EVM caches only
    share(MINT2, 7); j = await body(MINT2); const txt = JSON.stringify(j);
    assert.ok(!/secret warning/.test(txt) && !/\b7\b/.test(txt.replace(/0\.01/g, "")) && !/"more"|warnings"/.test(txt), "no exact count or warning titles");
    assert.equal(runs, 0, "hints never start a check"); assert.ok(!/safe\b/i.test(j.dangerHint) || /no major/.test(j.dangerHint));
    assert.equal(dangerHint("", "solana"), null);
    assert.ok(agentFreeStats().today.hintsShown >= 5);
  } finally { close(srv); }
});

test("day logic: Pacific midnight resets; map stays bounded; refund after rollover is ignored; IPv6 is grouped", () => {
  const d1 = Date.parse("2026-12-04T23:30:00-08:00"), d2 = Date.parse("2026-12-05T00:05:00-08:00");
  const c = claimAgentFree("1.2.3.4", d1); assert.ok(c.ok);
  assert.equal(claimAgentFree("1.2.3.4", d1 + 1000).ok, false);
  assert.equal(claimAgentFree("1.2.3.4", d2).ok, true); // next Pacific day
  refundAgentFree(c, d2 + 1); // stale claim from yesterday: ignored
  assert.equal(claimAgentFree("1.2.3.4", d2 + 2000).ok, false);
  assert.equal(agentKey("::ffff:9.9.9.9"), "9.9.9.9"); assert.equal(agentKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), agentKey("2001:db8:1:2:1111:2222:3333:4444")); assert.equal(agentKey("unknown"), null); assert.equal(claimAgentFree("unknown", d2).ok, false);
  const stats = agentFreeStats(d2); assert.equal(stats.today.day, "2026-12-05");
});

test("MCP rug_check / honeypot_check: free report once per agent, then payment_required that says so; refund on failure; crawler UA gets none", async () => {
  __resetFree(); let fail = false; const calls: string[] = [];
  const app = express(); app.use(express.json()); app.set("trust proxy", 1);
  app.get("/rug-check", (_q, r) => { r.status(402).json({}); });
  const srv = app.listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  registerRugradarWeb(app, { publicUrl: base, port: 0, priceUsd: "0.01", speed: null,
    rugCheck: async (t: string) => { calls.push(t); if (fail) { fail = false; throw new Error("rpc down"); } return { product: "RugRadar", chain: "solana", token: t, riskScore: 55, riskLevel: "medium", reasons: [], checks: [], facts: {} }; },
    spend: async () => null, refund: async () => {} } as any);
  try {
    const rpc = (name: string, token: string, ip: string, ua = UA) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, "user-agent": ua }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { token, chain: "solana" } } }) }).then((r) => r.json()) as Promise<any>;
    fail = true; const f = await rpc("rug_check", MINT, "11.0.0.1"); assert.equal(f.result.isError, true); assert.match(f.result.structuredContent.error, /did not use your free report/);
    const a = await rpc("rug_check", MINT, "11.0.0.1"); assert.equal(a.result.isError, false); assert.equal(a.result.structuredContent.paidWith, "free_agent_report"); assert.equal(a.result.structuredContent.riskScore, 55);
    const b = await rpc("honeypot_check", MINT2, "11.0.0.1"); assert.equal(b.result.isError, true); assert.equal(b.result.structuredContent.error, "payment_required"); assert.match(b.result.structuredContent.freeReport, /Free report used for today/);
    share(MINT2, 3); const b2 = await rpc("rug_check", MINT2, "11.0.0.1"); assert.match(b2.result.structuredContent.dangerHint, /3 or more/);
    const n = calls.length; const cr = await rpc("rug_check", MINT, "11.0.0.9", "x402scan"); assert.equal(cr.result.structuredContent.error, "payment_required"); assert.equal(calls.length, n);
    const d = await rpc("rug_check", MINT2, "11.0.0.2"); assert.equal(d.result.isError, false); // a different agent
  } finally { close(srv); }
});

test("server wiring: separate from the web check, mounted after credit keys and before payments, /stats shows agentFree, copy says it plainly", () => {
  const server = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const iCredit = server.indexOf("RugRadar credit keys: spend one prepaid credit"), iFree = server.indexOf("app.use(agentFreeMiddleware("), iGuard = server.indexOf("Guard rails + accurate settlement logging"), iPay = server.indexOf("app.use(paymentMiddlewareFromHTTPServer(mwView))");
  assert.ok(iCredit > 0 && iCredit < iFree && iFree < iGuard && iGuard < iPay, "order");
  assert.match(server, /agentFree: agentFreeStats\(\)/);
  assert.match(server, /res\.locals\.wasHead = true/);
  assert.match(server, /1 free full report\/agent\/day \(\$\{agentFreeCap\(\)\}\/day total\)/);
  const web = fs.readFileSync(new URL("../src/lib/rugradar-web.ts", import.meta.url), "utf8");
  assert.match(web, /1 free full report per agent per day \(up to \$\{agentFreeCap\(\)\} free a day across all agents\)/);
  assert.ok(!/freeAllowance\(|useFree\(/.test(fs.readFileSync(new URL("../src/lib/agent-free.ts", import.meta.url), "utf8")), "separate counters from the web free check");
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8"); assert.match(readme, /RUGRADAR_AGENT_FREE_DAILY_CAP/); assert.match(readme, /1 free full report per agent per day \(up to 50 free a day across all agents\), then \$0\.01 per check/);
  const priv = /named wallet|inflow|graduation|winning wallet|known-?good|creator family|name history|coinFactory/i;
  for (const f of ["agent-free.ts", "agent-free-http.ts"]) assert.ok(!priv.test(fs.readFileSync(new URL(`../src/lib/${f}`, import.meta.url), "utf8")), f);
});
