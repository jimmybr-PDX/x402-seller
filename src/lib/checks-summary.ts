/**
 * Checks-run count for a RugRadar report (additive; never changes the score).
 * For each danger check in the chain's registry, decide: flagged (in checks with points > 0, or a steal-power
 * check zeroed by "counted once"), could-not-check (source missing, or the check does not apply to this token,
 * e.g. launch-history checks on a token that is not a launchpad launch), else passed.
 * "established" is not a danger check and is excluded. Danger wording only: no private signals.
 */

export type CheckStatus = "flagged" | "passed" | "couldNotCheck";
export type ChecksSummary = { run: number; flagged: number; passed: number; couldNotCheck: number; passedChecks: string[]; line: string };

/** Solana danger checks (36): scoreFacts 8 + solanaExtra 20 + GoPlus-Solana 4 + market 3 + dead_token. */
export const SOLANA_CHECKS = [
  "mint_authority", "freeze_authority", "holders", "liquidity", "age", "deployer_history", "known_pattern", "shared_funder",
  "sell_route", "sell_impact", "permanent_delegate", "transfer_fee", "transfer_hook", "transfer_control", "jupiter_sus", "dev_holding",
  "liquidity_vs_mcap", "liquidity_drop", "inorganic_volume", "no_socials",
  "balance_mutable", "closable", "metadata_mutable", "lp_unlocked",
  "dev_sold", "snipers", "bundled", "creator_fast_sell", "first_minute_selling", "first_minute_thin", "snipers_holding", "known_snipers",
  "heavy_selling", "only_buys", "thin_trading", "dead_token",
] as const;
/** EVM danger checks (30): scoreEvm 23 + EVM sell quote 2 + market 4 + dead_token. */
export const EVM_CHECKS = [
  "honeypot", "tax", "owner_change_balance", "fake_token", "mint_function", "personal_tax", "selfdestruct", "airdrop_scam", "deployer_history",
  "owner_control", "cannot_buy", "dev_holding", "whitelist", "holders", "lp_unlocked", "lp_short_lock", "anti_whale", "external_call",
  "liquidity", "unverified", "trading_cooldown", "proxy", "age",
  "sell_route", "sell_impact",
  "heavy_selling", "only_buys", "thin_trading", "liquidity_vs_mcap", "dead_token",
] as const;

const NAMES: Record<string, string> = {
  dead_token: "Dead token",
  mint_authority: "Mint authority",
  mint_function: "Hidden mint function",
  freeze_authority: "Freeze authority",
  holders: "Top-holder concentration",
  liquidity: "Liquidity",
  age: "Token age",
  sell_route: "Can it be sold",
  sell_impact: "Sell price impact",
  honeypot: "Honeypot",
  tax: "Buy/sell tax",
  owner_control: "Owner control",
  unverified: "Contract code verified",
  proxy: "Proxy contract",
  lp_unlocked: "Liquidity locked or burned",
  permanent_delegate: "Permanent delegate",
  balance_mutable: "Balance-changing authority",
  closable: "Closable mint",
  transfer_fee: "Transfer fee",
  transfer_hook: "Transfer hook",
  transfer_control: "Transfer control (frozen/paused)",
  metadata_mutable: "Name and image changeable",
  dev_holding: "Dev bag",
  dev_sold: "Dev sold",
  creator_fast_sell: "Creator selling fast",
  snipers: "Snipers",
  snipers_holding: "Snipers still holding",
  known_snipers: "Known sniper wallets",
  bundled: "Bundled buys",
  first_minute_selling: "First-minute selling",
  first_minute_thin: "First-minute buyers",
  liquidity_vs_mcap: "Liquidity vs market cap",
  liquidity_drop: "Liquidity drop",
  inorganic_volume: "Fake volume",
  no_socials: "Website and socials",
  heavy_selling: "Heavy selling",
  thin_trading: "Thin trading",
  owner_change_balance: "Owner can change balances",
  fake_token: "Fake token",
  only_buys: "Only buys, no sells",
  personal_tax: "Tax aimed at certain wallets",
  selfdestruct: "Self-destruct",
  airdrop_scam: "Airdrop scam",
  cannot_buy: "Buying blocked",
  whitelist: "Whitelist",
  anti_whale: "Anti-whale limits",
  lp_short_lock: "Liquidity lock ending soon",
  external_call: "External calls",
  trading_cooldown: "Trading cooldown",
  jupiter_sus: "Flagged suspicious by a major token list",
  deployer_history: "Creator's past rugs",
  known_pattern: "Known scam pattern",
  shared_funder: "Creator funded by a known scam wallet",
};
export function checkName(id: string): string {
  return NAMES[id] ?? id.replace(/_/g, " ");
}

const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const LAUNCH_CHECKS = new Set(["dev_sold", "snipers", "bundled", "creator_fast_sell", "first_minute_selling", "first_minute_thin", "snipers_holding", "known_snipers"]);

function ctxOf(r: any) {
  const f = r?.facts && typeof r.facts === "object" ? r.facts : {};
  const b = (r?.buyer && typeof r.buyer === "object" ? r.buyer : null) ?? (f.buyer && typeof f.buyer === "object" ? f.buyer : null) ?? {};
  const checks: any[] = Array.isArray(r?.checks) ? r.checks : [];
  const unk: string[] = [...(Array.isArray(r?.unknownSignals) ? r.unknownSignals : []), ...(Array.isArray(f.unknown) ? f.unknown : [])].map(String);
  const hasUnk = (s: string) => unk.some((u) => u.toLowerCase().includes(s));
  const flagged = (id: string) => checks.some((c) => c?.check === id && (Number(c.points) > 0 || /counted once together|not scored: established/.test(String(c.detail ?? ""))));
  const pick = (k: string) => num(f[k]) ?? num(b[k]);
  return { f, b, checks, unk, hasUnk, flagged, pick, marketUnknown: !!f.marketUnknown };
}
type Ctx = ReturnType<typeof ctxOf>;

function marketStatus(id: string, c: Ctx): CheckStatus {
  if (c.flagged(id)) return "flagged";
  if (c.marketUnknown || c.flagged("dead_token")) return "couldNotCheck"; // market warnings are skipped for dead tokens
  const vol = c.pick("volume24hUsd"), buys = c.pick("buys24h"), sells = c.pick("sells24h"), age = c.pick("ageHours");
  if (id === "heavy_selling" || id === "only_buys") return buys != null && sells != null ? "passed" : "couldNotCheck";
  if (id === "thin_trading") return vol != null && !(age != null && age < 1) ? "passed" : "couldNotCheck";
  // liquidity_vs_mcap only applies when market cap is $50k-$50M
  const mcap = c.pick("marketCapUsd"), liq = c.pick("liquidityUsd");
  return mcap != null && mcap >= 50_000 && mcap <= 50_000_000 && liq != null && liq > 0 ? "passed" : "couldNotCheck";
}

function deadStatus(c: Ctx): CheckStatus {
  if (c.flagged("dead_token")) return "flagged";
  if (c.marketUnknown) return "couldNotCheck";
  const liq = num(c.f.liquidityUsd);
  if (liq != null && liq >= 100) return "passed";
  const age = num(c.f.ageHours) ?? num(c.f.ageMinHours);
  return age != null ? "passed" : "couldNotCheck";
}

function solanaStatus(id: string, c: Ctx): CheckStatus {
  if (c.flagged(id)) return "flagged";
  const { f, b } = c;
  const extraMissing = Object.keys(b).length === 0 || c.hasUnk("buyer signals");
  const gpMissing = extraMissing || c.hasUnk("goplus not available") || !("closable" in b);
  switch (id) {
    case "mint_authority": case "freeze_authority": return "passed"; // the mint account was read, else no report
    case "holders": return f.top10Pct == null || c.hasUnk("holders") ? "couldNotCheck" : "passed";
    case "liquidity": return c.marketUnknown ? "couldNotCheck" : "passed";
    case "age": return f.ageHours == null ? "couldNotCheck" : "passed";
    case "deployer_history": return f.creator && (f.priorLaunches != null || c.checks.some((x) => x?.check === "deployer_history")) ? "passed" : "couldNotCheck";
    case "known_pattern": return f.creator ? "passed" : "couldNotCheck";
    case "shared_funder": return f.funder ? "passed" : "couldNotCheck";
    case "sell_route": {
      if (extraMissing || c.hasUnk("sell route")) return "couldNotCheck";
      return b.sellRoute === true || b.sellRoute === false || typeof b.sellRoute === "string" ? "passed" : "couldNotCheck";
    }
    case "sell_impact": return !extraMissing && num(b.sellPriceImpactPct) != null ? "passed" : "couldNotCheck";
    case "permanent_delegate": case "transfer_fee": case "transfer_hook": case "transfer_control":
      return !extraMissing && Array.isArray(b.token2022Extensions) ? "passed" : "couldNotCheck";
    case "jupiter_sus": return !extraMissing && typeof b.isSus === "boolean" ? "passed" : "couldNotCheck";
    case "dev_holding": return !extraMissing && num(b.devHoldingPct) != null ? "passed" : "couldNotCheck";
    case "liquidity_drop": return !extraMissing && num(b.liquidityChange24hPct) != null ? "passed" : "couldNotCheck";
    case "inorganic_volume": return !extraMissing && b.organicLabel != null ? "passed" : "couldNotCheck";
    case "no_socials": return extraMissing || c.hasUnk("socials") ? "couldNotCheck" : "passed";
    case "balance_mutable": case "closable": case "metadata_mutable": return gpMissing ? "couldNotCheck" : "passed";
    case "lp_unlocked": {
      if (gpMissing) return "couldNotCheck";
      const lp = Array.isArray(b.lpBurnPct) ? b.lpBurnPct.filter((x: any) => x && num(x.burnPct) != null && !/pump/i.test(String(x.dex ?? ""))) : [];
      return lp.length ? "passed" : "couldNotCheck"; // no LP-token pool (e.g. launchpad curve): does not apply
    }
    case "liquidity_vs_mcap": case "heavy_selling": case "only_buys": case "thin_trading": return marketStatus(id, c);
    case "dead_token": return deadStatus(c);
  }
  if (LAUNCH_CHECKS.has(id)) {
    if (extraMissing || b.launchAnalysis === "not a pump.fun launch") return "couldNotCheck"; // not a launchpad launch: does not apply
    if (c.hasUnk("trade history")) return "couldNotCheck";
    if (id === "dev_sold") return num(b.devSoldPctOfBought) != null ? "passed" : "couldNotCheck";
    if (c.hasUnk("sniper/bundle")) return "couldNotCheck";
    if (id === "snipers" || id === "bundled") return num(b.sniperSupplyPct10s) != null || num(b.bundledSupplyPctLaunchSlot) != null ? "passed" : "couldNotCheck";
    if (id === "first_minute_selling" || id === "first_minute_thin") return b.firstMinute && typeof b.firstMinute === "object" ? "passed" : "couldNotCheck";
    if (id === "snipers_holding") return num(b.sniperStillHoldPct) != null ? "passed" : "couldNotCheck";
    if (id === "known_snipers") return num(b.knownSnipersEarly) != null ? "passed" : "couldNotCheck";
    // creator_fast_sell: null means the creator never sold (when launch history was read)
    return "devSoldPctOfBought" in b ? "passed" : "couldNotCheck";
  }
  return "couldNotCheck";
}

const EVM_BOOL: Record<string, string[]> = {
  honeypot: ["honeypot", "cannotSellAll"], mint_function: ["mintable"], personal_tax: ["personalTaxModifiable"], selfdestruct: ["selfDestruct"],
  airdrop_scam: ["airdropScamPattern"], owner_change_balance: ["ownerCanChangeBalance"], owner_control: ["hiddenOwner", "canTakeBackOwnership", "transferPausable", "blacklist", "taxModifiable"],
  whitelist: ["whitelist"], unverified: ["openSource"], trading_cooldown: ["tradingCooldown"], proxy: ["proxy"], external_call: ["externalCall"],
};
function evmStatus(id: string, c: Ctx): CheckStatus {
  if (c.flagged(id)) return "flagged";
  const b = c.b;
  if (id in EVM_BOOL) {
    const ks = EVM_BOOL[id]!;
    return ks.some((k) => typeof b[k] === "boolean") ? "passed" : "couldNotCheck";
  }
  switch (id) {
    case "tax": return num(b.buyTaxPct) != null || num(b.sellTaxPct) != null ? "passed" : "couldNotCheck";
    case "fake_token": case "cannot_buy": case "anti_whale": return "passed"; // GoPlus answered (else no report); a missing flag means not set
    case "deployer_history": return num(b.creatorEarlierHoneypots) != null ? "passed" : "couldNotCheck";
    case "dev_holding": return num(b.creatorHoldingPct) != null || num(b.ownerHoldingPct) != null ? "passed" : "couldNotCheck";
    case "holders": return num(c.f.holderCount) != null && num(c.f.holderCount)! > 0 ? "passed" : "couldNotCheck";
    case "lp_unlocked": case "lp_short_lock": return num(b.lpLockedOrBurnedPct) != null ? "passed" : "couldNotCheck";
    case "liquidity": return c.marketUnknown ? "couldNotCheck" : "passed";
    case "age": return num(c.f.ageHours) == null ? "couldNotCheck" : "passed";
    case "sell_route": return b.sellRoute === false || b.canSell != null || num(b.sellPriceImpactPct) != null || b.sellTestUsd != null ? "passed" : "couldNotCheck";
    case "sell_impact": return num(b.sellPriceImpactPct) != null ? "passed" : "couldNotCheck";
    case "heavy_selling": case "only_buys": case "thin_trading": case "liquidity_vs_mcap": return marketStatus(id, c);
    case "dead_token": return deadStatus(c);
  }
  return "couldNotCheck";
}

export function checksSummary(report: any): ChecksSummary | null {
  if (!report || !Array.isArray(report.checks)) return null;
  const chain = String(report.chain ?? "solana").toLowerCase();
  const sol = chain === "solana";
  const reg: readonly string[] = sol ? SOLANA_CHECKS : EVM_CHECKS;
  const c = ctxOf(report);
  let flagged = 0, passed = 0, could = 0; const passedChecks: string[] = [];
  for (const id of reg) {
    const s = sol ? solanaStatus(id, c) : evmStatus(id, c);
    if (s === "flagged") flagged++;
    else if (s === "passed") { passed++; passedChecks.push(checkName(id)); }
    else could++;
  }
  const run = reg.length;
  const line = run + " checks run: " + flagged + " red flag" + (flagged === 1 ? "" : "s") + ", " + passed + " passed, " + could + " couldn't check";
  return { run, flagged, passed, couldNotCheck: could, passedChecks, line };
}

/** Adds checksSummary to a finished report (additive). */
export function withChecksSummary<T extends Record<string, any>>(report: T): T {
  if (!report || typeof report !== "object" || (report as any).checksSummary) return report;
  const s = checksSummary(report);
  return s ? { ...report, checksSummary: s } : report;
}
