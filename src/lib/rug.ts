import { solanaExtra, evmExtra, buyerSummary, type Extra } from "./rug-extra.js";
import { applyEvmSellWarnings, evmDecimals, evmSellAmount, evmSellQuote } from "./evm-sell.js";
/**
 * Solana rug check: heuristic 0-100 risk score for an SPL mint from free public data only
 * (public Solana RPC + keyless DexScreener API).
 */
import fs from "node:fs";
import { tensionFor } from "./tension.js";
import { totalScore, levelOf, dedupeSteal, deadTokenPoints, isAlreadyRugged, alreadyRuggedReason, ALREADY_RUGGED_VERDICT } from "./rug-score.js";
import { jupFetch } from "./jup-gate.js";
import { pickTokenMeta, type TokenMeta } from "./token-name.js";
import path from "node:path";
import { rpc, SolanaInputError } from "./solana.js";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DS_TOKENS = "https://api.dexscreener.com/tokens/v1/";
const DS_PAIRS = "https://api.dexscreener.com/token-pairs/v1/";
const DS_CHAIN: Record<string, string> = { solana: "solana", base: "base", bnb: "bsc", bsc: "bsc", ethereum: "ethereum", eth: "ethereum", arbitrum: "arbitrum" };
const GECKO_NET: Record<string, string> = { solana: "solana", base: "base", bnb: "bsc", bsc: "bsc", ethereum: "eth", eth: "eth", arbitrum: "arbitrum" };
const UA = { "user-agent": "Mozilla/5.0 (RugRadar)", accept: "application/json" };
const KNOWN_PROGRAM_OWNERS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);

// ---------- local list of deployers behind high-risk patterns (repo file + in-memory additions) ----------
const LIST_FILE = process.env.RUG_LIST_FILE ?? path.join(process.cwd(), "src", "assets", "rugged-deployers.json");
type Entry = { dead: number; launches: number; seenAt: string };
let list: Record<string, Entry> = {};
try { list = JSON.parse(fs.readFileSync(LIST_FILE, "utf8")).wallets ?? {}; } catch {}
export const flaggedWallets = () => list;
export function flagDeployer(w: string, dead: number, launches: number) {
  list[w] = { dead, launches, seenAt: new Date().toISOString() };
  try { fs.writeFileSync(LIST_FILE, JSON.stringify({ note: "Deployer wallets seen behind high-risk patterns (>=3 launches that lost liquidity). Heuristic list, may be wrong.", wallets: list }, null, 1)); } catch {}
}

export type Facts = {
  jupiterMissing?: boolean; mint: string; decimals: number | null; supply: number | null;
  mintAuthority: string | null; freezeAuthority: string | null; token2022: boolean;
  top1Pct: number | null; top10Pct: number | null;
  liquidityUsd: number | null; priceUsd: number | null; pairs: number; lpNote: string | null;
  ageHours: number | null; ageMinHours?: number | null; creator: string | null; funder: string | null;
  priorLaunches: number | null; priorDead: number | null;
  creatorFlagged: boolean; funderFlagged: boolean; unknown: string[]; timingsMs?: Record<string, number>; marketUnknown?: boolean; holderSource?: string | null; holderCount?: number | null; launchpad?: string | null; extra?: Extra | null;
  volume24hUsd?: number | null; buys24h?: number | null; sells24h?: number | null; priceChange24hPct?: number | null;
} & Partial<TokenMeta>;
export type Reason = { check: string; points: number; detail: string };

/** Pure scoring: points add up to a 0-100 risk score. */
export function scoreFacts(f: Facts): { score: number; level: "low" | "medium" | "high"; reasons: Reason[]; confidence: "high" | "medium" | "low"; unknownSignals: string[] } {
  const r: Reason[] = [];
  const add = (check: string, points: number, detail: string) => r.push({ check, points, detail });
  if (f.mintAuthority) add("mint_authority", 40, "Mint authority is still active: more tokens can be created at any time (high-risk pattern).");
  else add("mint_authority", 0, "Mint authority is revoked: supply is fixed.");
  if (f.freezeAuthority) add("freeze_authority", 35, "Freeze authority is still active: holders' tokens can be frozen, a common honeypot pattern.");
  else add("freeze_authority", 0, "Freeze authority is revoked.");
  if (f.top10Pct == null) add("holders", 0, "Top-holder concentration unknown (free sources did not answer); scored neutral.");
  else if (f.top1Pct! > 30 || f.top10Pct > 70) add("holders", 25, `Top holders own ${f.top10Pct.toFixed(1)}%${f.top1Pct! > 30 ? ` (largest ~${f.top1Pct!.toFixed(1)}%)` : ""} (may include pool/curve accounts): heavy concentration.`);
  else if (f.top10Pct > 40) add("holders", 12, `Top holders own ${f.top10Pct.toFixed(1)}% (may include pool/curve accounts).`);
  else add("holders", 0, `Top holders own ${f.top10Pct.toFixed(1)}%: spread out.`);
  if (f.marketUnknown) add("liquidity", 0, "Liquidity unknown (market data source did not answer); scored neutral.");
  else if (f.liquidityUsd == null) add("liquidity", 20, "No DEX pool found: cannot sell easily (or not launched yet).");
  else if (f.liquidityUsd < 5000) add("liquidity", 20, `Very thin liquidity ($${Math.round(f.liquidityUsd)}).`);
  else if (f.liquidityUsd < 50000) add("liquidity", 10, `Modest liquidity ($${Math.round(f.liquidityUsd)}).`);
  else add("liquidity", 0, `Liquidity $${Math.round(f.liquidityUsd).toLocaleString("en-US")} across ${f.pairs} pool(s).`);
  if (f.ageHours == null) add("age", 0, "Token age unknown; scored neutral.");
  else if (f.ageHours < 24) add("age", 8, `Very new: ${f.ageHours.toFixed(1)} hours old.`);
  else if (f.ageHours < 24 * 7) add("age", 4, `New: ${(f.ageHours / 24).toFixed(1)} days old.`);
  else add("age", 0, `${Math.round(f.ageHours / 24)} days old.`);
  if (f.priorLaunches != null && f.priorLaunches > 0) {
    const share = (f.priorDead ?? 0) / f.priorLaunches;
    if ((f.priorDead ?? 0) >= 3 && share >= 0.5) add("deployer_history", 25, `Creator wallet launched ${f.priorLaunches} other token(s); ${f.priorDead} never graduated or have no liquidity left (serial-launch high-risk pattern).`);
    else if ((f.priorDead ?? 0) >= 1) add("deployer_history", 12, `Creator wallet launched ${f.priorLaunches} other token(s); ${f.priorDead} never graduated or have no liquidity left.`);
    else add("deployer_history", 0, `Creator wallet launched ${f.priorLaunches} other token(s), all still with liquidity.`);
  } else if (f.creator) add("deployer_history", 0, "No other recent launches found from the creator wallet.");
  if (f.creatorFlagged) add("known_pattern", 35, "Creator wallet is on our list of deployers behind earlier high-risk patterns.");
  if (f.funderFlagged) add("shared_funder", 30, "Creator was funded by a wallet on our list of deployers behind earlier high-risk patterns.");
  const score = totalScore(r);
  const unknownSignals = [f.top10Pct == null && "holders", f.marketUnknown && "liquidity", f.ageHours == null && "age", !f.creator && "deployer_history"].filter(Boolean) as string[];
  const confidence: "high" | "medium" | "low" = unknownSignals.length === 0 ? "high" : unknownSignals.length <= 2 ? "medium" : "low";
  return { score, level: levelOf(score), reasons: r.sort((a, b) => b.points - a.points), confidence, unknownSignals };
}

// ---------- stable-fact cache (mint account, Jupiter token data, funder): 20 min; failures are never cached ----------
const STABLE_MS = Number(process.env.RUG_STABLE_CACHE_MS ?? 20 * 60_000);
const stable = new Map<string, { at: number; v: unknown }>();
async function cached<T>(k: string, f: () => Promise<T>, ok: (v: T) => boolean = (v) => v != null): Promise<T> {
  const h = stable.get(k);
  if (!bypass && h && Date.now() - h.at < STABLE_MS) return h.v as T;
  const v = await f();
  if (ok(v)) { stable.set(k, { at: Date.now(), v }); if (stable.size > 3000) stable.delete(stable.keys().next().value!); }
  return v;
}
/** One retry for key signals that failed or timed out. */
async function retry<T>(f: () => Promise<T>, bad: (v: T) => boolean): Promise<T> { const v = await f().catch(() => null as T); return bad(v) ? f().catch(() => null as T) : v; }
export function __clearRugCaches() { stable.clear(); cache.clear(); }


const num = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const r2 = (v: unknown, d = 2) => { const x = num(v); return x == null ? null : +x.toFixed(d); };
/** Deepest-liquidity DexScreener pair, if any. */
export function topPair(pairs: any[] | null | undefined) {
  if (!Array.isArray(pairs) || !pairs.length) return undefined;
  return [...pairs].sort((a, b) => (Number(b?.liquidity?.usd) || 0) - (Number(a?.liquidity?.usd) || 0))[0];
}
/** 24h volume, buy/sell counts across every pair; price change from the deepest pair (no extra call). */
export function dsStats(pairs: any[] | null | undefined): { volume24hUsd: number | null; buys24h: number | null; sells24h: number | null; priceChange24hPct: number | null } {
  if (!Array.isArray(pairs) || !pairs.length) return { volume24hUsd: null, buys24h: null, sells24h: null, priceChange24hPct: null };
  const volume24hUsd = r2(pairs.reduce((a, p) => a + (Number(p?.volume?.h24) || 0), 0), 0);
  const tx = pairs.reduce((a, p) => ({ b: a.b + (Number(p?.txns?.h24?.buys) || 0), s: a.s + (Number(p?.txns?.h24?.sells) || 0) }), { b: 0, s: 0 });
  return { volume24hUsd, buys24h: tx.b, sells24h: tx.s, priceChange24hPct: r2(topPair(pairs)?.priceChange?.h24) };
}
/** Prefer already-copied market facts; fill gaps from a secondary source (e.g. Jupiter 24h stats). */
export function fillMarketFacts(facts: Record<string, any> | null | undefined, fallback?: Record<string, any> | null) {
  const pick = (k: string) => { const a = num(facts?.[k]); return a != null ? a : num(fallback?.[k]); };
  return { volume24hUsd: pick("volume24hUsd") != null ? r2(pick("volume24hUsd"), 0) : null, buys24h: pick("buys24h"), sells24h: pick("sells24h"), priceChange24hPct: pick("priceChange24hPct") != null ? r2(pick("priceChange24hPct")) : null };
}

function sameToken(p: any, addr: string, evm: boolean) {
  const eq = (x: unknown) => typeof x === "string" && (evm ? x.toLowerCase() === addr.toLowerCase() : x === addr);
  return eq(p?.baseToken?.address) || eq(p?.quoteToken?.address);
}
/** tokens/v1 is a short list (often one pair). Used for batch liquidity presence checks and as a fallback. */
async function dsTokensOnce(chain: string, addrs: string[]): Promise<any[] | null> {
  try { const r = await fetch(DS_TOKENS + chain + "/" + addrs.join(","), { headers: UA, signal: AbortSignal.timeout(4000) }); return r.ok ? ((await r.json()) as any[]) : null; } catch { return null; }
}
/** token-pairs/v1 returns every pair on that chain in one call. */
async function dsPairsOnce(chain: string, addr: string): Promise<any[] | null> {
  try { const r = await fetch(DS_PAIRS + chain + "/" + addr, { headers: UA, signal: AbortSignal.timeout(4000) }); const j = r.ok ? await r.json() : null; return Array.isArray(j) ? j : null; } catch { return null; }
}
async function dsOnce(mints: string[]): Promise<any[] | null> { return dsTokensOnce("solana", mints); }
const dsRaw = (mints: string[]) => retry(() => dsOnce(mints), (v) => v == null);
async function ds(mints: string[]): Promise<any[]> { return (await dsRaw(mints)) ?? []; }
export async function geckoMarket(mint: string, f: typeof fetch = fetch, network = "solana"): Promise<{ liquidityUsd: number | null; priceUsd: number | null; createdAt: number | null; volume24hUsd: number | null; buys24h: number | null; sells24h: number | null; priceChange24hPct: number | null } | null> {
  const empty = { liquidityUsd: null, priceUsd: null, createdAt: null, volume24hUsd: null, buys24h: null, sells24h: null, priceChange24hPct: null };
  try {
    const r = await f(`https://api.geckoterminal.com/api/v2/networks/${network}/tokens/${mint}/pools?page=1`, { headers: UA, signal: AbortSignal.timeout(3000) });
    if (r.status === 404) return empty; // GeckoTerminal answers 404 when no pool exists
    if (!r.ok) return null;
    const pools = ((await r.json()) as any)?.data; if (!Array.isArray(pools)) return null;
    if (!pools.length) return empty;
    const liq = pools.reduce((a: number, p: any) => a + (Number(p?.attributes?.reserve_in_usd) || 0), 0);
    const ts = pools.map((p: any) => Date.parse(p?.attributes?.pool_created_at ?? "")).filter((t: number) => isFinite(t));
    const vol = pools.reduce((a: number, p: any) => a + (Number(p?.attributes?.volume_usd?.h24) || 0), 0);
    const best = [...pools].sort((a, b) => (Number(b?.attributes?.reserve_in_usd) || 0) - (Number(a?.attributes?.reserve_in_usd) || 0))[0];
    return { liquidityUsd: liq, priceUsd: Number(best?.attributes?.base_token_price_usd || pools[0]?.attributes?.base_token_price_usd) || null, createdAt: ts.length ? Math.min(...ts) : null,
      volume24hUsd: vol ? r2(vol, 0) : null, buys24h: null, sells24h: null, priceChange24hPct: r2(best?.attributes?.price_change_percentage?.h24) };
  } catch { return null; }
}
/** All DexScreener pairs on the chain (token-pairs first), then tokens/v1, then GeckoTerminal pools on the same chain. */
export async function marketOf(mint: string, chain = "solana") {
  const dsChain = DS_CHAIN[chain] ?? chain;
  const evm = dsChain !== "solana";
  let raw = await retry(() => dsPairsOnce(dsChain, mint), (v) => v == null);
  if (raw == null) raw = await retry(() => dsTokensOnce(dsChain, [mint]), (v) => v == null);
  if (raw == null) {
    const g = await geckoMarket(mint, fetch, GECKO_NET[chain] ?? GECKO_NET[dsChain] ?? "solana");
    if (g) return { failed: false as const, pairs: [] as any[], liquidityUsd: g.liquidityUsd, priceUsd: g.priceUsd, createdAt: g.createdAt, volume24hUsd: g.volume24hUsd, buys24h: g.buys24h, sells24h: g.sells24h, priceChange24hPct: g.priceChange24hPct, source: "geckoterminal" };
    return { failed: true as const, pairs: [] as any[], liquidityUsd: null, priceUsd: null, createdAt: null, volume24hUsd: null, buys24h: null, sells24h: null, priceChange24hPct: null };
  }
  const pairs = raw.filter((p) => sameToken(p, mint, evm));
  const liq = pairs.reduce((a, p) => a + (p.liquidity?.usd ?? 0), 0);
  const best = topPair(pairs);
  return { failed: false as const, pairs, liquidityUsd: pairs.length ? liq : null, priceUsd: best?.priceUsd ? Number(best.priceUsd) : null, createdAt: pairs.length ? Math.min(...pairs.map((p) => p.pairCreatedAt ?? Infinity)) : null, ...dsStats(pairs) };
}

/** Name/symbol/image of `addr` from DexScreener pairs already fetched (no extra call). Best-liquidity pair first. */
export function dsMeta(addr: string, pairs: any[] | null | undefined): { name?: unknown; symbol?: unknown; image?: unknown }[] {
  const a = addr.toLowerCase(), out: { name?: unknown; symbol?: unknown; image?: unknown }[] = [];
  for (const p of [...(pairs ?? [])].sort((x, y) => (y?.liquidity?.usd ?? 0) - (x?.liquidity?.usd ?? 0))) {
    const t = String(p?.baseToken?.address ?? "").toLowerCase() === a ? p.baseToken : String(p?.quoteToken?.address ?? "").toLowerCase() === a ? p.quoteToken : null;
    if (t) out.push({ name: t.name, symbol: t.symbol, image: p?.info?.imageUrl });
  }
  return out;
}
// Jupiter token info. undefined = Jupiter did not answer (rate limit / timeout), null = answered, token not listed.
export const jupStat = { ok: 0, notListed: 0, failed: 0, lastStatus: null as number | string | null };
let jupLogAt = 0;
async function jupiter(mint: string): Promise<any | null | undefined> {
  return cached(`jup:${mint}`, async () => {
    let v = await jupiterOnce(mint);
    for (const wait of [300]) { if (v !== undefined) break; await new Promise((r) => setTimeout(r, wait)); v = await jupiterOnce(mint); }
    return v;
  }, (v) => v != null);
}
export async function jupiterOnce(mint: string): Promise<any | null | undefined> {
  const fail = (why: number | string) => { jupStat.failed++; jupStat.lastStatus = why; if (Date.now() - jupLogAt > 60_000) { jupLogAt = Date.now(); console.warn(`[jupiter] token lookup failed: ${why}`); } return undefined; };
  try {
    const r = await jupFetch(`https://lite-api.jup.ag/tokens/v2/search?query=${mint}`, { signal: AbortSignal.timeout(4000) });
    if (!r) return undefined; // background work yielded Jupiter to people's checks
    if (!r.ok) return fail(r.status);
    const j = (await r.json()) as any[]; const t = Array.isArray(j) ? j.find((x) => x.id === mint) ?? null : null;
    if (t) jupStat.ok++; else jupStat.notListed++;
    return t;
  } catch (e: any) { return fail(e?.name ?? "error"); }
}
async function oldestTx(addr: string, pages = 6): Promise<{ sig: string; time: number | null; complete: boolean } | null> {
  let before: string | undefined; let last: any = null;
  for (let i = 0; i < pages; i++) {
    const s = await rpc<any[]>("getSignaturesForAddress", [addr, { limit: 1000, ...(before ? { before } : {}) }], { timeoutMs: 8000 });
    if (!s?.length) break;
    last = s[s.length - 1]; before = last.signature;
    if (s.length < 1000) return { sig: last.signature, time: last.blockTime ?? null, complete: true };
  }
  return last ? { sig: last.signature, time: last.blockTime ?? null, complete: false } : null;
}
const getTx = (sig: string) => rpc<any>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }], { timeoutMs: 8000, nullIsMiss: true }).catch(() => null);
const feePayer = (tx: any): string | null => { const k = tx?.transaction?.message?.accountKeys?.[0]; return typeof k === "string" ? k : k?.pubkey ?? null; };
const mintsCreated = (tx: any): string[] => {
  const ins = [...(tx?.transaction?.message?.instructions ?? []), ...(tx?.meta?.innerInstructions ?? []).flatMap((x: any) => x.instructions)];
  return ins.filter((i: any) => /^initializeMint2?$/.test(i?.parsed?.type ?? "")).map((i: any) => i.parsed.info.mint);
};

// Time budgets: slow public-RPC steps answer "not available" instead of holding the whole check; the lookup keeps
// running in the background and its result is cached per creator so the next check of that creator is instant.
const TIMEOUT = Symbol("timeout");
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> => Promise.race([p, new Promise<typeof TIMEOUT>((r) => setTimeout(() => r(TIMEOUT), ms).unref?.())]);
const HISTORY_MS = Number(process.env.RUG_HISTORY_MS ?? 1200);
const OLDEST_MS = 5000; // extra age-lookup wait, dead-looking coins only
type History = { priorLaunches: number; priorDead: number; funder: string | null } | null;
const historyCache = new Map<string, { at: number; p: Promise<History> }>();
export async function gatherFacts(mint: string): Promise<Facts> {
  const unknown: string[] = [];
  const T0 = Date.now(); const left = (budget: number) => Math.max(50, T0 + budget - Date.now()); // whole-check budget: slow steps share one deadline
  const timingsMs: Record<string, number> = {};
  const t0 = Date.now();
  const timed = <T>(name: string, p: Promise<T>) => p.finally(() => { timingsMs[name] = Date.now() - t0; });
  // Parallel: mint account (RPC), Jupiter token data and DexScreener market start together.
  // Mint account at "processed" commitment (brand-new mints are not "finalized" for ~13 s), retried a few times
  // within ~1.2 s, since a node can lag a fresh mint by a slot or two. Authorities are only reported when actually read.
  const acctP = timed("rpcMint", cached(`acct:${mint}`, async () => {
    for (let i = 0; i < 6; i++) {
      const v = await rpc<any>("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "processed" }], { timeoutMs: 2500 }).catch(() => null);
      if (v?.value) return v;
      if (Date.now() - t0 > 1200) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  }, (v: any) => !!v?.value));
  const jupP = timed("jupiter", jupiter(mint));
  const marketP = timed("dexscreener", marketOf(mint));
  const acct = await acctP;
  const info = acct?.value?.data?.parsed?.info;
  if (!acct?.value || acct.value.data?.parsed?.type !== "mint" || !KNOWN_PROGRAM_OWNERS.has(acct.value.owner)) throw new SolanaInputError(!acct?.value && /pump$/.test(mint) ? "token account not visible on-chain yet (brand-new launch?): mint/freeze authority unknown, so no score was given. Try again in a few seconds." : "not an SPL token mint address");
  const decimals = info.decimals ?? null; const supply = Number(info.supply) / 10 ** (decimals ?? 0);
  const jup = await jupP;
  // DexScreener often has no pair for pump.fun bonding-curve tokens; Jupiter's liquidity covers them.
  const liqOf = (m: { liquidityUsd: number | null; failed: boolean }) => (!m.liquidityUsd && Number(jup?.liquidity) > 0 ? Number(jup.liquidity) : m.liquidityUsd);
  const extraP = timed("buyerSignals", solanaExtra(mint, { jup, jupFailed: jup === undefined, mintInfo: info, supply, decimals, marketP, liqOf }).catch(() => null));
  const fast = !!(jup?.dev && jup.createdAt && jup.audit?.topHoldersPercentage != null);
  const oldestP = fast ? null : cached(`oldest:${mint}`, () => oldestTx(mint, 2), (v: any) => !!v).catch(() => null);
  const [largest, market, oldest] = await Promise.all([
    fast ? null : within(rpc<any>("getTokenLargestAccounts", [mint], { timeoutMs: 1500 }), left(1300)).then((v) => (v === TIMEOUT ? null : v)).catch(() => null),
    marketP,
    fast || !oldestP ? null : within(oldestP, left(1300)).then((v) => (v === TIMEOUT ? null : v)).catch(() => null),
  ]);
  // Dead-looking coin (market answered, no real pool, no Jupiter data): the public-RPC age lookup is often slow from the
  // server, and without an age the dead-token rule cannot fire. Wait longer for it here (only for such coins), retry once,
  // and accept a lower bound (oldest signature seen) when the history is too long to read fully.
  let old = oldest as Awaited<ReturnType<typeof oldestTx>> | null;
  if (!fast && oldestP && !old?.time && !market.failed && !(Number(liqOf(market)) >= 100)) {
    const w = await within(oldestP, OLDEST_MS); old = w === TIMEOUT ? null : w;
    if (!old?.time) { const w2 = await within(oldestTx(mint, 2).catch(() => null), OLDEST_MS); old = w2 === TIMEOUT ? null : w2; }
    timingsMs.ageRetry = Date.now() - t0;
  }
  let top1Pct: number | null = null, top10Pct: number | null = null, holderSource: string | null = null;
  if (jup?.audit?.topHoldersPercentage != null) { top10Pct = Number(jup.audit.topHoldersPercentage); top1Pct = top10Pct / 3; holderSource = "jupiter"; } // Jupiter gives the top-holders share only; top1 is a conservative stand-in
  else if (largest?.value?.length && supply > 0) {
    const amts = largest.value.map((a: any) => Number(a.uiAmount ?? 0));
    top1Pct = (amts[0] / supply) * 100; top10Pct = (amts.slice(0, 10).reduce((a: number, b: number) => a + b, 0) / supply) * 100;
  } else unknown.push("holders");
  let creator: string | null = null, funder: string | null = null, priorLaunches: number | null = null, priorDead: number | null = null;
  let ageHours = market.createdAt && isFinite(market.createdAt) ? (Date.now() - market.createdAt) / 3.6e6 : null;
  if (fast) {
    creator = jup.dev; ageHours = (Date.now() - Date.parse(jup.createdAt)) / 3.6e6;
    if (typeof jup.audit?.devMints === "number") { priorLaunches = Math.max(0, jup.audit.devMints - 1); priorDead = Math.max(0, priorLaunches - (jup.audit.devMigrations ?? 0)); }
  } else if (old?.complete) {
    if (old.time) ageHours = (Date.now() / 1000 - old.time) / 3600;
    const tx = await within(getTx(old.sig), left(1500)); creator = tx === TIMEOUT ? null : feePayer(tx);
    if (!creator) unknown.push("creator (lookup over time budget)");
  } else unknown.push("creator (token has too much history for the free RPC lookup)");
  // Incomplete history: the oldest signature we saw is a lower bound on age (used only by the dead-token rule).
  const ageMinHours = ageHours == null && old?.time ? (Date.now() / 1000 - old.time) / 3600 : null;
  if (creator && fast) {
    if (priorDead! >= 3 && priorDead! / Math.max(1, priorLaunches!) >= 0.5) flagDeployer(creator, priorDead!, priorLaunches!);
    // Funder lookup is the slowest public-RPC step from Render: time-box it and report unknown instead of waiting.
    const look = cached(`funder:${creator}`, async () => {
      const first = await oldestTx(creator!, 1).catch(() => null);
      if (!first?.complete) return null;
      const t = await getTx(first.sig);
      if (!t) return null;
      return { v: (t?.transaction?.message?.instructions ?? []).find((i: any) => i?.parsed?.type === "transfer" && i.parsed.info?.destination === creator)?.parsed?.info?.source ?? null };
    }, (v) => v != null).then((x) => (x ? x.v : null)).catch(() => null);
    const FUNDER_MS = Number(process.env.RUG_FUNDER_MS ?? 1500);
    const got = await Promise.race([look, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), Math.min(FUNDER_MS, left(1700))).unref?.())]);
    if (got === "timeout") unknown.push("funding wallet (lookup over time budget)"); else funder = got as string | null;
    timingsMs.funder = Date.now() - t0;
  } else if (creator) {
    const c = creator; let h = historyCache.get(c);
    if (!h || Date.now() - h.at > 30 * 60_000) { h = { at: Date.now(), p: (async (): Promise<History> => {
      const sigs = await rpc<any[]>("getSignaturesForAddress", [c, { limit: 100 }], { timeoutMs: 8000 });
      const txs: any[] = [];
      for (let i = 0; i < Math.min(sigs.length, 40); i += 8) txs.push(...(await Promise.all(sigs.slice(i, i + 8).map((s) => getTx(s.signature)))));
      const others = [...new Set(txs.filter((t) => feePayer(t) === c).flatMap(mintsCreated))].filter((m) => m !== mint).slice(0, 29);
      let dead = 0;
      if (others.length) { const live = new Set((await ds(others)).filter((p) => (p.liquidity?.usd ?? 0) >= 1000).map((p) => p.baseToken?.address)); dead = others.filter((m) => !live.has(m)).length; }
      if (dead >= 3 && dead / Math.max(1, others.length) >= 0.5) flagDeployer(c, dead, others.length);
      let f: string | null = null;
      const first = await oldestTx(c, 1).catch(() => null);
      if (first?.complete) { const t = await getTx(first.sig); f = (t?.transaction?.message?.instructions ?? []).find((i: any) => i?.parsed?.type === "transfer" && i.parsed.info?.destination === c)?.parsed?.info?.source ?? null; }
      return { priorLaunches: others.length, priorDead: dead, funder: f };
    })().catch(() => null) }; historyCache.set(c, h); if (historyCache.size > 5000) historyCache.delete(historyCache.keys().next().value!); }
    const got = await within(h.p, Math.min(HISTORY_MS, left(1700)));
    if (got === TIMEOUT) unknown.push("deployer history (not available: lookup over time budget, retrying in background)");
    else if (got == null) { unknown.push("deployer history"); historyCache.delete(c); }
    else { priorLaunches = got.priorLaunches; priorDead = got.priorDead; funder = got.funder; }
    timingsMs.history = Date.now() - t0;
  }
  const ex = await within(extraP, left(1900));
  const extra = ex === TIMEOUT ? null : ex;
  if (ex === TIMEOUT) unknown.push("buyer signals (not available: over time budget)");
  return { extra, jupiterMissing: jup === undefined, mint, decimals, supply, mintAuthority: info.mintAuthority ?? null, freezeAuthority: info.freezeAuthority ?? null, token2022: acct.value.owner !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    top1Pct, top10Pct, liquidityUsd: liqOf(market),  priceUsd: market.priceUsd, pairs: market.pairs.length,
    volume24hUsd: market.volume24hUsd ?? null, buys24h: market.buys24h ?? null, sells24h: market.sells24h ?? null, priceChange24hPct: market.priceChange24hPct ?? null,
    ...pickTokenMeta([{ name: jup?.name, symbol: jup?.symbol, image: jup?.icon }, ...dsMeta(mint, market.pairs), ...(info.extensions ?? []).filter((x: any) => x?.extension === "tokenMetadata").map((x: any) => ({ name: x.state?.name, symbol: x.state?.symbol }))]),
    timingsMs: { ...timingsMs, total: Date.now() - t0 }, marketUnknown: isMarketUnknown(market.failed, liqOf(market)), holderSource, holderCount: jup?.holderCount ?? null, launchpad: jup?.launchpad ?? null,
    lpNote: market.pairs.length ? `${market.pairs.length} pool(s) on ${[...new Set(market.pairs.map((p: any) => p.dexId))].join(", ")}; LP lock/burn status not verified` : null,
    ageHours, ageMinHours, creator, funder, priorLaunches, priorDead, creatorFlagged: !!(creator && list[creator] && !(priorDead! >= 3)), funderFlagged: !!(funder && list[funder]), unknown };
}

// ---------- silent validation log for "low risk" results ----------
const VAL_FILE = process.env.RUG_VALIDATION_FILE ?? path.join(process.cwd(), "data", "rug-validation.jsonl");
export function logValidation(mint: string, score: number, priceUsd: number | null, liquidityUsd: number | null, delayMs = 10 * 60_000, chain = "solana") {
  const at = new Date().toISOString();
  const t = setTimeout(async () => {
    const m = EVM[chain] ? await marketOf(mint.split(":")[1], chain).catch(() => null) : await marketOf(mint).catch(() => null);
    const row = { chain, mint, score, checkedAt: at, priceAtCheck: priceUsd, liquidityAtCheck: liquidityUsd, laterAt: new Date().toISOString(), priceLater: m?.priceUsd ?? null, liquidityLater: m?.liquidityUsd ?? null,
      liquidityDropPct: liquidityUsd && m?.liquidityUsd != null ? Math.round((1 - m.liquidityUsd / liquidityUsd) * 1000) / 10 : null };
    try { fs.mkdirSync(path.dirname(VAL_FILE), { recursive: true }); fs.appendFileSync(VAL_FILE, JSON.stringify(row) + "\n"); } catch {}
  }, delayMs);
  t.unref();
}
export function validationSummary() {
  try {
    const rows = fs.readFileSync(VAL_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const bad = rows.filter((r) => (r.liquidityDropPct ?? 0) >= 80).length;
    return { lowRiskChecked: rows.length, liquidityCollapsedWithin10m: bad };
  } catch { return { lowRiskChecked: 0, liquidityCollapsedWithin10m: 0 }; }
}

const ZERO_OR_DEAD = /^0x0{40}$|^0x0+dead$|^0x000000000000000000000000000000000000dead$/i;
/** GoPlus lock end time: unix seconds, unix ms, numeric string or ISO date. null when unreadable. */
export function lockEndMs(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}
/** Share of locked (non-burn) LP that unlocks within `days` (0..1), plus that locked share of all LP (0..100). */
export function lpShortLock(lpHolders: any[] | null | undefined, now = Date.now(), days = 30): { lockedPct: number; shortShare: number } | null {
  const hs = (Array.isArray(lpHolders) ? lpHolders : []).filter((h) => h && h.is_locked === 1 && !ZERO_OR_DEAD.test(String(h.address ?? "")));
  let locked = 0, short = 0, any = false;
  for (const h of hs) {
    const pct = Number(h.percent || 0); if (!(pct > 0)) continue;
    const det = (Array.isArray(h.locked_detail) ? h.locked_detail : []).map((d: any) => ({ amt: Number(d?.amount) || 0, end: lockEndMs(d?.end_time) })).filter((d: any) => d.end != null);
    locked += pct;
    if (!det.length) continue;
    any = true;
    const tot = det.reduce((a: number, d: any) => a + (d.amt > 0 ? d.amt : 0), 0);
    const soon = det.filter((d: any) => d.end! <= now + days * 864e5);
    const frac = tot > 0 ? soon.reduce((a: number, d: any) => a + (d.amt > 0 ? d.amt : 0), 0) / tot : soon.length / det.length;
    short += pct * frac;
  }
  if (!any || locked <= 0) return null;
  return { lockedPct: locked * 100, shortShare: short / locked };
}
// ---------- Base (EVM) via keyless GoPlus token security + DexScreener ----------
export function scoreEvm(g: any, liquidityUsd: number | null, ageHours: number | null, marketUnknown = false): { score: number; level: "low" | "medium" | "high"; reasons: Reason[] } {
  const r: Reason[] = []; const on = (k: string) => g?.[k] === "1";
  const add = (check: string, points: number, detail: string) => r.push({ check, points, detail });
  // Hard stops
  if (on("is_honeypot") || on("cannot_sell_all")) add("honeypot", 100, "Cannot sell: selling looks blocked for holders (honeypot detected).");
  const buyTax = Number(g?.buy_tax || 0) || 0, sellTax = Number(g?.sell_tax || 0) || 0, tax = Math.max(buyTax, sellTax);
  if (tax >= 0.5) add("tax", 80, `${sellTax >= buyTax ? "Sell" : "Buy"} tax of ${(tax * 100).toFixed(0)}%: most of each trade is taken (works like a honeypot).`);
  else if (tax >= 0.1) add("tax", 25, `Buy/sell tax up to ${(tax * 100).toFixed(0)}%.`);
  if (on("owner_change_balance")) add("owner_change_balance", 60, "Owner can change holders' balances directly (can take or burn anyone's tokens).");
  if (g?.is_true_token === "0") add("fake_token", 50, "Flagged as a fake copy of a known token.");
  // High danger
  if (on("is_mintable")) add("mint_function", 40, "Owner can mint more tokens.");
  if (on("personal_slippage_modifiable")) add("personal_tax", 40, "Owner can set a custom tax for specific wallets.");
  if (on("selfdestruct")) add("selfdestruct", 40, "Contract can self-destruct.");
  if (on("is_airdrop_scam")) add("airdrop_scam", 40, "Flagged as an airdrop scam token.");
  if (Number(g?.honeypot_with_same_creator || 0) > 0) add("deployer_history", 35, `Creator deployed ${g.honeypot_with_same_creator} earlier honeypot token(s).`);
  if (on("hidden_owner") || on("can_take_back_ownership")) add("owner_control", 30, "Hidden owner or ownership can be taken back.");
  if (on("transfer_pausable") || on("is_blacklisted") || on("slippage_modifiable")) add("owner_control", 30, "Owner can pause transfers, blacklist wallets or change tax.");
  if (on("cannot_buy")) add("cannot_buy", 30, "Buying is blocked for regular wallets.");
  const holdOf = (pct: unknown, addr: unknown) => (addr && ZERO_OR_DEAD.test(String(addr)) ? 0 : Number(pct || 0) || 0);
  const devPct = Math.max(holdOf(g?.creator_percent, g?.creator_address), holdOf(g?.owner_percent, g?.owner_address)) * 100;
  if (devPct >= 20) add("dev_holding", 25, `Creator or owner wallet holds ${devPct.toFixed(1)}% of supply.`);
  if (on("is_whitelisted")) add("whitelist", 25, "Only whitelisted wallets may be able to trade.");
  const top10 = (g?.holders ?? []).filter((h: any) => h.is_contract !== 1 && h.is_locked !== 1).slice(0, 10).reduce((a: number, h: any) => a + Number(h.percent || 0), 0) * 100;
  if (top10 > 50) add("holders", 20, `Top non-contract holders own ${top10.toFixed(1)}%.`);
  const lpLocked = (g?.lp_holders ?? []).reduce((a: number, h: any) => a + (h.is_locked === 1 || /^0x0+(dead)?$/i.test(h.address ?? "") ? Number(h.percent || 0) : 0), 0) * 100;
  if ((g?.lp_holders ?? []).length && lpLocked < 50) add("lp_unlocked", 15, `Only ${lpLocked.toFixed(0)}% of LP tokens are locked or burned.`);
  const sl = lpShortLock(g?.lp_holders);
  if (sl && sl.shortShare > 0.5 && sl.lockedPct >= 5) add("lp_short_lock", 15, `Most locked liquidity unlocks within 30 days (${Math.round(sl.shortShare * 100)}% of locked LP).`);
  if (on("anti_whale_modifiable")) add("anti_whale", 15, "Owner can change the max trade / max wallet limit.");
  if (on("external_call")) add("external_call", 15, "Contract calls outside contracts that can change how it behaves.");
  if (marketUnknown) add("liquidity", 0, "Liquidity and age unknown (market data source did not answer); scored neutral.");
  else if (liquidityUsd == null || liquidityUsd < 5000) add("liquidity", 20, liquidityUsd == null ? "No DEX pool found." : `Very thin liquidity ($${Math.round(liquidityUsd)}).`);
  // Medium standalone
  if (g?.is_open_source === "0") add("unverified", 10, "Contract source is not verified.");
  // Soft / noise (group-capped)
  if (on("trading_cooldown")) add("trading_cooldown", 10, "Trading cooldown: wallets must wait between trades.");
  if (on("is_proxy")) add("proxy", 8, "Upgradeable proxy: code can change.");
  if (ageHours != null && ageHours < 24) add("age", 8, `Very new: ${ageHours.toFixed(1)} hours old.`);
  // Established tokens (CEX-listed, 100k+ holders, or $1M+ liquidity and 90+ days old): owner powers and past creator
  // honeypot counts stay in the reasons at low weight (1/4). Admin mint/pause/proxy/balance control is common for issuer
  // tokens (e.g. USDT); never for honeypots, fake copies or airdrop scams (which can reach huge holder counts).
  const cex = g?.is_in_cex === "1" || g?.is_in_cex?.listed === "1";
  const established = !on("is_honeypot") && !on("cannot_sell_all") && !on("is_airdrop_scam") && g?.is_true_token !== "0" && (cex || Number(g?.holder_count || 0) >= 100000 || ((liquidityUsd ?? 0) >= 1e6 && (ageHours ?? 0) >= 90 * 24));
  if (established) {
    for (const x of r) {
      if (EVM_ESTABLISHED_QUARTER.has(x.check) && x.points > 0) { x.points = Math.round(x.points / 4); x.detail += " (down-weighted: established token)"; }
      else if (x.check === "owner_change_balance" && x.points > 0) { x.points = 0; x.detail += " (not scored: established, issuer-controlled token)"; }
    }
    r.push({ check: "established", points: 0, detail: cex ? `Listed on a centralized exchange${g?.is_in_cex?.cex_list?.length ? ` (${g.is_in_cex.cex_list.slice(0, 3).join(", ")})` : ""}.` : Number(g?.holder_count || 0) >= 100000 ? `${Number(g.holder_count).toLocaleString("en-US")} holders.` : `Established: $${Math.round(liquidityUsd!).toLocaleString("en-US")} liquidity and ${Math.round(ageHours! / 24)} days old.` });
  }
  const score = totalScore(r);
  return { score, level: levelOf(score), reasons: r.sort((a, b) => b.points - a.points) };
}
/** EVM admin-style flags that count 1/4 on established tokens. */
export const EVM_ESTABLISHED_QUARTER = new Set(["mint_function", "owner_control", "proxy", "lp_unlocked", "unverified", "deployer_history", "personal_tax", "whitelist", "dev_holding", "anti_whale", "lp_short_lock", "external_call", "trading_cooldown"]);
/** EVM dead token (mirrors Solana): market answered, a pool exists but under $100 liquidity, under $100 24h volume,
 *  7+ days old, and no live sell route. Never fires when market data is unknown. */
export function isEvmDeadToken(o: { marketUnknown?: boolean; liquidityUsd: number | null; ageHours: number | null; volume24hUsd?: number | null; quote?: { noRoute: boolean } | null }): boolean {
  return !o.marketUnknown && o.liquidityUsd != null && o.liquidityUsd < 100 && o.ageHours != null && o.ageHours >= 24 * 7 && !(Number(o.volume24hUsd) >= 100) && !(o.quote && !o.quote.noRoute);
}
/** Final EVM total: sell warnings already applied; adds the dead-token floor (50). */
export function finishEvm(reasons: Reason[], o: { marketUnknown?: boolean; liquidityUsd: number | null; ageHours: number | null; volume24hUsd?: number | null; quote?: { noRoute: boolean } | null }): { score: number; level: "low" | "medium" | "high"; reasons: Reason[] } {
  const rs = reasons.filter((x) => x.check !== "dead_token");
  let score = totalScore(rs);
  if (isEvmDeadToken(o)) { const pts = deadTokenPoints(score); rs.unshift({ check: "dead_token", points: pts, detail: "Dead token: no liquidity left and no way to sell, over a week old (rated high regardless of other checks)." }); score = totalScore(rs); }
  return { score, level: levelOf(score), reasons: rs };
}
const EVM: Record<string, { id: number; ds: string }> = { base: { id: 8453, ds: "base" }, bnb: { id: 56, ds: "bsc" }, ethereum: { id: 1, ds: "ethereum" }, arbitrum: { id: 42161, ds: "arbitrum" } };
const ALIAS: Record<string, string> = { bsc: "bnb", eth: "ethereum", arb: "arbitrum" };
/** GoPlus is down/rate-limited/empty on purpose-built wording: "busy" is transient and never cached, charged or counted. */
export class RugBusyError extends Error { code = "busy"; }
type GpState = { state: "ok" | "empty" | "busy"; g?: any };
let gpBackoff = [600, 1500];
let gpCooldownUntil = 0, gpRetrying = 0;
const GP_COOLDOWN_MS = 15_000, GP_MAX_RETRYING = 4;
export function __setGoplusBackoff(ms: number[], cooldownReset = true) { gpBackoff = ms; if (cooldownReset) { gpCooldownUntil = 0; gpRetrying = 0; } }
async function goplusOnce(addr: string, id: number, timeoutMs: number): Promise<GpState> {
  try {
    const r = await fetch(`https://api.gopluslabs.io/api/v1/token_security/${id}?contract_addresses=${addr}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { state: "busy" };
    const j: any = await r.json();
    const g = j?.result?.[addr.toLowerCase()];
    if (g) return { state: "ok", g };
    return { state: j?.code === 1 ? "empty" : "busy" }; // code 1 = GoPlus answered OK; anything else (rate limit, error) = busy
  } catch { return { state: "busy" }; }
}
/** Up to 2 retries (600 ms, 1.5 s) when GoPlus is empty/errored/rate-limited. Shared cooldown + retry cap: under load or after a
 *  full failure, requests make a single attempt only, so retries cannot multiply into a storm. */
async function goplusFetch(addr: string, id: number): Promise<GpState> {
  let v = await goplusOnce(addr, id, 6000);
  const canRetry = () => Date.now() >= gpCooldownUntil && gpRetrying < GP_MAX_RETRYING;
  for (let i = 0; i < gpBackoff.length && v.state !== "ok" && canRetry(); i++) {
    gpRetrying++;
    try { await new Promise((r) => setTimeout(r, gpBackoff[i])); v = await goplusOnce(addr, id, 4000); } finally { gpRetrying--; }
  }
  if (v.state === "busy") gpCooldownUntil = Date.now() + GP_COOLDOWN_MS; else if (v.state === "ok") gpCooldownUntil = 0;
  return v;
}
async function evmCheck(addr: string, chain: string) {
  const c = EVM[chain]!;
  const marketP = marketOf(addr, chain);
  const decP = evmDecimals(chain, addr);
  const quoteP = Promise.all([marketP, decP]).then(async ([m, dec]) => {
    const amt = evmSellAmount(m.priceUsd, dec);
    return amt ? evmSellQuote(chain, addr, amt) : null;
  }).catch(() => null);
  const [gp, market, quote] = await Promise.all([
    cached(`goplus:${c.id}:${addr.toLowerCase()}`, () => goplusFetch(addr, c.id), (v) => v.state === "ok"),
    marketP,
    quoteP,
  ]);
  const dsr = market.pairs;
  const marketUnknown = market.failed;
  if (gp.state === "busy") throw new RugBusyError("The data source is busy. Try again in a few seconds");
  const g = gp.g;
  if (!g) throw new SolanaInputError(`This doesn't look like a token on ${chain}`);
  const liq = market.liquidityUsd;
  const created = market.createdAt;
  const age = created && isFinite(created) ? (Date.now() - created) / 3.6e6 : null;
  const price = market.priceUsd;
  const meta = pickTokenMeta([{ name: g.token_name, symbol: g.token_symbol }, ...dsMeta(addr, dsr)]);
  const scored = scoreEvm(g, liq, age, marketUnknown);
  const st0 = fillMarketFacts(dsStats(dsr), market);
  const { reasons, score, level } = finishEvm(applyEvmSellWarnings(scored.reasons, quote, liq), { marketUnknown, liquidityUsd: liq, ageHours: age, volume24hUsd: st0.volume24hUsd, quote });
  const sell = quote?.noRoute ? { canSell: "no route found", sellRoute: false as const } : quote ? { sellPriceImpactPct: quote.impactPct, sellTestUsd: 100 } : {};
  const st = fillMarketFacts(dsStats(dsr), market);
  return { score, level, reasons, confidence: marketUnknown ? "medium" : "high", unknownSignals: marketUnknown ? ["liquidity", "age"] : [], facts: { buyer: { ...evmExtra(g, dsr), ...sell }, ...meta, token: meta.tokenSymbol, creator: g.creator_address || null, owner: g.owner_address || null, holderCount: Number(g.holder_count || 0), liquidityUsd: liq, priceUsd: price, ageHours: age && +age.toFixed(1), buyTax: g.buy_tax, sellTax: g.sell_tax, ...st }, price, liq };
}
export const CHAINS = ["solana", "base", "bnb", "ethereum", "arbitrum"] as const; // EVM chains: add to EVM map (GoPlus chain id + DexScreener slug)

const verdictOf = (l: string, checks?: readonly { check?: string; points?: unknown }[] | null) =>
  (Array.isArray(checks) && checks.some((c) => c?.check === "already_rugged" && (Number(c.points) || 0) > 0))
    ? ALREADY_RUGGED_VERDICT
    : (l === "high" ? "Multiple high-risk patterns found." : l === "medium" ? "Some high-risk patterns found." : "No major high-risk patterns found.");
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; v: any }>();
let bypass = false;
/** noCache: skip the 60 s result cache and the stable-fact cache (used by the speed test). */
export async function rugCheck(mintRaw: string, chainRaw = "solana", opts: { noCache?: boolean } = {}) {
  const ck = `${(chainRaw || "solana").toLowerCase()}:${mintRaw.trim()}`;
  const hit = cache.get(ck);
  if (!opts.noCache && hit && Date.now() - hit.at < CACHE_MS) return { ...hit.v, cached: true };
  if (opts.noCache) { bypass = true; try { const v = finalizeReport(await rugCheckUncached(mintRaw, chainRaw)); return { ...v, cached: false }; } finally { bypass = false; } }
  const v: any = finalizeReport(await rugCheckUncached(mintRaw, chainRaw));
  if (!v?.facts?.jupiterMissing) cache.set(ck, { at: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return { ...v, cached: false };
}
const fnum = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const kUsd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M` : n >= 1000 ? `$${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : `$${Math.round(n)}`);
/**
 * Market danger warnings from 24h facts the check already has (no extra calls):
 * heavy selling (>= 1.5 sells per buy, 20+ sells, >= $1k volume), thin trading (< 0.1% of market cap, or < $5k when the
 * cap is unknown or under $50k), thin liquidity (< 2% of market cap when the cap is $50k-$50M), only buys and no sells (guarded).
 */
export function marketWarnings(out: any): Reason[] {
  const f = out?.facts ?? {}, b = (f.buyer && typeof f.buyer === "object" ? f.buyer : null) ?? (out?.buyer && typeof out.buyer === "object" ? out.buyer : {}) ?? {};
  const pick = (k: string) => fnum(f[k]) ?? fnum(b[k]);
  const have = new Set((Array.isArray(out?.checks) ? out.checks : []).map((c: any) => c?.check));
  if (f.marketUnknown || have.has("dead_token")) return [];
  const r: Reason[] = [];
  // 24h trading only from the summed pool facts (null when the market source failed), never a fallback source
  const vol = fnum(f.volume24hUsd), buys = fnum(f.buys24h), sells = fnum(f.sells24h), mcap = pick("marketCapUsd"), liq = pick("liquidityUsd") ?? fnum(f.liquidityUsd), age = fnum(f.ageHours);
  if (sells != null && sells >= 20 && vol != null && vol >= 1000 && sells / Math.max(1, buys ?? 0) >= 1.5 && !have.has("heavy_selling")) {
    const x = sells / Math.max(1, buys ?? 0);
    r.push({ check: "heavy_selling", points: 5, detail: `Heavy selling: ${x >= 10 ? Math.round(x) : x.toFixed(1)} sells per buy in 24h (${sells} sells vs ${buys ?? 0} buys).` });
  }
  // Only buys, no sells at all (sell-blocking pattern). Guard: 15+ buys, exactly 0 sells, and 15+ minutes old or $1k+ volume,
  // so a coin a couple of minutes old with a handful of buys never trips it. Unknown counts never fire.
  if (buys != null && sells != null && buys >= 15 && sells === 0 && ((age != null && age >= 0.25) || (vol != null && vol >= 1000)) && !have.has("only_buys")) {
    r.push({ check: "only_buys", points: 40, detail: `Only buys, no sells: ${buys} buys and 0 sells in 24h (selling may be blocked).` });
  }
  if (vol != null && vol > 0 && !(age != null && age < 1) && !have.has("thin_trading")) {
    const thin = mcap != null && mcap >= 50_000 ? vol < mcap * 0.001 : vol < 5000;
    if (thin) r.push({ check: "thin_trading", points: 3, detail: `Thin trading: ${kUsd(vol)} volume in 24h.` });
  }
  if (mcap != null && mcap >= 50_000 && mcap <= 50_000_000 && liq != null && liq > 0 && (liq / mcap) * 100 < 2 && !have.has("liquidity_vs_mcap")) {
    r.push({ check: "liquidity_vs_mcap", points: 8, detail: `Liquidity is ${((liq / mcap) * 100).toFixed(2)}% of market cap.` });
  }
  return r;
}
/** Adds market warnings (re-scoring) and the tension line to a finished check. */
export function finalizeReport(v: any) {
  if (!v || !Array.isArray(v.checks)) return v;
  const add = marketWarnings(v);
  let out = v;
  if (add.length) {
    const checks = [...v.checks, ...add].sort((a: any, b: any) => b.points - a.points);
    const score = totalScore(checks);
    const level = levelOf(score);
    out = { ...v, riskScore: score, riskLevel: level, checks, reasons: [...(Array.isArray(v.reasons) ? v.reasons : []), ...add.map((x) => x.detail)],
      buyerSummary: buyerSummary(level, checks.filter((x: any) => x.points > 0).map((x: any) => x.detail), v.confidence) };
  }
  return { ...out, verdict: verdictOf(out.riskLevel, out.checks), tensionLine: tensionFor(out) };
}
async function rugCheckUncached(mintRaw: string, chainRaw = "solana") {
  const c0 = (chainRaw || "solana").toLowerCase(); const chain = ALIAS[c0] ?? c0;
  if (!(CHAINS as readonly string[]).includes(chain)) throw new SolanaInputError(`chain must be one of: ${CHAINS.join(", ")}`);
  if (EVM[chain]) {
    const a = mintRaw.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new SolanaInputError(`token must be a ${chain} token contract address (0x...)`);
    const b = await evmCheck(a, chain);
    if (b.level === "low") logValidation(`${chain}:${a}`, b.score, b.price, b.liq, 10 * 60_000, chain);
    return { product: "RugRadar", chain, token: a, riskScore: b.score, riskLevel: b.level, confidence: b.confidence, unknownSignals: b.unknownSignals, verdict: verdictOf(b.level, b.reasons), buyerSummary: buyerSummary(b.level, b.reasons.filter((x) => x.points > 0).map((x) => x.detail), b.confidence), signalCount: countSignals(b.facts), reasons: b.reasons.map((x) => x.detail), checks: b.reasons, facts: b.facts,
      generatedAt: new Date().toISOString() };
  }
  const mint = mintRaw.trim();
  if (!B58.test(mint)) throw new SolanaInputError("mint is required (a Solana SPL token mint address)");
  const f = await gatherFacts(mint);
  const { base, ex, reasons, young, sg, score, level } = scoreSolana(f);
  const unknownSignals = [...base.unknownSignals, ...(ex ? ex.unknown : ["buyer signals"])]; const confidence = base.confidence;
  const { extra: _x, ...factsOnly } = f;
  if (level === "low") logValidation(mint, score, f.priceUsd, f.liquidityUsd);
  return {
    product: "RugRadar", chain, token: mint, ...(young ? { scoring: "new-coin scoring (under 10 minutes old)" } : {}), riskScore: score, riskLevel: level, confidence, unknownSignals, verdict: verdictOf(level, reasons),
    buyerSummary: buyerSummary(level, reasons.filter((x) => x.points > 0).map((x) => x.detail), confidence), buyer: ex?.signals ?? null,
    reasons: reasons.filter((x) => x.points > 0).map((x) => x.detail), checks: reasons,
    facts: { ...factsOnly, top1Pct: f.top1Pct && +f.top1Pct.toFixed(2), top10Pct: f.top10Pct && +f.top10Pct.toFixed(2), ageHours: f.ageHours && +f.ageHours.toFixed(1), ...fillMarketFacts(factsOnly, sg) },
    generatedAt: new Date().toISOString(),
  };
}

/** Solana total from gathered facts (pure): base checks + buyer checks, new-coin and established weighting, steal-power
 *  dedupe, soft-flag cap and the dead-token floor (50). */
export function scoreSolana(f: Facts) {
  const base = scoreFacts(f); const ex = f.extra;
  const reasons = dedupeSteal([...base.reasons, ...(ex?.checks ?? [])]).sort((a, b) => b.points - a.points);
  // Coins under 10 minutes old: warnings true of every new coin (age, thin liquidity, no socials yet) count far less;
  // fake volume and big creator holdings count more, since they separate bad launches from normal ones.
  const young = f.ageHours != null && f.ageHours < 10 / 60;
  if (young) {
    for (const x of reasons) {
      if (["age", "liquidity", "no_socials"].includes(x.check) && x.points > 0) { x.points = Math.round(x.points / 4); x.detail += " (down-weighted: normal for a coin under 10 minutes old)"; }
      if (["inorganic_volume", "dev_holding"].includes(x.check) && x.points > 0) { x.points = Math.round(x.points * 1.6); x.detail += " (weighted up for a brand-new coin)"; }
    }
    reasons.sort((a, b) => b.points - a.points);
  }
  // Established (Jupiter-verified, highly organic, $1B+ cap): issuer authorities are normal for e.g. stablecoins; keep them visible at low weight.
  const sg = (ex?.signals ?? {}) as any;
  if (sg.jupiterVerified && Number(sg.organicScore) >= 90 && Number(sg.marketCapUsd) >= 1e9) {
    for (const x of reasons) if (["mint_authority", "freeze_authority"].includes(x.check) && x.points > 0) { x.points = Math.round(x.points / 4); x.detail += " (down-weighted: established, verified token)"; }
    reasons.push({ check: "established", points: 0, detail: `Established: Jupiter-verified, $${Math.round(sg.marketCapUsd / 1e6).toLocaleString("en-US")}M market cap, organic score ${sg.organicScore}.` });
  }
  // Established (Jupiter-verified, organic >= 60, $100M+ cap, 90+ days): creator history, LP burn and mutable metadata say nothing
  // about such a token (BONK/WIF deployers left dead test mints behind; JUP's old standard pool is not LP-burned).
  if (isEstablished(sg, f.ageHours)) for (const x of reasons) if (["deployer_history", "known_pattern", "shared_funder", "metadata_mutable", "lp_unlocked"].includes(x.check) && x.points > 0) { x.points = 0; x.detail += " (not scored: established, verified token)"; }
  let score = totalScore(reasons);
  // Dead token: market data answered, no pool/liquidity left, no live pump.fun curve, and over a week old -> always high (floor 50).
  if (isDeadToken(f, sg)) { const pts = deadTokenPoints(score); reasons.unshift({ check: "dead_token", points: pts, detail: "Dead token: no liquidity left and no way to sell, over a week old (rated high regardless of other checks)." }); score = totalScore(reasons); }
  // Already rugged: 24h price AND 24h liquidity both down 95%+ (Jupiter stats already on the check). Score 100, danger warning only.
  if (isAlreadyRugged(sg.priceChange24hPct, sg.liquidityChange24hPct)) {
    reasons.unshift(alreadyRuggedReason(Number(sg.priceChange24hPct), Number(sg.liquidityChange24hPct)));
    score = totalScore(reasons);
  }
  return { base, ex, reasons, young, sg, score, level: levelOf(score) };
}
export function isEstablished(sg: any, ageHours: number | null): boolean {
  return !!sg?.jupiterVerified && Number(sg.organicScore) >= 60 && Number(sg.marketCapUsd) >= 1e8 && ageHours != null && ageHours >= 90 * 24;
}
/** Liquidity is only "unknown" when DexScreener/Gecko failed AND Jupiter did not fill in a USD figure. */
export function isMarketUnknown(marketFailed: boolean, liquidityUsd: number | null | undefined): boolean {
  return !!marketFailed && !(Number(liquidityUsd) > 0);
}

export function isDeadToken(f: { marketUnknown?: boolean; liquidityUsd: number | null; ageHours: number | null; ageMinHours?: number | null }, sg: any): boolean {
  const age = f.ageHours ?? f.ageMinHours ?? null;
  return !f.marketUnknown && (f.liquidityUsd == null || f.liquidityUsd < 100) && sg?.sellableOnPumpCurve !== true && !String(sg?.canSell ?? "").startsWith("yes") && age != null && age >= 24 * 7;
}

/** Number of populated buyer-facing data fields (nested, excluding nulls), for honest comparisons. */
export function countSignals(o: unknown): number {
  if (o == null) return 0; if (Array.isArray(o)) return 1; if (typeof o === "object") return Object.values(o as object).reduce((a: number, v) => a + countSignals(v), 0); return 1;
}
