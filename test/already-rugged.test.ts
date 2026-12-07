import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreSolana, finalizeReport, type Facts } from "../src/lib/rug.js";
import { isAlreadyRugged, alreadyRuggedReason, ALREADY_RUGGED_VERDICT, RUGGED_DROP_PCT, SCORE_VERSION, HARD_STOP_CHECKS, totalScore } from "../src/lib/rug-score.js";
import { limitedReport, WARN } from "../src/lib/rugradar-web.js";

const base: Facts = { mint: "M", decimals: 6, supply: 1e9, mintAuthority: null, freezeAuthority: null, token2022: false, top1Pct: 5, top10Pct: 20, liquidityUsd: 2000, priceUsd: 0.000001, pairs: 1, lpNote: null, ageHours: 24, creator: "C", funder: null, priorLaunches: 0, priorDead: 0, creatorFlagged: false, funderFlagged: false, unknown: [] };
const ex = (signals: Record<string, unknown> = {}, checks: { check: string; points: number; detail: string }[] = []) => ({ signals, checks, unknown: [] as string[], ms: 1 });

test("isAlreadyRugged requires both 24h drops at or below -95; missing values never fire", () => {
  assert.equal(RUGGED_DROP_PCT, 95);
  assert.equal(isAlreadyRugged(-95, -95), true);
  assert.equal(isAlreadyRugged(-99.9, -99), true);
  assert.equal(isAlreadyRugged(-94.9, -99), false);
  assert.equal(isAlreadyRugged(-99, -94.9), false);
  assert.equal(isAlreadyRugged(-99, null), false);
  assert.equal(isAlreadyRugged(undefined, -99), false);
  assert.equal(isAlreadyRugged("n/a", -99), false);
  assert.equal(isAlreadyRugged(5, 5), false);
});

test("scoreSolana: both -95%+ -> 100, DEAD verdict, short warning; one-sided or healthy does not fire", () => {
  const dead = scoreSolana({ ...base, extra: ex({ priceChange24hPct: -99.94, liquidityChange24hPct: -99 }) });
  assert.equal(dead.score, 100);
  assert.equal(dead.level, "high");
  assert.ok(dead.reasons[0]!.check === "already_rugged" && dead.reasons[0]!.points === 100);
  assert.match(dead.reasons[0]!.detail, /DEAD, already rugged, do not buy/);
  assert.match(dead.reasons[0]!.detail, /99%/);
  assert.ok(HARD_STOP_CHECKS.includes("already_rugged"));

  const liqOnly = scoreSolana({ ...base, extra: ex({ priceChange24hPct: -40, liquidityChange24hPct: -99 }) });
  assert.ok(!liqOnly.reasons.some((x) => x.check === "already_rugged"));
  assert.ok(liqOnly.score < 100);

  const priceOnly = scoreSolana({ ...base, extra: ex({ priceChange24hPct: -99, liquidityChange24hPct: -80 }) });
  assert.ok(!priceOnly.reasons.some((x) => x.check === "already_rugged"));

  const healthy = scoreSolana({ ...base, liquidityUsd: 2_000_000, extra: ex({ priceChange24hPct: 1.2, liquidityChange24hPct: -3 }) });
  assert.ok(!healthy.reasons.some((x) => x.check === "already_rugged"));
  assert.ok(healthy.score < 50);

  const unknown = scoreSolana({ ...base, extra: ex({}) });
  assert.ok(!unknown.reasons.some((x) => x.check === "already_rugged"));
});

test("finalizeReport and the free check keep the DEAD verdict and a 100 score", () => {
  const scored = scoreSolana({ ...base, extra: ex({ priceChange24hPct: -99, liquidityChange24hPct: -96 }) });
  const full = finalizeReport({ product: "RugRadar", chain: "solana", token: "M", riskScore: scored.score, riskLevel: scored.level, verdict: "Multiple high-risk patterns found.", checks: scored.reasons, reasons: scored.reasons.map((x) => x.detail), facts: base, confidence: "high" });
  assert.equal(full.riskScore, 100);
  assert.equal(full.verdict, ALREADY_RUGGED_VERDICT);
  const lim = limitedReport(full);
  assert.equal(lim.riskScore, 100);
  assert.equal(lim.verdict, ALREADY_RUGGED_VERDICT);
  assert.equal(WARN.already_rugged![0], "DEAD, do not buy");
  assert.match(WARN.already_rugged![1]!, /95%/);
});

test("alreadyRuggedReason is a 100-point hard stop and does not change totalScore cap", () => {
  const r = alreadyRuggedReason(-99.4, -97.2);
  assert.equal(r.check, "already_rugged");
  assert.equal(r.points, 100);
  assert.equal(totalScore([r, { check: "deployer_history", points: 25 }]), 100);
  assert.equal(SCORE_VERSION, 3);
});
