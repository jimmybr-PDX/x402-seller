import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { probeLimiter, slimChallenge, slimBody, clientIp } from "../src/lib/probe-limit.js";
import { challengeBodyMiddleware } from "../src/lib/challenge-body.js";

const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0xabc", payTo: "0xdef", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }];
const full = { x402Version: 2, error: "Payment required", resource: { url: "https://x/price", description: "d".repeat(400), mimeType: "application/json", serviceName: "S", tags: ["a"], iconUrl: "https://i" }, accepts, extensions: { bazaar: { info: { output: "x".repeat(6000) }, schema: {} }, "builder-code": { info: {} } } };
const hdr = Buffer.from(JSON.stringify(full)).toString("base64");

test("slimChallenge keeps every payment field, drops bazaar/builder metadata, shortens description", () => {
  const s = slimChallenge(hdr)!;
  const d = JSON.parse(Buffer.from(s, "base64").toString());
  assert.equal(d.x402Version, 2);
  assert.deepEqual(d.accepts, accepts);
  assert.equal(d.resource.url, "https://x/price");
  assert.equal(d.resource.mimeType, "application/json");
  assert.ok(d.resource.description.length <= 120);
  assert.equal(d.extensions, undefined);
  assert.ok(s.length < hdr.length / 3);
  assert.equal(slimChallenge("not base64 json"), null);
  assert.equal(slimChallenge(Buffer.from('{"x":1}').toString("base64")), null);
});

test("slimBody keeps accepts + price, drops examples; other bodies untouched", () => {
  const b = { x402Version: 2, accepts, error: "payment_required", tool: "T", priceUsd: 0.01, whatYouGet: "long", exampleOutput: { a: 1 }, charged: "c" };
  const o = slimBody(b, "https://x/openapi.json") as any;
  assert.deepEqual(o.accepts, accepts);
  assert.equal(o.priceUsd, 0.01);
  assert.equal(o.exampleOutput, undefined);
  assert.equal(o.whatYouGet, undefined);
  const s = { error: "settlement_failed" };
  assert.equal(slimBody(s, "x"), s);
});

async function boot(clock: { t: number }, opts: any = {}) {
  const app = express();
  app.set("trust proxy", 1);
  const lim = probeLimiter({ openapi: "https://x/openapi.json", isPaidPath: (p) => p === "/price" || p === "/news", now: () => clock.t, ...opts });
  app.use(lim.middleware);
  app.use(challengeBodyMiddleware);
  const handler = (_q: express.Request, r: express.Response) => { r.set("payment-required", hdr).status(402).json({ error: "payment_required", tool: "T", priceUsd: 0.01, exampleOutput: { big: "y".repeat(500) } }); };
  app.get("/price", (q, r) => (q.header("payment-signature") ? r.json({ ok: 1 }) : handler(q, r)));
  app.get("/news", handler);
  app.get("/free", (_q, r) => { r.set("payment-required", hdr).status(402).json({ error: "payment_required" }); });
  const srv = app.listen(0);
  return { srv, base: "http://127.0.0.1:" + (srv.address() as AddressInfo).port, lim };
}

test("first 2 looks per route are full, then slim (still payable), other routes still full; paid + exempt untouched", async () => {
  const clock = { t: 1_000_000 };
  const { srv, base } = await boot(clock, { exempt: (q: express.Request) => /cdp-bazaar/.test(String(q.header("user-agent"))) });
  try {
    const sizes: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await fetch(base + "/price", { headers: { "user-agent": "probe-x" } });
      assert.equal(r.status, 402);
      const h = r.headers.get("payment-required")!;
      sizes.push(h.length);
      const j: any = await r.json();
      assert.deepEqual(j.accepts, accepts, "body keeps accepts");
      assert.deepEqual(JSON.parse(Buffer.from(h, "base64").toString()).accepts, accepts);
      if (i >= 2) assert.equal(j.exampleOutput, undefined); else assert.ok(j.exampleOutput);
    }
    assert.equal(sizes[0], hdr.length); assert.equal(sizes[1], hdr.length);
    assert.ok(sizes[2]! < hdr.length / 3 && sizes[3] === sizes[2]);
    const other = await fetch(base + "/news", { headers: { "user-agent": "probe-x" } });
    assert.equal(other.headers.get("payment-required"), hdr, "different route is a first look");
    const diffUa = await fetch(base + "/price", { headers: { "user-agent": "other" } });
    assert.equal(diffUa.headers.get("payment-required"), hdr);
    for (let i = 0; i < 5; i++) {
      const b = await fetch(base + "/price", { headers: { "user-agent": "cdp-bazaar/1" } });
      assert.equal(b.headers.get("payment-required"), hdr, "CDP Bazaar crawler always full");
    }
    const paid = await fetch(base + "/price", { headers: { "user-agent": "probe-x", "payment-signature": "abc" } });
    assert.equal(paid.status, 200, "payment header passes through");
    const free = await fetch(base + "/free", { headers: { "user-agent": "probe-x" } });
    for (let i = 0; i < 4; i++) { const f = await fetch(base + "/free", { headers: { "user-agent": "probe-x" } }); assert.equal(f.headers.get("payment-required"), hdr, "non-paid path never touched"); }
    void free;
  } finally { srv.close(); }
});

test("429 after maxPerClient unpaid challenges per IP+UA, tiny, with Retry-After; window resets; payers never limited", async () => {
  const clock = { t: 5_000_000 };
  const { srv, base, lim } = await boot(clock, { maxPerClient: 5, windowMs: 3_600_000 });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await fetch(base + "/price", { headers: { "user-agent": "spam" } })).status, 402);
    const r = await fetch(base + "/news", { headers: { "user-agent": "spam" } });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
    assert.equal(r.headers.get("payment-required"), null);
    const text = await r.text();
    assert.ok(text.length < 250, "tiny: " + text.length);
    assert.equal((await fetch(base + "/price", { headers: { "user-agent": "spam", "payment-signature": "x" } })).status, 200, "payer passes");
    assert.equal((await fetch(base + "/price", { headers: { "user-agent": "someone-else" } })).status, 402);
    clock.t += 3_600_001;
    const again = await fetch(base + "/price", { headers: { "user-agent": "spam" } });
    assert.equal(again.status, 402, "window reset");
    assert.equal(again.headers.get("payment-required"), hdr, "full again after reset");
    assert.equal(lim.stats.limited, 1);
  } finally { srv.close(); }
});

test("counter maps stay capped", async () => {
  const clock = { t: 1 };
  const { srv, base, lim } = await boot(clock, { maxKeys: 5 });
  try {
    for (let i = 0; i < 12; i++) await fetch(base + "/price", { headers: { "user-agent": "ua" + i } });
    assert.ok(lim._maps.perRoute.size <= 5 && lim._maps.perClient.size <= 5);
  } finally { srv.close(); }
});


test("client IP comes from edge headers / left-most X-Forwarded-For, not the changing proxy hop", async () => {
  const mk = (headers: Record<string, string>, ip = "172.70.0.9") => ({ ip, header: (n: string) => headers[n.toLowerCase()] }) as any;
  assert.equal(clientIp(mk({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" })), "1.2.3.4");
  assert.equal(clientIp(mk({ "true-client-ip": "5.6.7.8" })), "5.6.7.8");
  assert.equal(clientIp(mk({ "x-forwarded-for": "8.8.8.8, 172.70.1.1, 10.0.0.2" })), "8.8.8.8");
  assert.equal(clientIp(mk({})), "172.70.0.9");
  // same caller arriving via different Cloudflare hops still counts as one client
  const clock = { t: 1 };
  const { srv, base } = await boot(clock, { fullPerRoute: 1 });
  try {
    const h = (hop: string) => ({ "user-agent": "bot", "x-forwarded-for": "7.7.7.7, " + hop });
    assert.equal((await fetch(base + "/price", { headers: h("172.70.0.1") })).headers.get("payment-required"), hdr);
    const second = await fetch(base + "/price", { headers: h("172.71.0.2") });
    assert.ok(second.headers.get("payment-required")!.length < hdr.length / 3, "slim on the second look from a different edge hop");
  } finally { srv.close(); }
});
