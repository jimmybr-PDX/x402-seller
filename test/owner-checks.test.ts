import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ownerKeyMatches, mergeChecks, pageChecks, headerKey } from "../src/lib/owner-checks.js";
const h = (k: string) => createHash("sha256").update(k).digest("hex");
test("owner key match: hashes, constant-time, header only", () => {
  const raw = ` ${h("k1")} ,${h("k2").toUpperCase()}`;
  assert.ok(ownerKeyMatches("k1", raw) && ownerKeyMatches("k2", raw));
  assert.ok(!ownerKeyMatches("nope", raw) && !ownerKeyMatches("", raw) && !ownerKeyMatches("k1", ""));
  const req = (hd: Record<string, string>) => ({ header: (n: string) => hd[n.toLowerCase()], query: { key: "k1" } }) as any;
  assert.equal(headerKey(req({ "x-owner-key": "k1" })), "k1");
  assert.equal(headerKey(req({ authorization: "Bearer k2" })), "k2");
  assert.equal(headerKey(req({})), "");
});
test("merge wallet-checks + payments, dedupe, since/limit", () => {
  const t0 = Date.parse("2026-12-19T10:00:00Z");
  const wh: any[] = [
    { w: "0xABCdef0000000000000000000000000000000001", c: "base", t: "0x" + "1".repeat(40), s: 70, at: t0, src: "x402" },
    { w: "W1", c: "solana", t: "T".repeat(0), s: 1, at: t0, src: "connected" },
    { w: "SoLpayer", c: "solana", t: "So11111111111111111111111111111111111111112", s: 20, at: t0 + 3600e3, src: "x402", r: "/rug-check", x: "sig2" },
  ];
  const pays: any[] = [
    { type: "settlement", confirmed: true, route: "GET /rug-check", payer: "0xabcdef0000000000000000000000000000000001", transaction: "0xtx1", query: "0x" + "1".repeat(40), at: new Date(t0 + 500).toISOString() },
    { type: "settlement", confirmed: true, route: "GET /token-safety", payer: "PayerOld", transaction: "sigOld", query: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", at: new Date(t0 - 86400e3).toISOString() },
    { type: "settlement", confirmed: true, route: "GET /solana-price", payer: "X", transaction: "s", query: "SOL", at: new Date(t0).toISOString() },
  ];
  const m = mergeChecks(wh, pays);
  assert.equal(m.length, 3);
  assert.equal(m[0]!.tx, "sigOld"); assert.equal(m[0]!.chain, "solana");
  assert.equal(m[1]!.payer, "0xabcdef0000000000000000000000000000000001"); assert.equal(m[1]!.route, "/rug-check"); assert.equal(m[1]!.tx, "0xtx1"); assert.equal(m[1]!.score, 70);
  assert.equal(m[2]!.tx, "sig2");
  const p = pageChecks(m, new Date(t0 - 1).toISOString(), "1");
  assert.equal(p.count, 1); assert.equal(p.more, true); assert.equal(p.total, 2);
  assert.equal(pageChecks(m, undefined, "99999").count, 3);
});
