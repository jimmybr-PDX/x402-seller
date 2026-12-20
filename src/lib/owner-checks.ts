/**
 * Owner-only read of private RugRadar paid token checks, for the private paper-only caller-wallet tracker.
 * PRIVATE: never public, never in RugRadar output. Requires an owner key (RUGRADAR_OWNER_KEY_HASHES) in a header.
 * Sources: wallet-checks.json (durable private store; paid x402 checks) + payments.jsonl (local; route + tx).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { Request, Response } from "express";
import { loadDoc } from "./credits.js";
import { WH_DOC, normWallet, type WRow } from "./wallet-history.js";

export const OWNER_CHECKS_PATH = "/rugradar/owner/checks";
const RUG_ROUTES = new Set(["/rug-check", "/token-safety", "/honeypot-check"]);
const sha = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time match of a presented key against the configured owner-key SHA-256 hashes. */
export function ownerKeyMatches(key: string, raw = process.env.RUGRADAR_OWNER_KEY_HASHES ?? ""): boolean {
  if (!key || !raw || key.length > 300) return false;
  const h = sha(key);
  let ok = false;
  for (const x of raw.split(",")) {
    const t = x.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(t) && timingSafeEqual(h, Buffer.from(t, "hex"))) ok = true;
  }
  return ok;
}
/** Key from x-owner-key or Authorization: Bearer. Query strings are never read. */
export function headerKey(req: Request): string {
  const a = String(req.header("x-owner-key") ?? "").trim();
  if (a) return a;
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.header("authorization") ?? "").trim());
  return m ? m[1]! : "";
}

export type OwnerCheck = { payer: string; chain: string | null; token: string; route: string | null; score: number | null; tx: string | null; timestamp: string; at: number; priceUsd: number | null; marketCapUsd: number | null; liquidityUsd: number | null; volume24hUsd: number | null; symbol: string | null };
type Pay = { type?: string; confirmed?: boolean; route?: string; payer?: string | null; transaction?: string | null; query?: string; at?: string };

export function mergeChecks(wh: WRow[], pays: Pay[]): OwnerCheck[] {
  const out: OwnerCheck[] = [];
  const paid = wh.filter((r) => r && r.src === "x402" && r.w && r.t && Number.isFinite(r.at));
  for (const r of paid) out.push({ payer: normWallet(r.w), chain: r.c || null, token: r.t, route: r.r ?? null, score: r.s ?? null, tx: r.x ?? null, timestamp: new Date(r.at).toISOString(), at: r.at, priceUsd: r.p ?? null, marketCapUsd: r.mc ?? null, liquidityUsd: r.liq ?? null, volume24hUsd: r.vol ?? null, symbol: r.sym ?? null });
  const used = new Set<number>();
  for (const p of pays) {
    if (!p || p.type !== "settlement" || !p.confirmed || !p.payer || !p.at) continue;
    const route = String(p.route ?? "").replace(/^(GET|POST)\s+/, "");
    if (!RUG_ROUTES.has(route)) continue;
    const token = String(p.query ?? "").trim();
    if (!token || token.length > 64 || !/^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(token)) continue;
    const at = Date.parse(p.at);
    if (!Number.isFinite(at)) continue;
    const payer = normWallet(String(p.payer));
    const tx = p.transaction ? String(p.transaction) : null;
    // Match the wallet-history row written by the same settlement (same payer + token, within 3 minutes).
    let best = -1, bestD = 180_000;
    for (let i = 0; i < out.length; i++) {
      if (used.has(i)) continue;
      const o = out[i]!;
      if (o.payer !== payer || o.token.toLowerCase() !== token.toLowerCase()) continue;
      if (tx && o.tx && o.tx !== tx) continue;
      const d = Math.abs(o.at - at);
      if (d <= bestD) { best = i; bestD = d; }
    }
    if (best >= 0) { used.add(best); const o = out[best]!; o.route ??= route; o.tx ??= tx; continue; }
    if (tx && out.some((o) => o.tx === tx && o.token.toLowerCase() === token.toLowerCase())) continue;
    out.push({ payer, chain: token.startsWith("0x") ? null : "solana", token, route, score: null, tx, timestamp: new Date(at).toISOString(), at, priceUsd: null, marketCapUsd: null, liquidityUsd: null, volume24hUsd: null, symbol: null });
  }
  return out.sort((a, b) => a.at - b.at);
}

export function pageChecks(all: OwnerCheck[], sinceRaw: unknown, limitRaw: unknown) {
  const since = typeof sinceRaw === "string" && sinceRaw ? Date.parse(sinceRaw) : NaN;
  let limit = Math.floor(Number(limitRaw));
  if (!Number.isFinite(limit) || limit < 1) limit = 500;
  limit = Math.min(limit, 2000);
  const f = Number.isFinite(since) ? all.filter((c) => c.at > since) : all;
  const checks = f.slice(0, limit).map(({ at: _at, ...c }) => c);
  return { count: checks.length, total: f.length, more: f.length > checks.length, checks };
}

export function ownerChecksHandler(paymentsLog: string, whRows: () => Promise<WRow[]>) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex");
    if (!ownerKeyMatches(headerKey(req))) { res.status(401).json({ error: "unauthorized" }); return; }
    try {
      const wh = await whRows();
      let pays: Pay[] = [];
      try { pays = fs.readFileSync(paymentsLog, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as Pay; } catch { return {}; } }); } catch {}
      res.json(pageChecks(mergeChecks(wh, pays), req.query.since, req.query.limit));
    } catch {
      res.status(503).json({ error: "unavailable" });
    }
  };
}
export const loadWhRows = async (): Promise<WRow[]> => (await loadDoc<{ rows?: WRow[] }>(WH_DOC, {})).rows ?? [];
