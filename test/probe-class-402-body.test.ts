import test from "node:test";
import assert from "node:assert/strict";
import { classify, isProbeAgent } from "../src/lib/traffic.js";
import { challengeFromHeader, withChallenge } from "../src/lib/challenge-body.js";

test("probe/monitor agents are recognised; plain clients are not", () => {
  for (const ua of ["CarbonMonitor/1.0", "lumiere-paycheck-prober", "alalanet-prober/2", "BotsRated-probe", "addrbook-probe", "api-hub-observer", "nohumans.directory-probe", "x402pulse-prober", "ainet-probe"]) {
    assert.equal(isProbeAgent(ua), true, ua);
    assert.equal(classify("GET", ua).klass, "client", `${ua}: classify() itself unchanged (free-report eligibility)`);
  }
  for (const ua of ["node", "python-requests/2.31", "curl/8.0", "Mozilla/5.0", "algebra-executor"]) assert.equal(isProbeAgent(ua), false, ua);
});

const challenge = { x402Version: 2, error: "Payment required", resource: { url: "https://x/price" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "5000" }] };
const hdr = Buffer.from(JSON.stringify(challenge)).toString("base64");

test("402 JSON body gets x402Version + accepts copied from the header", () => {
  const body = { error: "payment_required", tool: "Price", priceUsd: 0.005 };
  const out = withChallenge(body, hdr) as any;
  assert.equal(out.x402Version, 2);
  assert.deepEqual(out.accepts, challenge.accepts);
  assert.equal(out.tool, "Price");
  assert.equal(out.priceUsd, 0.005);
  assert.equal((body as any).accepts, undefined, "input not mutated");
});

test("other bodies, html, and bad headers are left alone", () => {
  const settle = { error: "settlement_failed" };
  assert.equal(withChallenge(settle, hdr), settle);
  assert.equal(withChallenge("<html>", hdr), "<html>");
  const b = { error: "payment_required" };
  assert.equal(withChallenge(b, "not-base64-json"), b);
  assert.equal(challengeFromHeader(undefined), null);
});

import express from "express";
import type { AddressInfo } from "node:net";
import { challengeBodyMiddleware } from "../src/lib/challenge-body.js";
import { gzipMiddleware } from "../src/lib/gzip.js";

test("middleware: JSON 402 body mirrors header; header unchanged; browser HTML untouched", async () => {
  const app = express();
  app.use(gzipMiddleware);
  app.use(challengeBodyMiddleware);
  app.get("/price", (_q, r) => { r.set("payment-required", hdr).status(402).json({ error: "payment_required", priceUsd: 0.005 }); });
  app.get("/html", (_q, r) => { r.set("payment-required", hdr).status(402).type("html").send("<html>pay</html>"); });
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    for (const enc of ["identity", "gzip"]) {
      const r = await fetch(`${base}/price`, { headers: { "accept-encoding": enc } });
      const j: any = await r.json();
      assert.equal(r.status, 402);
      assert.equal(r.headers.get("payment-required"), hdr, "header unchanged");
      assert.equal(j.x402Version, 2);
      assert.deepEqual(j.accepts, challenge.accepts);
      assert.equal(j.priceUsd, 0.005);
    }
    const h = await fetch(`${base}/html`);
    assert.equal(await h.text(), "<html>pay</html>");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

import { recordRequest, trafficStats } from "../src/lib/traffic.js";

test("/stats: probe 402s counted as probe, not client; a probe that pays counts as client", () => {
  const before: any = trafficStats(["/price"], true);
  const b = before.today.routes["/price"]?.unpaid402?.byClass ?? {};
  recordRequest("/price", "GET", "CarbonMonitor/1.0", "9.9.9.1", "unpaid402", false);
  recordRequest("/price", "GET", "lumiere-paycheck-prober", "9.9.9.2", "unpaid402", false);
  recordRequest("/price", "GET", "node", "9.9.9.3", "unpaid402", false);
  recordRequest("/price", "GET", "alalanet-prober", "9.9.9.4", "paid200", true);
  const after: any = trafficStats(["/price"], true);
  const a = after.today.routes["/price"].unpaid402.byClass;
  assert.equal((a.probe ?? 0) - (b.probe ?? 0), 2);
  assert.equal((a.client ?? 0) - (b.client ?? 0), 1);
  const agents = after.topAgentsToday.map((x: any) => `${x.class}:${x.agent}`);
  assert.ok(agents.includes("probe:CarbonMonitor"), agents.join(","));
  assert.ok(agents.includes("client:alalanet-prober"), "paid attempt stays client");
});
