/**
 * Dec 11: Render bandwidth guard for repeat unpaid probes.
 *
 * Almost all outbound bytes are unpaid 402 challenges (PAYMENT-REQUIRED header 6-12 KB: Bazaar schema + output
 * example) sent over and over to the same directory/monitor bots. First looks stay byte-for-byte unchanged (so
 * Bazaar/x402scan/CDP indexing and a buyer's first call see the full challenge). Per window (default 1 h):
 *   - the same IP+UA hitting the same paid route more than FULL_PER_ROUTE times gets a slim challenge
 *     (still a complete, payable x402 v2 challenge: x402Version, resource url/description/mimeType, accepts);
 *   - the same IP+UA past MAX_PER_CLIENT unpaid challenges gets a tiny 429 with Retry-After.
 * Never touches requests that carry a payment header or a credit key, never counts non-paid paths, and the
 * Coinbase/CDP Bazaar crawler is always exempt. Counters are in-memory only (reset on restart), capped in size.
 */
import type { NextFunction, Request, Response } from "express";

export type ProbeLimitOpts = {
  isPaidPath: (path: string) => boolean;
  fullPerRoute?: number;
  maxPerClient?: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
  exempt?: (req: Request) => boolean;
};

type Slot = { start: number; n: number };

/**
 * Real caller IP. Behind Render + Cloudflare, req.ip (trust proxy 1) is a Cloudflare edge address that changes from
 * request to request, so the same bot would never match itself. Prefer the edge-supplied client headers, then the
 * left-most X-Forwarded-For entry. A spoofed header can only help a caller dodge slimming, never hurt a payer.
 */
export function clientIp(req: Request): string {
  const h = (n: string) => String(req.header(n) ?? "").trim();
  const one = h("cf-connecting-ip") || h("true-client-ip") || h("x-forwarded-for").split(",")[0]!.trim();
  return (one || req.ip || "").slice(0, 64);
}

export function slimChallenge(headerValue: string): string | null {
  try {
    const d = JSON.parse(Buffer.from(headerValue, "base64").toString("utf8"));
    if (!d || typeof d !== "object" || !Array.isArray(d.accepts)) return null;
    const r = d.resource && typeof d.resource === "object" ? d.resource : {};
    const out = {
      x402Version: d.x402Version,
      ...(d.error ? { error: d.error } : {}),
      resource: {
        url: r.url,
        ...(typeof r.description === "string" ? { description: r.description.length > 120 ? r.description.slice(0, 117) + "..." : r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      },
      accepts: d.accepts,
    };
    return Buffer.from(JSON.stringify(out)).toString("base64");
  } catch {
    return null;
  }
}

export function slimBody(body: unknown, openapi: string): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const b = body as Record<string, any>;
  if (b.error !== "payment_required") return body;
  return {
    x402Version: b.x402Version,
    accepts: b.accepts,
    error: b.error,
    tool: b.tool,
    priceUsd: b.priceUsd,
    charged: b.charged,
    howToPay: "x402 v2: sign one accepts entry and retry with the PAYMENT-SIGNATURE header.",
    more: { openapi },
  };
}

export function probeLimiter(opts: ProbeLimitOpts & { openapi: string }) {
  const fullPerRoute = opts.fullPerRoute ?? 2;
  const maxPerClient = opts.maxPerClient ?? 60;
  const windowMs = opts.windowMs ?? 3_600_000;
  const maxKeys = opts.maxKeys ?? 20_000;
  const now = opts.now ?? Date.now;
  const perRoute = new Map<string, Slot>();
  const perClient = new Map<string, Slot>();
  const stats = { slim: 0, limited: 0 };

  const read = (m: Map<string, Slot>, k: string): Slot | undefined => {
    const s = m.get(k);
    if (!s) return undefined;
    if (now() - s.start >= windowMs) { m.delete(k); return undefined; }
    return s;
  };
  const bump = (m: Map<string, Slot>, k: string) => {
    const s = read(m, k);
    if (s) { s.n++; return; }
    if (m.size >= maxKeys) {
      const t = now();
      for (const [kk, v] of m) if (t - v.start >= windowMs) m.delete(kk);
      if (m.size >= maxKeys) m.delete(m.keys().next().value as string);
    }
    m.set(k, { start: now(), n: 1 });
  };

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const unpaid = !req.header("payment-signature") && !req.header("x-payment") && !req.header("x-rugradar-key");
    if (!unpaid || !opts.isPaidPath(req.path) || opts.exempt?.(req)) return next();
    const ua = String(req.header("user-agent") ?? "").slice(0, 120);
    const ck = clientIp(req) + "|" + ua;
    const rk = ck + "|" + req.path;
    const cs = read(perClient, ck);
    if (cs && cs.n >= maxPerClient) {
      stats.limited++;
      const retry = Math.max(1, Math.ceil((cs.start + windowMs - now()) / 1000));
      res.status(429).set("Retry-After", String(retry)).set("Cache-Control", "no-store").type("application/json").send('{"error":"rate_limited","detail":"too many unpaid x402 probes; retry later or pay a call","openapi":"' + opts.openapi + '"}');
      return;
    }
    const rs = read(perRoute, rk);
    const slim = !!rs && rs.n >= fullPerRoute;
    let counted = false;
    const origSet = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: any) => {
      if (typeof name === "string" && name.toLowerCase() === "payment-required" && typeof value === "string") {
        if (!counted) { counted = true; bump(perRoute, rk); bump(perClient, ck); }
        if (slim) {
          const s = slimChallenge(value);
          if (s) { res.locals.slimChallenge = true; stats.slim++; value = s; }
        }
      }
      return origSet(name, value);
    }) as typeof res.setHeader;
    if (slim) {
      const origJson = res.json.bind(res);
      res.json = ((body: unknown) => origJson(res.statusCode === 402 && res.locals.slimChallenge ? slimBody(body, opts.openapi) : body)) as typeof res.json;
    }
    next();
  };
  return { middleware, stats, _maps: { perRoute, perClient } };
}

