import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tokenAddressInQuery, runTokenReport, type TokenReportDeps } from "../src/lib/report-token.js";

const SOLM = "CKPQco1aa1piwuMCWEyUHDz4UrY8nZUT4XXnPsmhpump", EVM = "0x4200000000000000000000000000000000000006";

test("token address detection: bare addresses, one address in a sentence; plain topics unchanged", () => {
  assert.equal(tokenAddressInQuery(SOLM), SOLM);
  assert.equal(tokenAddressInQuery("  " + SOLM + " "), SOLM);
  assert.equal(tokenAddressInQuery(EVM), EVM);
  assert.equal(tokenAddressInQuery("is " + SOLM + " safe to buy?"), SOLM);
  for (const q of ["What is the Model Context Protocol?", "history of the transistor", "pneumonoultramicroscopicsilicovolcanoconiosis", "how does a heat pump work", "0x1234", SOLM + " and " + EVM, "abcdefghijkmnopqrstuvwxyzabcdefgh"]) {
    assert.equal(tokenAddressInQuery(q), q === "abcdefghijkmnopqrstuvwxyzabcdefgh" ? q : null, q);
  }
});

const deps = (over: Partial<TokenReportDeps> = {}): TokenReportDeps => ({
  resolveChain: async (_t, c) => c || "solana",
  check: async (t, c) => ({ product: "RugRadar", token: t, chain: c, riskScore: 33, riskLevel: "medium" }),
  decorate: () => ({ freeFacts: ["x"] }),
  classify: () => "other",
  ...over,
});

test("brand-new token: 200 with the rug-check result, not a research 422", async () => {
  const r = await runTokenReport(SOLM, "", deps());
  assert.equal(r.status, 200);
  const b = r.body as any;
  assert.equal(b.riskScore, 33); assert.equal(b.token, SOLM); assert.equal(b.routedFrom, "/report"); assert.equal(b.chain, "solana");
});

test("failures are uncharged 4xx/5xx (payment cancelled)", async () => {
  const e422 = await runTokenReport(SOLM, "", deps({ check: async () => ({ error: "no_data", message: "nothing yet" }) }));
  assert.equal(e422.status, 422); assert.match((e422.body as any).message, /not charged/i);
  const e400 = await runTokenReport(SOLM, "", deps({ check: async () => { throw new Error("bad mint"); }, classify: () => "input" }));
  assert.equal(e400.status, 400);
  const e503 = await runTokenReport(SOLM, "", deps({ check: async () => { throw new Error("busy"); }, classify: () => "busy" }));
  assert.equal(e503.status, 503); assert.equal(e503.retryAfter, true);
  const eo = await runTokenReport(SOLM, "", deps({ check: async () => { throw new Error("boom"); } }));
  assert.equal(eo.status, 503); assert.match((eo.body as any).message, /not charged/i);
});

const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");

test("/report handler checks for a token address before the research brief; price unchanged", () => {
  const h = src.slice(src.indexOf('app.get("/report"'), src.indexOf('app.get("/read"'));
  assert.ok(h.indexOf("tokenAddressInQuery(q)") > 0 && h.indexOf("tokenAddressInQuery(q)") < h.indexOf("researchBrief(q"));
  assert.match(h, /paidRugCheck/);
  assert.match(src, /const REPORT_PRICE = process\.env\.REPORT_PRICE \?\? "\$0\.01";/);
});

test("rug-check, token-safety and solana-price listing text no longer names pump.fun", () => {
  for (const from of ['"GET /solana-price": {', '"GET /rug-check": {', '"GET /token-safety": {']) {
    const i = src.indexOf(from), j = src.indexOf('"GET /', i + 10);
    assert.ok(i > 0 && j > i, from);
    assert.ok(!/pump\.fun/i.test(src.slice(i, j)), from + " still names pump.fun");
  }
  assert.ok(!/pump\.fun/i.test(readFileSync(new URL("../src/lib/rugradar-skill.ts", import.meta.url), "utf8")));
});
