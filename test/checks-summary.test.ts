import test from "node:test";
import assert from "node:assert/strict";
import { checksSummary, SOLANA_CHECKS, EVM_CHECKS } from "../src/lib/checks-summary.js";
import { finalizeReport } from "../src/lib/rug.js";
import { limitedReport } from "../src/lib/rugradar-web.js";

const c = (check: string, points: number, detail = "") => ({ check, points, detail });

test("registry sizes: Solana 36, EVM 30, no established, no duplicates", () => {
  assert.equal(SOLANA_CHECKS.length, 36);
  assert.equal(EVM_CHECKS.length, 30);
  assert.equal(new Set(SOLANA_CHECKS).size, 36);
  assert.equal(new Set(EVM_CHECKS).size, 30);
  assert.ok(!SOLANA_CHECKS.includes("established" as any) && !EVM_CHECKS.includes("established" as any));
});

test("Solana launchpad token: flagged + passed + couldn't check = run", () => {
  const r = {
    chain: "solana", checks: [c("mint_authority", 0), c("freeze_authority", 35), c("holders", 0), c("liquidity", 20), c("age", 8), c("deployer_history", 25), c("dev_sold", 20), c("snipers", 12)],
    unknownSignals: [],
    facts: { mintAuthority: null, freezeAuthority: "F", top10Pct: 20, liquidityUsd: 208, ageHours: 0.03, creator: "C", funder: "FU", priorLaunches: 780, marketUnknown: false, volume24hUsd: 5000, buys24h: 40, sells24h: 30 },
    buyer: { sellRoute: "launchpad curve only", sellPriceImpactPct: 3, token2022Extensions: [], isSus: false, devHoldingPct: 0, organicLabel: "medium", liquidityChange24hPct: 0, marketCapUsd: 6000,
      closable: false, balanceMutableAuthority: false, metadataMutable: false, lpBurnPct: [],
      devSoldPctOfBought: 100, sniperSupplyPct10s: 30, bundledSupplyPctLaunchSlot: 5, firstMinute: { buyers: 8, trades: 20, buySol: 3, sellSol: 1 }, sniperStillHoldPct: 5, knownSnipersEarly: 0, creatorFirstSellAfterSec: 33 },
  };
  const s = checksSummary(r)!;
  assert.equal(s.run, 36);
  assert.equal(s.flagged + s.passed + s.couldNotCheck, s.run);
  assert.equal(s.flagged, 6);
  assert.ok(s.couldNotCheck >= 1); // no LP-token pool: lp_unlocked does not apply
  assert.equal(s.passedChecks.length, s.passed);
  assert.match(s.line, /^36 checks run: 6 red flags, \d+ passed, \d+ couldn't check$/);
});

test("Solana non-launchpad: launch-history checks count as couldn't check, never passed", () => {
  const base = { chain: "solana", checks: [c("mint_authority", 0)], unknownSignals: [], facts: { top10Pct: 10, liquidityUsd: 1e6, ageHours: 5000, creator: "C", funder: null, marketUnknown: false },
    buyer: { launchAnalysis: "not a pump.fun launch", sellRoute: true, sellPriceImpactPct: 0.1, token2022Extensions: [], isSus: false } };
  const s = checksSummary(base)!;
  const launch = ["Dev sold", "Snipers", "Bundled buys", "Creator selling fast", "First-minute selling", "First-minute buyers", "Snipers still holding", "Known sniper wallets"];
  for (const n of launch) assert.ok(!s.passedChecks.includes(n), n);
  assert.ok(s.couldNotCheck >= 8);
  assert.equal(s.flagged + s.passed + s.couldNotCheck, s.run);
});

test("EVM token: flagged + passed + couldn't check = run; missing sell quote = couldn't check", () => {
  const r = {
    chain: "base", checks: [c("honeypot", 0), c("tax", 25), c("owner_control", 30), c("liquidity", 0), c("age", 0)], unknownSignals: [],
    facts: { holderCount: 1200, liquidityUsd: 80000, ageHours: 300, marketUnknown: false, volume24hUsd: 20000, buys24h: 100, sells24h: 90,
      buyer: { honeypot: false, cannotSellAll: false, buyTaxPct: 2, sellTaxPct: 12, mintable: false, personalTaxModifiable: false, selfDestruct: false, airdropScamPattern: false, hiddenOwner: false,
        canTakeBackOwnership: false, transferPausable: true, blacklist: false, taxModifiable: false, ownerCanChangeBalance: false, whitelist: false, openSource: true, tradingCooldown: false, proxy: false, externalCall: false,
        creatorEarlierHoneypots: 0, creatorHoldingPct: 3, lpLockedOrBurnedPct: 90, marketCapUsd: 500000 } },
  };
  const s = checksSummary(r)!;
  assert.equal(s.run, 30);
  assert.equal(s.flagged, 2);
  assert.equal(s.flagged + s.passed + s.couldNotCheck, s.run);
  assert.ok(!s.passedChecks.includes("Can it be sold")); // no sell quote
  assert.ok(s.passedChecks.includes("Liquidity locked or burned"));
  assert.equal(s.line, `30 checks run: 2 red flags, ${s.passed} passed, ${s.couldNotCheck} couldn't check`);
});

test("finalizeReport attaches checksSummary; limited free report keeps it", () => {
  const full = finalizeReport({ chain: "solana", token: "T", riskScore: 0, riskLevel: "low", checks: [c("mint_authority", 0)], reasons: [], facts: { top10Pct: 5, liquidityUsd: 50000, ageHours: 100 }, buyer: null });
  assert.ok(full.checksSummary);
  assert.equal(full.checksSummary.run, 36);
  const lim = limitedReport(full);
  assert.deepEqual(lim.checksSummary, full.checksSummary);
});
