/**
 * Dec 7, 2026: mirror the x402 v2 challenge (x402Version + accepts) into the JSON body of unpaid 402 replies.
 * The PAYMENT-REQUIRED header stays the canonical challenge and is not changed. Older x402 clients and some
 * wrappers only read the body; without accepts there they give up instead of paying.
 * Only bodies with error "payment_required" are touched (settlement failures and other replies are left alone).
 */
import type { NextFunction, Request, Response } from "express";

export function challengeFromHeader(v: unknown): { x402Version: unknown; accepts: unknown[] } | null {
  if (typeof v !== "string" || !v) return null;
  try {
    const d = JSON.parse(Buffer.from(v, "base64").toString("utf8"));
    if (!d || typeof d !== "object" || !Array.isArray(d.accepts)) return null;
    return { x402Version: d.x402Version, accepts: d.accepts };
  } catch {
    return null;
  }
}

export function withChallenge(body: unknown, header: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const b = body as Record<string, unknown>;
  if (b.error !== "payment_required" || b.accepts !== undefined) return body;
  const c = challengeFromHeader(header);
  if (!c) return body;
  return { x402Version: c.x402Version, accepts: c.accepts, ...b };
}

export function challengeBodyMiddleware(_req: Request, res: Response, next: NextFunction): void {
  const orig = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode === 402) {
      try {
        body = withChallenge(body, res.getHeader("payment-required"));
      } catch {
        /* never break the 402 */
      }
    }
    return orig(body as any);
  }) as typeof res.json;
  next();
}
