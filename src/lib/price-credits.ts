/**
 * Pay for /price (and MCP token_price) from a RugRadar credit key.
 * Accounting: 1 credit = RUG_PRICE ($0.01 by default). /price costs TOKEN_PRICE ($0.005) = 0.5 credit, so the
 * cost is TOKEN_PRICE / RUG_PRICE credits (balances are plain numbers; fractions are kept to 1e-6). A call that
 * fails after the spend (no price found, upstream error) refunds the same amount. Other routes are untouched.
 */
import type { NextFunction, Request, Response } from "express";
const num = (p: string) => { const n = Number(String(p).replace(/[^0-9.]/g, "")); return Number.isFinite(n) ? n : 0; };
export const priceCredits = (tokenPrice: string, rugPrice: string): number => { const r = num(rugPrice); return r > 0 ? Math.round((num(tokenPrice) / r) * 1e6) / 1e6 : 1; };

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
export type PriceKeyDeps = {
  cost: number;
  spend: (key: string, amount: number) => Promise<number | null>;
  refund: (key: string, amount: number) => Promise<void>;
  run: (token: string, chain?: string) => Promise<any>;
  isBadInput: (e: unknown) => boolean;
};
export type PriceKeyResult = { status: number; body: any; credits?: number };

/** null = the key cannot pay (unknown or balance below cost): the caller falls back to the normal x402 payment. */
export async function priceWithKey(d: PriceKeyDeps, key: string, token: string, chain?: string): Promise<PriceKeyResult | null> {
  token = token.trim();
  if (!token || token.length > 44) return { status: 400, body: { error: "bad_input", message: "token is required (symbol like ETH, an 0x ERC-20 address or a Solana mint). You were not charged." } };
  const left = await d.spend(key, d.cost).catch(() => null);
  if (left == null) return null;
  try {
    const out = await d.run(token, chain);
    if (out?.error) { await d.refund(key, d.cost); return { status: 422, body: { ...out, message: `${out.message}. Your credits were refunded.`, credits_remaining: r6(left + d.cost) } }; }
    return { status: 200, credits: left, body: { ...out, paidWith: "credits", creditsCharged: d.cost, credits_remaining: left } };
  } catch (err) {
    await d.refund(key, d.cost);
    const msg = err instanceof Error ? err.message : String(err);
    return d.isBadInput(err)
      ? { status: 400, body: { error: "bad_input", message: `${msg}. Your credits were refunded.`, credits_remaining: r6(left + d.cost) } }
      : { status: 503, body: { error: "rpc_unavailable", message: "Public RPC nodes did not answer; retry shortly. Your credits were refunded.", credits_remaining: r6(left + d.cost) } };
  }
}

/** Express middleware for GET /price: a credit key pays; no key, unknown key or too little balance falls through to x402. */
export function priceKeyMiddleware(d: PriceKeyDeps, balance: (key: string) => Promise<number | null>, decorate: (body: any) => any = (b) => b) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.header("x-rugradar-key");
    if (!key || key.length > 200 || req.method !== "GET" || req.path !== "/price") return next();
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const chain = typeof req.query.chain === "string" ? req.query.chain : undefined;
    const r = await priceWithKey(d, key, token, chain).catch(() => null);
    if (!r) { res.set("X-RugRadar-Credits", String((await balance(key).catch(() => 0)) ?? 0)); return next(); }
    if (r.credits != null) res.set("X-RugRadar-Credits", String(r.credits));
    res.status(r.status).json(r.status === 200 ? decorate(r.body) : r.body);
  };
}
