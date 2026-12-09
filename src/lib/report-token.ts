/** /report token-address routing: a paid /report whose query is a token address runs the RugRadar danger check instead of the research brief. */
const EVM = /\b0x[0-9a-fA-F]{40}\b/g;
const SOL = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;

/** The token address in a /report query, or null. A bare address always counts; inside a sentence only one unambiguous address (Solana ones need a digit and an upper-case letter so long plain words never match). */
export function tokenAddressInQuery(q: string): string | null {
  const s = q.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return s;
  const hits = new Set<string>([...(s.match(EVM) ?? []), ...(s.match(SOL) ?? []).filter((m) => /\d/.test(m) && /[A-Z]/.test(m))]);
  return hits.size === 1 ? [...hits][0]! : null;
}

export type TokenReportDeps = {
  resolveChain: (token: string, chain: string) => Promise<string>;
  check: (token: string, chain: string) => Promise<any>;
  decorate: (raw: any) => Record<string, unknown>;
  classify: (err: unknown) => "input" | "busy" | "other";
};
export type TokenReportResult = { status: number; body: unknown; retryAfter?: boolean; ok?: any; chain?: string };

/** Runs the RugRadar check for /report. Any failure is a 4xx/5xx (so the payment is cancelled, buyer not charged); success is 200. */
export async function runTokenReport(token: string, chainRaw: string, d: TokenReportDeps): Promise<TokenReportResult> {
  try {
    const chain = await d.resolveChain(token, chainRaw);
    const raw = await d.check(token, chain);
    if (!raw || raw.error) return { status: 422, body: { ...(raw ?? { error: "no_data" }), message: `${raw?.message ?? raw?.error ?? "No data for this token"}. You were not charged.` } };
    return { status: 200, ok: raw, chain, body: { ...raw, ...d.decorate(raw), routedFrom: "/report", note: "A token address sent to /report runs the RugRadar danger check (same as /rug-check). Danger warnings only, never a buy signal." } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const k = d.classify(err);
    if (k === "input") return { status: 400, body: { error: "bad_input", message: `${msg}. You were not charged.` } };
    if (k === "busy") return { status: 503, retryAfter: true, body: { error: "busy", message: `${msg}. You weren't charged.` } };
    return { status: 503, body: { error: "rpc_unavailable", message: "Public Solana RPC / token data APIs did not answer; retry shortly. You were not charged." } };
  }
}
