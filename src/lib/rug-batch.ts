/**
 * RugRadar batch danger check: up to RUG_BATCH_MAX (10) tokens in one paid call ($0.01 per unique token).
 * Reuses the existing check engine (rugCheck: same score, same 60 s result cache, same GoPlus/DexScreener/Jupiter
 * limits) in a small worker pool, so memory stays flat and cache hits are shared with single checks. It does NOT build
 * the paid live report (no pump.fun trade stash, no Helius), so a batch spends 0 Helius credits.
 * Danger warnings only: score, level, plain reasons, can-you-sell. No wallets, no buyer/creator detail.
 * All-or-nothing billing: any failed item turns the response into a 4xx/5xx (x402 settles only on 2xx), so a failed
 * batch is never charged; the items that did finish come back in `results` so the caller can resend the rest.
 */
import { rugCheck, RugBusyError, CHAINS } from "./rug.js";
import { SolanaInputError } from "./solana.js";
import { resolveRugChain } from "./rugradar-web.js";

export const BATCH_MAX = Math.max(1, Math.min(25, Number(process.env.RUG_BATCH_MAX ?? 10) || 10));
const CONCURRENCY = 3, MAX_ACTIVE_BATCHES = 2, ITEM_TIMEOUT_MS = Number(process.env.RUG_BATCH_ITEM_MS ?? 20_000);
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, EVM = /^0x[0-9a-fA-F]{40}$/;

export type BatchItem = { token: string; chain?: string };
export type BatchInput = { items: BatchItem[]; tooMany: boolean; dropped: number };

/** Accepts tokens as an array of strings or {token, chain} objects, or a comma/space separated string; `chain` applies to items without their own. De-duplicated (you pay once per unique token). */
export function parseBatchInput(body: unknown, query: Record<string, unknown> = {}): BatchInput {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const raw = b.tokens ?? b.token ?? query.tokens ?? query.token;
  const defChain = String(b.chain ?? query.chain ?? "").trim().toLowerCase();
  const list: unknown[] = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,]+/) : [];
  const seen = new Set<string>(), items: BatchItem[] = [];
  let dropped = 0;
  for (const x of list) {
    const token = String(typeof x === "object" && x ? (x as any).token ?? (x as any).mint ?? "" : x ?? "").trim();
    if (!token) continue;
    const chain = String(typeof x === "object" && x ? (x as any).chain ?? "" : "").trim().toLowerCase() || defChain;
    const k = `${chain}:${token.startsWith("0x") ? token.toLowerCase() : token}`;
    if (seen.has(k)) { dropped++; continue; }
    seen.add(k); items.push({ token, ...(chain ? { chain } : {}) });
  }
  return { items, tooMany: items.length > BATCH_MAX, dropped };
}
/** Number of tokens billed: unique tokens, at least 1 (price shown on the 402) and at most BATCH_MAX (anything larger is a 400 and never charged). */
export const batchCount = (body: unknown, query: Record<string, unknown> = {}) => Math.max(1, Math.min(BATCH_MAX, parseBatchInput(body, query).items.length));
/** "$0.07" style price for n tokens at a per-token price like "$0.01". */
export function batchPrice(n: number, unit: string): string {
  const u = Number(String(unit).replace(/[^0-9.]/g, "")) || 0, t = n * u;
  return `$${Math.abs(t * 100 - Math.round(t * 100)) < 1e-9 ? t.toFixed(2) : +t.toFixed(6)}`;
}
/** Format problems in the request itself (all rejected before any check runs, never charged). */
export function validateItems(items: BatchItem[]): string | null {
  if (!items.length) return `tokens is required: send 1-${BATCH_MAX} token addresses (Solana mints or 0x contracts)`;
  if (items.length > BATCH_MAX) return `At most ${BATCH_MAX} tokens per batch (got ${items.length}); split it into more than one call`;
  const bad = items.filter((i) => {
    const c = i.chain === "bsc" ? "bnb" : i.chain === "eth" ? "ethereum" : i.chain === "arb" ? "arbitrum" : i.chain;
    return (!!c && c !== "auto" && !(CHAINS as readonly string[]).includes(c)) || !(B58.test(i.token) || EVM.test(i.token));
  });
  return bad.length ? `Not a valid token address or chain: ${bad.slice(0, 3).map((i) => i.token.slice(0, 12) + "…").join(", ")}${bad.length > 3 ? ` (+${bad.length - 3} more)` : ""}. Use Solana base58 mints or 0x contracts; chain is one of ${CHAINS.join(", ")}` : null;
}

export type ItemResult =
  | { ok: true; token: string; chain: string; riskScore: number; riskLevel: string; confidence: string | null; verdict: string | null; tensionLine: string | null; reasons: string[]; canSell: boolean | string | null; cached: boolean }
  | { ok: false; token: string; chain: string | null; error: "bad_input" | "busy" | "unsupported" | "unavailable"; message: string };

/** Compact danger-only view of one check result. */
export function compactItem(out: any, token: string, chain: string): ItemResult {
  const b = (out?.buyer && typeof out.buyer === "object" ? out.buyer : null) ?? (out?.facts?.buyer && typeof out.facts.buyer === "object" ? out.facts.buyer : null);
  const cs = b?.canSell;
  return { ok: true, token: String(out?.token ?? token), chain: String(out?.chain ?? chain), riskScore: Number(out?.riskScore), riskLevel: String(out?.riskLevel), confidence: out?.confidence ?? null, verdict: out?.verdict ?? null, tensionLine: out?.tensionLine ?? null, reasons: Array.isArray(out?.reasons) ? out.reasons.slice(0, 12).map(String) : [], canSell: typeof cs === "boolean" || typeof cs === "string" ? cs : null, cached: !!out?.cached };
}

export type BatchDeps = { check: (token: string, chain: string) => Promise<any>; resolveChain: (token: string, chain?: string) => Promise<string> };
export const defaultBatchDeps: BatchDeps = { check: (t, c) => rugCheck(t, c), resolveChain: (t, c) => resolveRugChain(t, c) };
let active = 0;
export const __batchActive = () => active;

async function one(it: BatchItem, deps: BatchDeps): Promise<ItemResult> {
  let chain: string | null = null;
  try {
    chain = await deps.resolveChain(it.token, it.chain);
    const out = await Promise.race([deps.check(it.token, chain), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), ITEM_TIMEOUT_MS).unref?.())]);
    if (out?.error) return { ok: false, token: it.token, chain, error: "unsupported", message: String(out.message ?? out.error) };
    return compactItem(out, it.token, chain);
  } catch (e) {
    if (e instanceof SolanaInputError) return { ok: false, token: it.token, chain, error: "bad_input", message: e.message };
    if (e instanceof RugBusyError) return { ok: false, token: it.token, chain, error: "busy", message: e.message };
    return { ok: false, token: it.token, chain, error: "unavailable", message: "Token data sources did not answer" };
  }
}

export type BatchOutcome = { status: 200 | 400 | 422 | 503; results: ItemResult[]; busy?: boolean };
/** Runs the checks (3 at a time, at most 2 batches at once on the whole server). Throws RugBusyError when the server is full. */
export async function runBatch(items: BatchItem[], deps: BatchDeps = defaultBatchDeps): Promise<BatchOutcome> {
  if (active >= MAX_ACTIVE_BATCHES) throw new RugBusyError("Batch checks are busy");
  active++;
  try {
    const results: ItemResult[] = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => { while (next < items.length) { const i = next++; results[i] = await one(items[i]!, deps); } }));
    const failed = results.filter((r) => !r.ok) as Extract<ItemResult, { ok: false }>[];
    if (!failed.length) return { status: 200, results };
    if (failed.some((f) => f.error === "busy" || f.error === "unavailable")) return { status: 503, results, busy: true };
    return { status: failed.every((f) => f.error === "bad_input") ? 400 : 422, results };
  } finally { active--; }
}

/** Response body for a batch (200 with every item ok, or the uncharged error body that still lists finished items). */
export function batchBody(out: BatchOutcome, priceUnit: string, tip?: string) {
  const ok = out.results.filter((r) => r.ok) as Extract<ItemResult, { ok: true }>[];
  const n = out.results.length;
  if (out.status === 200) {
    const top = [...ok].sort((a, b) => b.riskScore - a.riskScore)[0];
    return { product: "RugRadar", batch: true, count: n, priceUsd: Number(batchPrice(n, priceUnit).slice(1)), results: out.results, summary: { highRisk: ok.filter((r) => r.riskLevel === "high").length, mediumRisk: ok.filter((r) => r.riskLevel === "medium").length, lowRisk: ok.filter((r) => r.riskLevel === "low").length, highestRisk: top ? { token: top.token, chain: top.chain, riskScore: top.riskScore } : null }, note: "Danger warnings only: a low score is not a safety guarantee and never a buy signal.", ...(tip ? { tip } : {}) };
  }
  const why = out.status === 503 ? "A data source was busy or did not answer for at least one token" : "At least one token could not be checked";
  return { error: out.status === 503 ? "batch_incomplete" : out.status === 400 ? "bad_input" : "batch_failed", message: `${why}. The whole batch was not charged. Fix or drop the failed tokens and resend (finished checks are cached, so a resend is quick).`, charged: false, results: out.results };
}

// ---------- prepaid credit key path (1 credit = 1 token) ----------
export type CreditDeps = { spendN: (key: string, n: number) => Promise<number | null>; refundN: (key: string, n: number) => Promise<void> };
export type CreditRun = { kind: "no_credits" } | { kind: "bad"; message: string } | { kind: "done"; outcome: BatchOutcome; left: number };
/** All or nothing: spends one credit per unique token up front, refunds all of them when the batch does not fully succeed. */
export async function runBatchWithCredits(key: string, input: BatchInput, cd: CreditDeps, deps: BatchDeps = defaultBatchDeps): Promise<CreditRun> {
  const bad = validateItems(input.items);
  if (bad) return { kind: "bad", message: bad };
  const n = input.items.length;
  const left = await cd.spendN(key, n).catch(() => null);
  if (left == null) return { kind: "no_credits" };
  try {
    const outcome = await runBatch(input.items, deps);
    if (outcome.status !== 200) { await cd.refundN(key, n); return { kind: "done", outcome, left: left + n }; }
    return { kind: "done", outcome, left };
  } catch (e) { await cd.refundN(key, n); throw e; }
}

// ---------- MCP tool rug_check_batch ----------
export type McpBatchCtx = { publicUrl: string; priceUnit: string; credits: CreditDeps; deps?: BatchDeps };
const mcpText = (o: unknown, isError = false) => ({ result: { isError, content: [{ type: "text", text: JSON.stringify(o) }], structuredContent: o } });
export async function mcpRugBatch(args: any, headerKey: string | undefined, c: McpBatchCtx) {
  const input = parseBatchInput(args ?? {});
  const bad = validateItems(input.items);
  if (bad) return mcpText({ error: "invalid_input", message: `${bad}. You were not charged.` }, true);
  const key = headerKey || (typeof args?.api_key === "string" ? args.api_key : "");
  if (key) {
    try {
      const r = await runBatchWithCredits(key, input, c.credits, c.deps);
      if (r.kind === "bad") return mcpText({ error: "invalid_input", message: `${r.message}. You were not charged.` }, true);
      if (r.kind === "done") {
        const body = batchBody(r.outcome, c.priceUnit);
        return mcpText({ ...body, ...(r.outcome.status === 200 ? { paidWith: "credits", credits_remaining: r.left } : { refunded: true, credits_remaining: r.left }) }, r.outcome.status !== 200);
      }
    } catch (e) { return mcpText({ error: "busy", message: `${String((e as Error).message ?? e)}. Your credits were refunded.`, refunded: true }, true); }
  }
  const n = input.items.length, price = batchPrice(n, c.priceUnit);
  const url = `${c.publicUrl}/rug-check/batch`;
  let requirement: unknown = null;
  try { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "user-agent": "rugradar-mcp-self (self)" }, body: JSON.stringify({ tokens: input.items.map((i) => (i.chain ? { token: i.token, chain: i.chain } : i.token)) }), signal: AbortSignal.timeout(5000) }); const h = r.headers.get("payment-required"); requirement = h ? JSON.parse(Buffer.from(h, "base64").toString()) : null; } catch {}
  return mcpText({ error: "payment_required", priceUsd: Number(price.slice(1)), count: n, perToken: c.priceUnit, payWith: { x402: { url, method: "POST", body: { tokens: input.items.map((i) => i.token) }, paymentRequired: requirement }, credits: { buy: `${c.publicUrl}/credits/buy?credits=100`, use: `send header X-RugRadar-Key or pass api_key; ${n} credit${n === 1 ? "" : "s"} for this batch` } } }, true);
}
