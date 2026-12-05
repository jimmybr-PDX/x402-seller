/**
 * Free full report for agents on the paid RugRadar tools (/rug-check, /token-safety, /honeypot-check and the MCP
 * rug_check / honeypot_check): 1 per agent per day (agent = client IP), up to RUGRADAR_AGENT_FREE_DAILY_CAP a day
 * across all agents (default 50). Day = midnight America/Los_Angeles, same as the web free check, but separate
 * counters and a separate cap (the web check's 500 cap is untouched). In memory only: resets on deploy.
 *
 * Memory: the per-IP map holds only IPs that claimed a free report today, so it never exceeds the cap (hard limit
 * 5,000 entries even if the env cap is raised); it is cleared when the Pacific day changes. Counters keep 7 days.
 *
 * Danger hint for unpaid 402s: read from the share-card cache only (cachedShare, filled by checks that already
 * ran). It never starts a check and spends no data credits. It shows a vague range, never the exact count or
 * which warnings, and never any private signal.
 */
import { ptDay } from "./rugradar-counts.js";
import { classify } from "./traffic.js";
import { cachedShare } from "./rugradar-share.js";

const MAX_IPS = 5_000;
const DAYS_KEPT = 7;
export const EVM_CHAINS = ["base", "bnb", "ethereum", "arbitrum"] as const;

export const agentFreeCap = (): number => {
  const raw = process.env.RUGRADAR_AGENT_FREE_DAILY_CAP;
  if (raw == null || raw.trim() === "") return 50;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 50;
};

type Counters = { given: number; refunded: number; deniedUsed: number; deniedCap: number; skippedNonClient: number; hintsShown: number; hintsNone: number };
const blank = (): Counters => ({ given: 0, refunded: 0, deniedUsed: 0, deniedCap: 0, skippedNonClient: 0, hintsShown: 0, hintsNone: 0 });
let day = "";
let claims = new Map<string, number>();
let inUse = 0; // free reports counted against today's cap (claims minus refunds)
const days: Record<string, Counters> = {};
const bootTotal = blank();
const roll = (now: number) => {
  const d = ptDay(new Date(now));
  if (d !== day) {
    day = d; claims = new Map(); inUse = 0;
    days[d] ??= blank();
    for (const k of Object.keys(days).sort().slice(0, -DAYS_KEPT)) delete days[k];
  }
  return d;
};
const bump = (k: keyof Counters, now: number) => { roll(now); days[day]![k]++; bootTotal[k]++; };

/** Same address the web free check uses (req.ip behind Render's proxy); IPv4-mapped IPv6 becomes IPv4, other IPv6 is grouped by /64 so rotating the low bits does not give extra free reports. */
export function agentKey(ip: string | undefined | null): string | null {
  let s = String(ip ?? "").trim().toLowerCase();
  if (!s || s === "unknown") return null;
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s); if (m) return m[1]!;
  if (s.includes(":")) { const g = s.split(":"); if (g.length >= 4) s = g.slice(0, 4).join(":") + "::/64"; }
  return s.slice(0, 64);
}

export const isSelfFetch = (ua: string) => /rugradar-mcp-self/i.test(ua);
/** Only real callers get a free report: not crawlers, pingers, directory probes, bots with no/bot UA, HEAD/OPTIONS, or our own MCP self-fetch. */
export function agentEligible(method: string, ua: string, wasHead = false): boolean {
  if (wasHead || (method !== "GET" && method !== "POST")) return false;
  if (isSelfFetch(ua)) return false;
  return classify(method, ua).klass === "client";
}
export function noteSkipped(now = Date.now()) { bump("skippedNonClient", now); }

export type Claim = { ok: true; day: string; key: string } | { ok: false; reason: "used" | "cap" | "off" };
export function claimAgentFree(ip: string | undefined | null, now = Date.now()): Claim {
  const key = agentKey(ip); const d = roll(now);
  if (!key) return { ok: false, reason: "off" };
  const cap = agentFreeCap();
  if (cap <= 0) return { ok: false, reason: "off" };
  if ((claims.get(key) ?? 0) >= 1) { bump("deniedUsed", now); return { ok: false, reason: "used" }; }
  if (inUse >= cap || claims.size >= MAX_IPS) { bump("deniedCap", now); return { ok: false, reason: "cap" }; }
  claims.set(key, 1); inUse++; bump("given", now);
  return { ok: true, day: d, key };
}
/** A failed free check gives the agent its free report back and frees the cap slot. */
export function refundAgentFree(c: Claim, now = Date.now()) {
  if (!c.ok) return;
  if (roll(now) !== c.day) return; // the day already rolled over: counters were reset
  if (claims.delete(c.key)) { inUse = Math.max(0, inUse - 1); bump("refunded", now); }
}
export const agentFreeLeftToday = (now = Date.now()) => { roll(now); return Math.max(0, agentFreeCap() - inUse); };
export function __resetAgentFree() { day = ""; claims = new Map(); inUse = 0; for (const k of Object.keys(days)) delete days[k]; Object.assign(bootTotal, blank()); }

export function agentFreeTerms(price: string): string {
  const p = price.startsWith("$") ? price : `$${price}`;
  return `1 free full report per agent per day (up to ${agentFreeCap()} free a day across all agents), then ${p} per check.`;
}
/** What the 402 says about the free report for this caller. */
export function agentFreeStatus(state: "available" | "used" | "cap" | "off" | "none"): string {
  if (state === "used") return "Free report used for today. It resets at midnight Pacific.";
  if (state === "cap") return "Today's free reports are used up. They reset at midnight Pacific.";
  if (state === "available") return "Your free report for today is available: call with a valid token and no payment to get it.";
  return "";
}

/** Vague danger range from the cache only (never runs a check, never spends credits). null when nothing is cached. */
export function dangerHint(token: string, chain?: string): string | null {
  const t = String(token ?? "").trim(); if (!t) return null;
  const c = String(chain ?? "").trim().toLowerCase();
  const chains = c ? [c] : t.startsWith("0x") ? [...EVM_CHAINS] : ["solana"];
  for (const ch of chains) {
    const v = cachedShare(ch, t)?.v ?? (t.startsWith("0x") ? cachedShare(ch, t.toLowerCase())?.v : undefined);
    if (!v) continue;
    const n = (v.warnings?.length ?? 0) + Math.max(0, Number(v.more) || 0);
    if (n >= 3) return "RugRadar found 3 or more danger signs on this token in its last check.";
    if (n >= 1) return "RugRadar found 1-2 danger signs on this token in its last check.";
    return "RugRadar found no major danger signs on this token in its last check.";
  }
  return null;
}
export function noteHint(shown: boolean, now = Date.now()) { bump(shown ? "hintsShown" : "hintsNone", now); }

export function agentFreeStats(now = Date.now()) {
  const d = roll(now);
  return {
    today: { day: d, ...days[d], freeLeft: agentFreeLeftToday(now), cap: agentFreeCap() },
    sinceBoot: { ...bootTotal },
    recentDays: { ...days },
    note: "Free full reports given to agents on the paid RugRadar tools. given = claims; net free reports = given - refunded (failed checks are refunded). Compare with rugradar.*.rugradarPaidReports. In memory: resets on deploy. Days are Pacific time.",
  };
}
