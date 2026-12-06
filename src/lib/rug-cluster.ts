/**
 * RugRadar "same buyer, many wallets" warning (Solana, paid report only).
 * Looks at the 20 largest token accounts, drops pool / curve / program accounts (off-curve owners), reads when each remaining
 * wallet first got the token (oldest signature of its token account, Helius getSignaturesForAddress, 1 credit each, one
 * batched call), then finds the biggest group of wallets whose first buys fall inside a 6-minute window. If that group holds
 * a big share of supply it is a likely single buyer split across wallets. Danger warning only: it is shown but never changes the
 * 0-100 score. Public on-chain data only, no wallet names. At most 22 Helius credits per uncached check (1 largest accounts, 1 owners,
 * up to 20 signature reads; the free public RPC is rate-limited from the server), cached 30 min per mint, own daily guard plus the shared Helius day / month budget.
 */
import { heliusStatus, noteHttp } from "./paper/helius.js";

export const WINDOW_MS = 6 * 60_000, MIN_WALLETS = 4, MIN_PCT = 25, MIN_AGE_HOURS = 1, MAX_ACCOUNTS = 20, SIG_LIMIT = 1000, BATCH = 10;
export const DAILY_CREDITS = Number(process.env.RUG_CLUSTER_DAILY_CREDITS ?? 3000);
const CACHE_MS = Number(process.env.RUG_CLUSTER_CACHE_MS ?? 30 * 60_000);
const key = () => process.env.HELIUS_API_KEY || process.env.GROKBOT_API_KEY || "";
const day = () => new Date().toISOString().slice(0, 10);
let spent = { day: day(), n: 0 };
export const clusterSpent = () => (spent.day === day() ? spent.n : 0);
export function __resetClusterGuard() { spent = { day: day(), n: 0 }; cache.clear(); }
export function clusterAllowed(n = MAX_ACCOUNTS + 2): boolean {
  if (!key() || clusterSpent() + n > DAILY_CREDITS) return false;
  try { const s = heliusStatus(); if (s.todayCredits + n + 25 > 30_000 || s.monthToDateCredits + n + 25 > 950_000) return false; } catch {}
  return true;
}
function charge(n: number) { if (spent.day !== day()) spent = { day: day(), n: 0 }; spent.n += n; try { noteHttp(n); } catch {} }

export type Holder = { wallet: string; pct: number; firstTs: number };
export type SameBuyer = { wallets: number; supplyPct: number; windowMin: number; analyzed: number; top20Pct: number; credits: number; flagged: boolean };

/** Pure: the biggest-share group of holders whose first buys fit inside `windowMs` (anchored at each holder's first buy). */
export function bestCluster(rows: Holder[], windowMs = WINDOW_MS): { members: Holder[]; pct: number } {
  const s = [...rows].filter((r) => isFinite(r.firstTs) && r.pct > 0).sort((a, b) => a.firstTs - b.firstTs);
  let best: Holder[] = [], bestPct = 0;
  for (let i = 0; i < s.length; i++) {
    const g = s.filter((r) => r.firstTs >= s[i]!.firstTs && r.firstTs - s[i]!.firstTs <= windowMs);
    const p = g.reduce((a, r) => a + r.pct, 0);
    if (p > bestPct) { best = g; bestPct = p; }
  }
  return { members: best, pct: bestPct };
}
/** Pure verdict from analysed holders. Flags only: 4+ wallets, 25%+ of supply, all inside the window. */
export function judge(rows: Holder[], credits = 0): SameBuyer {
  const { members, pct } = bestCluster(rows);
  const span = members.length ? Math.max(...members.map((m) => m.firstTs)) - Math.min(...members.map((m) => m.firstTs)) : 0;
  return { wallets: members.length, supplyPct: +pct.toFixed(1), windowMin: +(span / 60_000).toFixed(1), analyzed: rows.length, top20Pct: +rows.reduce((a, r) => a + r.pct, 0).toFixed(1), credits, flagged: members.length >= MIN_WALLETS && pct >= MIN_PCT };
}
export const sameBuyerText = (r: SameBuyer) => `${r.supplyPct}% of supply is held by ${r.wallets} wallets that first bought within ${Math.max(1, Math.ceil(r.windowMin))} minutes of each other: they look like one buyer split across many wallets, who could sell together.`;

let lastWarn = 0;
const warn = (m: string) => { if (Date.now() - lastWarn > 5000) { lastWarn = Date.now(); console.warn(`[rug-cluster] ${m}`); } };
async function isWallet(a: string): Promise<boolean> { try { const { isOffCurveAddress } = await import("@solana/kit"); return !isOffCurveAddress(a as any); } catch { return false; } }

async function hel(method: string, params: unknown[]): Promise<any> {
  charge(1);
  const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${key()}`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(3000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j: any = await r.json(); return j?.result ?? null;
}
/** Token accounts of the 20 largest holders -> {owner wallet, account, pct}. 2 Helius credits. */
async function topWallets(mint: string, supply: number): Promise<{ wallet: string; account: string; pct: number }[] | null> {
  const big: any = await hel("getTokenLargestAccounts", [mint]);
  const list: any[] = Array.isArray(big?.value) ? big.value.slice(0, MAX_ACCOUNTS) : [];
  if (!list.length || !(supply > 0)) return null;
  const accts: any = await hel("getMultipleAccounts", [list.map((x) => x.address), { encoding: "jsonParsed" }]);
  if (!Array.isArray(accts?.value)) return null;
  const out: { wallet: string; account: string; pct: number }[] = [];
  for (let i = 0; i < list.length; i++) {
    const owner = accts.value[i]?.data?.parsed?.info?.owner;
    const amt = Number(list[i].uiAmount ?? 0);
    if (typeof owner !== "string" || !(amt > 0) || !(await isWallet(owner))) continue; // pools, bonding curves, program accounts
    out.push({ wallet: owner, account: list[i].address, pct: (amt / supply) * 100 });
  }
  // one wallet can own several of the 20 accounts: merge by wallet
  const m = new Map<string, { wallet: string; account: string; pct: number }>();
  for (const r of out) { const h = m.get(r.wallet); if (h) h.pct += r.pct; else m.set(r.wallet, { ...r }); }
  return [...m.values()];
}

/** First-receive time of each token account: oldest successful signature, one batched Helius call. Accounts with 1000+ signatures are skipped (history incomplete). */
async function firstTimes(accounts: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(); if (!accounts.length) return out;
  // Helius free plan allows ~10 requests per second: two batches of 10 with a pause between them.
  for (let i = 0; i < accounts.length; i += BATCH) {
    if (i) await new Promise((r) => setTimeout(r, 1100));
    const part = accounts.slice(i, i + BATCH);
    charge(part.length);
    const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${key()}`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(4000),
      body: JSON.stringify(part.map((a, k) => ({ jsonrpc: "2.0", id: k, method: "getSignaturesForAddress", params: [a, { limit: SIG_LIMIT, commitment: "confirmed" }] }))) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const arr: any = await r.json(); if (!Array.isArray(arr)) throw new Error("batch");
    for (const x of arr) {
      const sigs: any[] = Array.isArray(x?.result) ? x.result : []; if (!sigs.length || sigs.length >= SIG_LIMIT) continue;
      const ok = sigs.filter((s) => !s.err && Number.isFinite(Number(s.blockTime))); if (!ok.length) continue;
      out.set(part[Number(x.id)]!, Number(ok[ok.length - 1].blockTime) * 1000);
    }
  }
  return out;
}

/** Uncached analysis. null = unavailable (guard, no key, RPC error, nothing to analyse). */
export async function analyzeSameBuyer(mint: string, supply: number): Promise<SameBuyer | null> {
  if (!clusterAllowed(MAX_ACCOUNTS + 2)) return null;
  const before = clusterSpent();
  try {
    const tops = await topWallets(mint, supply); if (!tops?.length) return null;
    const times = await firstTimes(tops.map((t) => t.account));
    const rows: Holder[] = tops.filter((t) => times.has(t.account)).map((t) => ({ wallet: t.wallet, pct: t.pct, firstTs: times.get(t.account)! }));
    if (rows.length < MIN_WALLETS) return null;
    return judge(rows, clusterSpent() - before);
  } catch (e: any) { warn(`failed: ${String(e?.message ?? e).replace(/api-key=[^&\s"]+/gi, "").slice(0, 60)}`); return null; }
}

const cache = new Map<string, { at: number; p: Promise<SameBuyer | null> }>();
let queue: Promise<SameBuyer | null> = Promise.resolve(null); // one analysis at a time: keeps the Helius request rate low
/** Cached (30 min) per mint; a null result is only kept 2 minutes. Never throws. Eligible: Solana, 1+ hour old, not an established token. */
export function sameBuyerFor(mint: string, supply: number, ageHours: number | null): Promise<SameBuyer | null> {
  if (!(ageHours != null && ageHours >= MIN_AGE_HOURS)) return Promise.resolve(null);
  const h = cache.get(mint);
  if (h && Date.now() - h.at < CACHE_MS) return h.p;
  const p = (queue = queue.then(() => analyzeSameBuyer(mint, supply).catch(() => null)));
  const e = { at: Date.now(), p }; cache.set(mint, e); if (cache.size > 300) cache.delete(cache.keys().next().value!);
  p.then((v) => { if (v == null && cache.get(mint) === e) e.at = Date.now() - CACHE_MS + 120_000; });
  return p;
}

/** Pure: add the warning to a finished report. Shown only (never changes riskScore / riskLevel); unchanged when not flagged. */
export function applySameBuyer<T extends Record<string, any>>(out: T, r: SameBuyer | null): T {
  if (!r) return out;
  const buyer = { ...(out.buyer && typeof out.buyer === "object" ? out.buyer : {}), sameBuyerWallets: r.flagged ? r.wallets : 0, sameBuyerSupplyPct: r.flagged ? r.supplyPct : 0, sameBuyerWindowMin: r.flagged ? r.windowMin : null, sameBuyerChecked: r.analyzed };
  if (!r.flagged) return { ...out, buyer };
  const detail = sameBuyerText(r);
  const checks = [...(Array.isArray(out.checks) ? out.checks : []), { check: "same_buyer", points: 15, detail, shownOnly: true }];
  return { ...out, buyer, checks, reasons: [...(Array.isArray(out.reasons) ? out.reasons : []), detail] };
}
