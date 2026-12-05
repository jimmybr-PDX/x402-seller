/**
 * Express middleware: 1 free full report per agent per day on the paid RugRadar HTTP routes (see agent-free.ts).
 * Runs after the credit-key middleware and before the x402 payment middleware. Requests that carry a payment
 * header are never touched (paid x402 path unchanged). Everything else gets the free report when it is still
 * available, or the normal 402 with a plain line about the free report and (from cache only) a vague danger hint.
 */
import type { NextFunction, Request, Response } from "express";
import { isSelfFetch, agentEligible, agentFreeLeftToday, agentFreeStatus, agentFreeTerms, claimAgentFree, dangerHint, noteHint, noteSkipped, refundAgentFree } from "./agent-free.js";

export type AgentFreeDeps = {
  paths: Set<string>;
  priceUsd: string;
  /** Full report for a token (the same function the credit-key path uses). */
  run: (token: string, chain: string) => Promise<any>;
  resolveChain: (token: string, chain: string) => Promise<string>;
  decorate: (out: any) => Record<string, unknown>;
  errorKind: (e: unknown) => "input" | "busy" | "other";
  tip?: () => string;
};
const CHAINS = new Set(["solana", "base", "bnb", "ethereum", "arbitrum"]);
export function validShape(token: string, chain: string): boolean {
  if (chain && !CHAINS.has(chain)) return false;
  const sol = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token), evm = /^0x[0-9a-fA-F]{40}$/.test(token);
  return chain ? (chain === "solana" ? sol : evm) : sol || evm;
}

export function agentFreeMiddleware(d: AgentFreeDeps) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" || !d.paths.has(req.path)) return next();
    if (req.header("payment-signature") || req.header("x-payment")) return next();
    const ua = String(req.header("user-agent") ?? "");
    const eligible = agentEligible(req.method, ua, !!res.locals?.wasHead), self = isSelfFetch(ua);
    if (!eligible && !self) noteSkipped();
    const token = String(req.query.token ?? req.query.mint ?? "").trim();
    const chainQ = String(req.query.chain ?? "").trim().toLowerCase();
    let state: "available" | "used" | "cap" | "off" | "none" = eligible ? "available" : "none";
    if (eligible && validShape(token, chainQ)) {
      const c = claimAgentFree(req.ip || req.socket.remoteAddress);
      if (c.ok) {
        try {
          const out = await d.run(token, await d.resolveChain(token, chainQ));
          if (out?.error) throw Object.assign(new Error(String(out.message ?? out.error)), { kind: "failed" });
          res.set("Cache-Control", "no-store").json({
            ...out, ...d.decorate(out), paidWith: "free_agent_report",
            freeReport: { used: true, terms: agentFreeTerms(d.priceUsd), next: "Your free report for today is used. Pay the x402 requirement or send a RugRadar credit key for the next check.", freeLeftTodayAllAgents: agentFreeLeftToday() },
            ...(d.tip ? { tip: d.tip() } : {}),
          });
        } catch (e) {
          refundAgentFree(c);
          const msg = e instanceof Error ? e.message : String(e), kind = (e as any)?.kind === "failed" ? "failed" : d.errorKind(e);
          const note = "You weren't charged and this did not use your free report.";
          if (kind === "input") res.status(400).json({ error: "bad_input", message: `${msg}. ${note}` });
          else if (kind === "busy") res.status(503).set("Retry-After", "5").json({ error: "busy", message: `${msg}. ${note}` });
          else if (kind === "failed") res.status(422).json({ error: "check_failed", message: `${msg}. ${note}` });
          else res.status(503).json({ error: "rpc_unavailable", message: `Public RPC / token data did not answer; retry shortly. ${note}` });
        }
        return;
      }
      state = c.reason;
    }
    // Normal x402 402: add the free-report line and a cache-only danger hint to the JSON body.
    const orig = res.json.bind(res);
    res.json = ((b: any) => {
      if (res.statusCode === 402 && b && typeof b === "object" && !Array.isArray(b) && b.error === "payment_required") {
        const hint = dangerHint(token, chainQ); if (!self) noteHint(!!hint);
        const status = agentFreeStatus(state);
        b = { ...b, freeReport: `${agentFreeTerms(d.priceUsd)}${status ? " " + status : ""}`, ...(hint ? { dangerHint: hint } : {}) };
      }
      return orig(b);
    }) as typeof res.json;
    next();
  };
}
