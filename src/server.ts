import { RUG_EDGE_SHORT } from "./lib/rug-extra.js";
/**
 * x402 research tools for AI agents — x402 resource server (CDP + PayAI facilitators) + Express.
 * Pattern: https://docs.cdp.coinbase.com/x402/quickstart-for-sellers
 *
 * Paid (USDC on Base, Polygon, Arbitrum, Solana via the CDP facilitator; Avalanche, Sei via PayAI):
 *   GET /report?q=   cited research brief (Wikipedia first, plus Stack Overflow, GitHub, Crossref, DuckDuckGo, official docs, HN-linked articles, and top web pages for practical questions Wikipedia doesn't cover; relevance-filtered)
 *   GET /read?url=   any public web page -> clean LLM-ready markdown + title, headings, links
 *   GET /check?url=  x402 endpoint readiness + Bazaar ranking check (one unpaid probe)
 *   GET /news?q=     recent news headlines (GDELT, Hacker News, major publisher RSS feeds)
 *   GET /price?token= onchain token USD price + 24h change (Uniswap v3 on EVM; Orca/Raydium/PumpSwap on Solana)
 *   GET /solana-price?token=  Solana token price by symbol or mint (Orca, Raydium CLMM, PumpSwap, launchpad curve)
 *   GET /balance?address=     wallet balances + USD (EVM chains or Solana; ENS supported)
 *   GET /tx?hash=             transaction status + decoded token transfers (EVM chains or Solana)
 *   GET|POST /search?q=&n=    web search: top results + cleaned page text (Serper if SERPER_API_KEY, then Brave, DuckDuckGo, Bing, Wikipedia)
 *   GET /gas                  live gas / priority fees + USD cost per tx type (EVM chains + Solana)
 *   GET /token?token=         ERC-20 / SPL metadata: name, symbol, decimals, supply, chain (public RPC)
 *
 * Buyers are only charged on HTTP 2xx: @x402/express skips settlement when the handler
 * answers >= 400, so bad input, no sources, or an unreachable target cost nothing.
 *
 * Settlements are logged only after the facilitator confirms (PAYMENT-RESPONSE header),
 * with the real tx hash and payer. No invented hashes.
 */

import { startLagWatch, track } from "./lib/lag.js";
import { leadWithDangerPaths } from "./lib/discovery-order.js";
import { DISPLAY_TITLE, SERVICE_NAME, FAVICON_SVG } from "./lib/display-title.js";
import { AGENTCHARTS_PROOF_BODY } from "./lib/agentcharts-proof.js";
import { startPaper } from "./lib/paper/engine.js";
import { background as jupBackground, jupGateStat } from "./lib/jup-gate.js";
import { jupStat } from "./lib/rug.js";
import { swapConfig } from "./lib/swap.js";
import { registerPaper } from "./lib/paper/page.js";
import { createCdpFacilitatorClient, getCdpDefaultSchemes, getCdpExtensionRegistrations } from "@coinbase/cdp-sdk/x402";
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer } from "@x402/core/server";
import { paymentMiddlewareFromHTTPServer } from "@x402/express";
import { challengeBodyMiddleware } from "./lib/challenge-body.js";
import { probeLimiter } from "./lib/probe-limit.js";
import { declareDiscoveryExtension, bazaarResourceServerExtension, validateBazaarRouteExtensions } from "@x402/extensions/bazaar";
import { BUILDER_CODE, declareBuilderCodeExtension } from "@x402/extensions/builder-code";
import express, { type Request, type Response, type NextFunction } from "express";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { InputError, PUBLIC_URL } from "./lib/net.js";
import { researchBrief } from "./lib/research.js";
import { readPage } from "./lib/read.js";
import { checkX402Endpoint } from "./lib/check.js";
import { webSearch } from "./lib/search.js";
import { newsSearch, newsStatus, warmNews } from "./lib/news.js";
import { PRICE_CHAINS, PRICE_SYMBOLS, PriceInputError, tokenPrice } from "./lib/price.js";
import { TokenInputError, tokenInfo } from "./lib/token.js";
import { SOLANA_PRICE_SYMBOLS, SolanaInputError, solanaTokenPrice, rpc as solRpc } from "./lib/solana.js";
import { WalletInputError, walletBalances } from "./lib/wallet.js";
import { TxInputError, txLookup } from "./lib/tx.js";
import { GasInputError, gasNow } from "./lib/gas.js";
import { paidRugCheck } from "./lib/rug-paid.js";
import { tokenAddressInQuery, runTokenReport } from "./lib/report-token.js";
import { parseBatchInput, batchCount, batchPrice, validateItems, runBatch, batchBody, runBatchWithCredits, mcpRugBatch, BATCH_MAX } from "./lib/rug-batch.js";
import { rugCheck, RugBusyError, flaggedWallets } from "./lib/rug.js";
import { registerRugradarWeb, primeFromLimited, limitedReport, freeFacts, warnDetails, resolveRugChain } from "./lib/rugradar-web.js";
import { createRecent } from "./lib/rugradar-recent.js";
import { createWalletHistory, baselineOf } from "./lib/wallet-history.js";
import { OWNER_CHECKS_PATH, ownerChecksHandler } from "./lib/owner-checks.js";
import { createWatcher, WATCH_PLANS, planOf, type Watch } from "./lib/watch.js";
import { registerWatchRoutes, watchKeyMiddleware, watchPaidHandler, createWithCredits, watchConfig, listWatchesForKey, cancelWatchForKey, type WatchRouteDeps } from "./lib/watch-routes.js";
import { initCredits, issueKey, issueKeyOnce, isRedeemed, revokeKey, spend, refund, balance as creditBalance, creditsStatus, canSell , spendN, refundN, spendFrac, refundFrac, loadDoc, saveDoc, saveDocs, listDocs, syncStore, loadRaw, saveStoreFiles } from "./lib/credits.js";
import { registerWalletPay, orderSecret, solUsdPublic, type PayDeps } from "./lib/solpay.js";
import { startSales, salesStats } from "./lib/sales.js";
import { countRugradar, rugradarStats, attachCounts } from "./lib/rugradar-counts.js";
import { isOwnerKey } from "./lib/credits.js";
import { priceCredits, priceKeyMiddleware, type PriceKeyDeps } from "./lib/price-credits.js";
import { agentFreeStats, agentFreeCap } from "./lib/agent-free.js";
import { agentFreeMiddleware } from "./lib/agent-free-http.js";
import { classify, recordRejection, recordRequest, recordPaidPayer, startTraffic, trafficStats, attachDurable, type Outcome } from "./lib/traffic.js";
import { statsHtml } from "./lib/stats-page.js";
import { mountTvWebhook, attachTvAlerts, holdTvAlerts } from "./lib/tv-webhook.js";
import { answerHtml, deleteAnswer, getAnswer, newAnswerId, pinAnswer, saveAnswer } from "./lib/answers.js";
import { POINTER_PATHS, SEE_ALSO_PATHS, pointerPaywallHtml, queryFromUnpaidContext, seeAlsoLine, tokenFromQuery, withSeeAlso } from "./lib/rugradar-pointer.js";
import { gzipMiddleware } from "./lib/gzip.js";
import { robotsTxt } from "./lib/robots.js";
import { paymentsSnapshot } from "./lib/payments-snapshot.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PAYMENTS_LOG = path.join(ROOT, "payments.jsonl");

type EnvMode = "development" | "production";

const PORT = Number(process.env.PORT ?? 8402);
const X402_ENV = (process.env.X402_ENV ?? "development") as EnvMode;
// Daily cap on *earned* USD (a runaway guard). Counted from confirmed settlements only.
const DAILY_SPEND_CAP_USD = Number(process.env.DAILY_SPEND_CAP_USD ?? 50);

const REPORT_PRICE = process.env.REPORT_PRICE ?? "$0.01";
const READ_PRICE = process.env.READ_PRICE ?? "$0.004";
const CHECK_PRICE = process.env.CHECK_PRICE ?? "$0.005";
const NEWS_PRICE = process.env.NEWS_PRICE ?? "$0.004";
const TOKEN_PRICE = process.env.TOKEN_PRICE ?? "$0.005";
const SOL_PRICE = process.env.SOL_PRICE ?? "$0.002";
const BALANCE_PRICE = process.env.BALANCE_PRICE ?? "$0.003";
const TX_PRICE = process.env.TX_PRICE ?? "$0.003";
const GAS_PRICE = process.env.GAS_PRICE ?? "$0.001";
const TOKEN_META_PRICE = process.env.TOKEN_META_PRICE ?? "$0.001";
const SEARCH_PRICE = process.env.SEARCH_PRICE ?? "$0.01";
const RUG_PRICE = process.env.RUG_PRICE ?? "$0.01";
// Prepaid credits for /price: 1 credit = RUG_PRICE, so /price = TOKEN_PRICE / RUG_PRICE credits (0.5 by default).
const PRICE_CREDITS = priceCredits(TOKEN_PRICE, RUG_PRICE);
const priceKeyDeps: PriceKeyDeps = { cost: PRICE_CREDITS, spend: spendFrac, refund: refundFrac, run: (t, c) => tokenPrice(t, c), isBadInput: (e) => e instanceof PriceInputError || e instanceof SolanaInputError };
// Measured end-to-end gap between a paid x402 RugRadar call and a credit-key call (seconds); null until measured.
const CREDIT_GAP_S: number | null = 1.7; // measured 2026-10-13 (scripts/rugradar-speedtest.mjs, 6 cache-free pairs, 3 tokens x 2 rounds): credit key avg 2.28 s vs paid x402 avg 4.03 s (1.77x; credits faster in 5 of 6)
const CREDIT_SPEED = { creditS: 2.3, paidS: 4.0, x: 1.8 };
const creditTip = () => (CREDIT_GAP_S ? `Tip: buy RugRadar credits (${PUBLIC_URL}/credits/buy?credits=N, ${RUG_PRICE} each) to skip the ~${CREDIT_GAP_S}s payment wait.` : `Tip: buy RugRadar credits (${PUBLIC_URL}/credits/buy?credits=N, ${RUG_PRICE} each) and send X-RugRadar-Key to skip payment on each check.`);
const RUG_PATHS = new Set(["/rug-check", "/token-safety", "/honeypot-check"]);
const AGENT_FREE_TEXT = `1 free full report per agent per day (up to ${agentFreeCap()} free a day across all agents), then ${RUG_PRICE} per check. Agents are told when their free report is used or the daily free reports run out.`;
// PNG: the Bazaar re-hosts PNG/JPEG icons; our SVG icon never showed up in listings
const ICON_URL = `${PUBLIC_URL}/icon.png`;
const RUG_ICON_URL = `${PUBLIC_URL}/rugradar/rug-radar-512.png`;

// Accepted networks. Base stays first: most x402 clients pick the first matching accepts entry.
// "cdp" networks settle via the Coinbase CDP facilitator (and feed the CDP Bazaar);
// "payai" networks settle via the free PayAI facilitator (no API key; free tier per receiving wallet).
// The same EVM payTo works on every EVM chain; Solana uses its own address (X402_SOLANA_PAY_TO).
// CDP has no Polygon/Arbitrum testnet, so development is Base Sepolia (+ Solana Devnet).
// Override with X402_NETWORKS=eip155:8453,eip155:137 (comma-separated CAIP-2 ids).
type Facilitator = "cdp" | "payai";
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const NETWORK_INFO: Record<string, { name: string; usdc: string; facilitator: Facilitator; family: "evm" | "svm" }> = {
  "eip155:8453": { name: "Base", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", facilitator: "cdp", family: "evm" },
  "eip155:137": { name: "Polygon", usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", facilitator: "cdp", family: "evm" },
  "eip155:42161": { name: "Arbitrum", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", facilitator: "cdp", family: "evm" },
  [SOLANA_MAINNET]: { name: "Solana", usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", facilitator: "cdp", family: "svm" },
  "eip155:43114": { name: "Avalanche", usdc: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", facilitator: "payai", family: "evm" },
  "eip155:1329": { name: "Sei", usdc: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", facilitator: "payai", family: "evm" },
  "eip155:84532": { name: "Base Sepolia", usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", facilitator: "cdp", family: "evm" },
  [SOLANA_DEVNET]: { name: "Solana Devnet", usdc: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", facilitator: "cdp", family: "svm" },
};
// Public receiving addresses (not secrets). Env overrides win.
const PAY_TO_EVM = process.env.X402_PAY_TO?.trim() || "0x079471E6F43b6feeF80895E19cBFcBB496904852";
const PAY_TO_SVM = process.env.X402_SOLANA_PAY_TO?.trim() || "787RZwDGpjmRsG5wgnyBeWQHBuARax8Qo6P7dmDuqKeW";
// RugRadar (/rug-check) only: dedicated Solana payout wallet (EVM payTo unchanged)
const RUG_PAY_TO_EVM = process.env.RUG_EVM_PAY_TO?.trim() || "0xa4096858C850Fe94C96e6A5c5B548b98f185Aa68";
const RUG_PAY_TO_SVM = process.env.RUG_SOLANA_PAY_TO?.trim() || "3a9DUWEA34ejDaMbWo96gFfuqN2TvojJewUBCA14Dg75";
const PAYAI_FACILITATOR_URL = process.env.PAYAI_FACILITATOR_URL?.trim() || "https://facilitator.payai.network";
// Base Builder Code (ERC-8021 attribution). Declared via the x402 "builder-code" extension; the CDP facilitator
// appends it to EVM settlement calldata (docs.x402.org/extensions/builder-code, docs.cdp.coinbase.com/x402/seller/facilitator).
// BUILDER_CODE env overrides the default; set it to "off" (or empty) to disable. An invalid code is ignored with a warning
// so a bad env value can never block payments.
const BUILDER_CODE_RAW = (process.env.BUILDER_CODE ?? "bc_rdtmtdd1").trim();
let BUILDER_CODE_EXT: ReturnType<typeof declareBuilderCodeExtension> | null = null;
if (BUILDER_CODE_RAW && BUILDER_CODE_RAW.toLowerCase() !== "off") {
  try {
    BUILDER_CODE_EXT = declareBuilderCodeExtension(BUILDER_CODE_RAW);
  } catch (e) {
    console.warn(`BUILDER_CODE ignored: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const DEFAULT_NETWORKS =
  X402_ENV === "production"
    ? ["eip155:8453", "eip155:137", "eip155:42161", SOLANA_MAINNET, "eip155:43114", "eip155:1329"] // Solana payTo has an initialized USDC ATA
    : ["eip155:84532", SOLANA_DEVNET];
const NETWORKS: string[] = (process.env.X402_NETWORKS?.split(",").map((n) => n.trim()).filter(Boolean) ?? DEFAULT_NETWORKS).filter((n) => {
  const info = NETWORK_INFO[n];
  if (!info) console.warn(`ignoring unsupported network ${n}`);
  else if (info.family === "svm" && !PAY_TO_SVM) console.warn(`ignoring ${n}: no X402_SOLANA_PAY_TO`);
  else return true;
  return false;
});
if (!NETWORKS.length) throw new Error("No supported networks configured (X402_NETWORKS)");
const payToFor = (network: string) => (NETWORK_INFO[network]!.family === "svm" ? PAY_TO_SVM : PAY_TO_EVM);
const NETWORK_NAMES = NETWORKS.map((n) => NETWORK_INFO[n]!.name);
const NETWORK_LABEL = NETWORK_NAMES.length > 1 ? `${NETWORK_NAMES.slice(0, -1).join(", ")} or ${NETWORK_NAMES.at(-1)}` : NETWORK_NAMES[0]!;
const ON_NETWORKS = `USDC on ${NETWORK_LABEL}`;
const ON_NETWORKS_SHORT = `USDC (${NETWORK_NAMES.join("/")})`;
/** Short price + no-charge note for Bazaar descriptions (keeps the text about the task, not boilerplate). */
/** CDP's facilitator rejects any payment whose resource.description is over 500 chars (generic "paymentPayload is invalid"), so cap with margin. */
export const DESC_MAX = 480;
export function capDescription(route: string, d?: string) {
  if (!d || d.length <= DESC_MAX) return d;
  console.warn(`[x402] description for ${route} is ${d.length} chars; trimmed to ${DESC_MAX} so payments still verify`);
  const cut = d.slice(0, DESC_MAX - 1); return cut.slice(0, Math.max(cut.lastIndexOf(" "), DESC_MAX - 40)) + "…";
}
const perCall = (p: string) => `${usd(p)} USDC/call; failed calls are free.`;

const PAID = {
  "/report": REPORT_PRICE,
  "/read": READ_PRICE,
  "/check": CHECK_PRICE,
  "/news": NEWS_PRICE,
  "/price": TOKEN_PRICE,
  "/solana-price": SOL_PRICE,
  "/balance": BALANCE_PRICE,
  "/tx": TX_PRICE,
  "/gas": GAS_PRICE,
  "/token": TOKEN_META_PRICE,
  "/search": SEARCH_PRICE,
  "/rug-check": RUG_PRICE,
  "/token-safety": RUG_PRICE,
  "/honeypot-check": RUG_PRICE,
  "/rug-check/batch": RUG_PRICE, // per token; actual price = RUG_PRICE x unique tokens (see priceFor), max BATCH_MAX tokens
  "/credits/buy": RUG_PRICE,
  "/watch": "$0.05", // 24h; 48h = $0.10 (see priceFor)
} as const;
/** Paid paths that also accept POST (JSON body). */
const POST_OK = new Set<string>(["/search", "/rug-check/batch"]);
type PaidPath = keyof typeof PAID;
/** Actual price of this request (for the daily spend cap and settlement log): /watch by plan, /credits/buy by count. */
function priceFor(p: PaidPath, req: Request): string {
  if (p === "/watch") return `$${WATCH_PLANS[planOf(req.query.hours ?? "24") ?? "24"].priceUsd}`;
  if (p === "/rug-check/batch") return batchPrice(batchCount(req.body, req.query as Record<string, unknown>), RUG_PRICE);
  if (p === "/credits/buy") { const n = Math.floor(Number(req.query.credits ?? 1)); return `$${((Number.isFinite(n) && n >= 1 && n <= 1000 ? n : 1) * parsePriceUsd(RUG_PRICE)).toFixed(2)}`; }
  return PAID[p];
}

const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_THRESHOLD = 3;
const settleFailures: number[] = [];
const startedAt = new Date().toISOString();
const counters = { paid200: 0, settleFailed: 0, paymentInvalid: 0, unpaid402: 0, uncharged4xx5xx: 0 };

function appendPaymentLog(entry: Record<string, unknown>): void {
  const line = JSON.stringify({ ...entry, at: new Date().toISOString() }) + "\n";
  try {
    fs.appendFileSync(PAYMENTS_LOG, line, "utf8");
  } catch {
    /* read-only FS: ignore */
  }
}

function parsePriceUsd(price: string): number {
  const n = Number(String(price).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function sumSettledTodayUsd(): number {
  if (!fs.existsSync(PAYMENTS_LOG)) return 0;
  const day = new Date().toISOString().slice(0, 10);
  let sum = 0;
  for (const line of fs.readFileSync(PAYMENTS_LOG, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as { type?: string; priceUsd?: number; at?: string; confirmed?: boolean };
      if (row.type === "settlement" && row.confirmed && row.at?.startsWith(day) && typeof row.priceUsd === "number") sum += row.priceUsd;
    } catch {
      /* ignore */
    }
  }
  return Math.round(sum * 1e6) / 1e6;
}

function circuitOpen(): boolean {
  const cutoff = Date.now() - FAIL_WINDOW_MS;
  while (settleFailures.length && settleFailures[0]! < cutoff) settleFailures.shift();
  return settleFailures.length >= FAIL_THRESHOLD;
}

// Our own test wallet(s): their payments are tagged "self" in /stats, not counted as buyers.
const SELF_PAYERS = new Set(
  (process.env.SELF_PAYERS ?? "0x4862dac2c03fAA8B36A23D176932945193B04940").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean),
);
function paymentPayer(req: Request, res: Response): string | null {
  const settled = decodeB64Json(res.getHeader("payment-response"))?.payer;
  const sig = decodeB64Json(req.header("payment-signature") ?? req.header("x-payment"));
  const from = settled ?? sig?.payload?.authorization?.from ?? sig?.payload?.permit2Authorization?.from;
  return typeof from === "string" && from ? from : null;
}
function isSelfPayer(req: Request, res: Response): boolean {
  const from = paymentPayer(req, res);
  return !!from && SELF_PAYERS.has(from.toLowerCase());
}

function decodeB64Json(v: unknown): any {
  if (typeof v !== "string" || !v) return null;
  try {
    return JSON.parse(Buffer.from(v, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

const usd = (p: string) => p.replace(/^\$/, "");
const ERRORS_DOC =
  "Errors are never charged: 400 bad input, 422 nothing found or target unreachable, 503 busy.";

async function main() {
  const app = express();
  // RugRadar "Recent": last 20 unlocked full reports per credit key, same durable store as the credits (one small doc per key).
  const recent = createRecent({ load: (n) => loadDoc<any>(n, null), save: (docs, msg) => saveDocs(docs, msg) });
  // Private wallet history (paid x402 rug checks + connected-wallet free checks); same private store, never public.
  const walletHistory = createWalletHistory({ load: (n) => loadDoc<any>(n, null), save: (docs, msg) => saveDocs(docs, msg) });
  // RugRadar Watch + Alert: public RugRadar engine only (no Helius, no private signals); watches persist in the private credit store.
  const watcher = createWatcher({
    rugCheck: (m) => rugCheck(m, "solana", { noCache: true }),
    load: async () => (await loadDoc<{ v: 1; watches: Watch[] }>("watches.json", { v: 1, watches: [] })).watches ?? [],
    save: (watches, msg) => saveDoc("watches.json", { v: 1, watches }, msg),
    publicUrl: PUBLIC_URL,
  });
  const watchDeps: WatchRouteDeps = { watcher, spendN, refundN, publicUrl: PUBLIC_URL, allowPrivate: process.env.WATCH_ALLOW_PRIVATE === "1" };
  // Render terminates TLS at the edge; trust proxy so 402 resource URLs become https://.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  // Gzip text/JSON/HTML when the client asks (including unpaid 402s; Cloudflare only compresses 2xx).
  app.use(gzipMiddleware);
  // Oct 15: answer the keep-awake probe before any other middleware, so it never waits on body parsing, tracking or payments.
  startLagWatch(); // Oct 18: warn in the log when the event loop is blocked over 1 s (Render health checks time out at 5 s)
  app.get("/health", (_req, res) => { res.set("Cache-Control", "no-store").type("application/json").end('{"ok":true}'); }); // Oct 15: answered before all other middleware (keep-awake probe); Oct 18: no JSON work at all
  mountTvWebhook(app); // Nov 2: TradingView webhook (before json parser; own text parser)
  app.use(express.json());

  // Interest tracker (counts only; visitor = salted hash of IP+UA, raw IPs never stored).
  const FREE_LABELS = new Set(["/", "/health", "/stats", "/stats/payments", "/examples", "/llms.txt", "/skill.md", "/agents.md", "/openapi.json", "/.well-known/x402", "/.well-known/x402.json", "/.well-known/agentcharts.txt", "/robots.txt", "/icon.svg", "/icon.png", "/favicon.ico", "/favicon.svg", "/rugradar", "/credits/balance", "/sitemap.xml", "/mcp", "/rugradar/api/check", "/rugradar/api/checks", "/rugradar/api/recent"]);
  app.use((req: Request, res: Response, next: NextFunction) => {
    const method = req.method;
    // HEAD on a paid route: answer like GET without payment (402 + PAYMENT-REQUIRED, no body) instead of
    // running the paid handler for free. Node drops the body for HEAD requests automatically.
    if (method === "HEAD" && req.path in PAID) { req.method = "GET"; res.locals.wasHead = true; }
    res.on("finish", () => {
      try {
        const paid = req.path in PAID;
        const label = paid ? req.path : FREE_LABELS.has(req.path) ? req.path : req.path.startsWith("/a/") ? "/a" : "other";
        const hasPayment = !!(req.header("payment-signature") || req.header("x-payment"));
        const sc = res.statusCode;
        let outcome: Outcome = sc < 400 ? "ok" : "error";
        if (paid) {
          if (sc === 402) outcome = !hasPayment ? "unpaid402" : res.locals.paidHandlerRan ? "settleFailed" : "paymentInvalid";
          else if (hasPayment && sc < 300 && decodeB64Json(res.getHeader("payment-response"))?.success) outcome = "paid200";
          else if (hasPayment && sc >= 400) outcome = "uncharged";
        }
        const selfPayer = paid && hasPayment && isSelfPayer(req, res);
        if (outcome === "paid200" && !selfPayer) recordPaidPayer(paymentPayer(req, res));
        if (outcome === "paid200" && RUG_PATHS.has(req.path)) countRugradar(selfPayer ? "owner" : "paid");
        if (outcome === "paymentInvalid") {
          const sent = decodeB64Json(req.header("payment-signature") ?? req.header("x-payment")) as Record<string, any> | null;
          const pr = decodeB64Json(res.getHeader("payment-required")) as Record<string, any> | null;
          recordRejection({
            route: label,
            reason: sent ? String(pr?.error ?? "rejected at verify") : "payment header is not base64 JSON",
            network: String(sent?.accepted?.network ?? sent?.network ?? "") || null,
            scheme: String(sent?.accepted?.scheme ?? sent?.scheme ?? "") || null,
            x402Version: typeof sent?.x402Version === "number" ? sent.x402Version : null,
            agent: classify(method, String(req.header("user-agent") ?? "")).agent,
            self: selfPayer,
          });
        }
        recordRequest(label, method, String(req.header("user-agent") ?? "").slice(0, 300), req.ip ?? "", outcome, paid && hasPayment, selfPayer);
      } catch {
        /* never let stats break a response */
      }
    });
    next();
  });

  // CORS for browser-based agents / directory probes (payment headers must be readable).
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE, EXTENSION-RESPONSES");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });


  // RugRadar Watch + Alert: credit-key path for GET /watch (before payment middleware).
  app.use(watchKeyMiddleware(watchDeps));
  // RugRadar credit keys: spend one prepaid credit instead of an x402 payment (runs before payment middleware).
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const key = req.header("x-rugradar-key");
    if (!key || req.method !== "GET" || !RUG_PATHS.has(req.path)) return next();
    const left = await spend(key).catch(() => null);
    if (left == null) { res.set("X-RugRadar-Credits", "0"); return next(); } // empty/unknown key: normal x402 402
    try {
      const token = String(req.query.token ?? req.query.mint ?? "").trim();
      if (!token) throw new SolanaInputError("token is required");
      const out = await paidRugCheck(token, await resolveRugChain(token, String(req.query.chain ?? "")), { noCache: req.query.nocache === "1" });
      countRugradar(isOwnerKey(key) ? "owner" : "paid");
      void recent.save(key, out); // full report unlocked with a credit key (this path spent the credit); never throws
      res.set("X-RugRadar-Credits", String(left)).json({ ...out, paidWith: "credits", credits_remaining: left, freeFacts: freeFacts(out) });
    } catch (err) {
      await refund(key);
      const msg = err instanceof Error ? err.message : String(err);
      res.status(err instanceof SolanaInputError ? 400 : 503).json({ error: err instanceof SolanaInputError ? "invalid_input" : err instanceof RugBusyError ? "busy" : "unavailable", message: `${msg}. Your credit was refunded.`, credits_remaining: left + 1 });
    }
  });

  // Batch danger check with a credit key: 1 credit per unique token, all refunded unless the whole batch succeeds.
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const key = req.header("x-rugradar-key");
    if (!key || req.path !== "/rug-check/batch" || (req.method !== "GET" && req.method !== "POST")) return next();
    try {
      const r = await runBatchWithCredits(key, parseBatchInput(req.body, req.query as Record<string, unknown>), { spendN, refundN });
      if (r.kind === "no_credits") { res.set("X-RugRadar-Credits", "0"); return next(); } // empty/unknown key or too few credits: normal x402 402
      if (r.kind === "bad") { res.status(400).json({ error: "bad_input", message: `${r.message}. No credits were spent.` }); return; }
      const body: any = batchBody(r.outcome, RUG_PRICE, creditTip());
      if (r.outcome.status === 200) { res.set("X-RugRadar-Credits", String(r.left)).json({ ...body, paidWith: "credits", credits_remaining: r.left }); return; }
      if (r.outcome.status === 503) res.set("Retry-After", "5");
      res.set("X-RugRadar-Credits", String(r.left)).status(r.outcome.status).json({ ...body, message: body.message.replace("was not charged", "was not charged; your credits were refunded"), credits_remaining: r.left });
    } catch (err) {
      res.status(503).set("Retry-After", "5").json({ error: "busy", message: `${err instanceof Error ? err.message : "Batch checks are busy"}. No credits were spent.` });
    }
  });

  // Prepaid credits for /price: a valid RugRadar key pays PRICE_CREDITS (TOKEN_PRICE / RUG_PRICE = 0.5 credit by default)
  // instead of an x402 payment. Unknown key or too little balance: normal x402 402. No key: nothing changes.
  app.use(priceKeyMiddleware(priceKeyDeps, creditBalance, withSeeAlso));
  // Dec 4: 1 free full report per agent (client IP) per day on the paid RugRadar routes, capped across all agents. Payment headers skip this.
  app.use(agentFreeMiddleware({
    paths: RUG_PATHS, priceUsd: usd(RUG_PRICE),
    run: async (token, chain) => { const out = await paidRugCheck(token, chain); if (!out?.error) primeFromLimited(limitedReport(out), token, chain); return out; },
    resolveChain: (token, chain) => resolveRugChain(token, chain),
    decorate: (out) => ({ tensionLine: out?.tensionLine ?? null, freeFacts: freeFacts(out), warnDetails: warnDetails(out) }),
    errorKind: (e) => (e instanceof SolanaInputError ? "input" : e instanceof RugBusyError ? "busy" : "other"),
    tip: creditTip,
  }));

  // Guard rails + accurate settlement logging (runs before payment middleware).
  app.use((req: Request, res: Response, next: NextFunction) => {
    const p = req.path as PaidPath;
    if (!(p in PAID) || !(req.method === "GET" || (req.method === "POST" && POST_OK.has(p)))) return next();
    const price = priceFor(p, req);
    const hasPayment = !!(req.header("payment-signature") || req.header("x-payment"));
    if (hasPayment) {
      if (circuitOpen()) {
        res.status(503).json({ error: "circuit_open", message: "Settlement failures in the last 10 minutes; retry shortly. You were not charged." });
        return;
      }
      const spent = sumSettledTodayUsd();
      if (spent + parsePriceUsd(price) > DAILY_SPEND_CAP_USD) {
        res.status(503).json({ error: "daily_cap", message: "Daily volume cap reached; retry after 00:00 UTC. You were not charged." });
        return;
      }
    }
    res.on("finish", () => {
      const pr = decodeB64Json(res.getHeader("payment-response"));
      if (res.statusCode === 402) {
        if (hasPayment && res.locals.paidHandlerRan) {
          // Payment verified, handler produced content, but settlement failed (buyer not charged, got 402).
          counters.settleFailed++;
          settleFailures.push(Date.now());
          appendPaymentLog({ type: "error", kind: "settle_failed", route: `${req.method} ${p}`, reason: pr?.errorReason ?? null, payer: pr?.payer ?? null });
        } else if (hasPayment) {
          counters.paymentInvalid++; // bad/expired signature: rejected at verify; does not trip the circuit
        } else counters.unpaid402++;
        return;
      }
      if (res.statusCode >= 400) {
        if (hasPayment) counters.uncharged4xx5xx++;
        return;
      }
      if (hasPayment && pr?.success) {
        counters.paid200++;
        appendPaymentLog({
          type: "settlement",
          confirmed: true,
          route: `${req.method} ${p}`,
          price,
          priceUsd: parsePriceUsd(price),
          network: pr.network ?? NETWORKS[0],
          payer: pr.payer ?? null,
          transaction: pr.transaction ?? null,
          query: String(req.query.q ?? req.body?.q ?? req.query.url ?? req.query.token ?? req.query.address ?? req.query.hash ?? req.query.chain ?? "").slice(0, 200),
        });
        const rr = (req as any).rrCheck as { token: string; chain: string; score: unknown } | undefined;
        if (RUG_PATHS.has(p) && rr && pr.payer) void walletHistory.log(String(pr.payer), rr.chain, rr.token, rr.score, "x402", { route: p, tx: pr.transaction ?? null, base: (rr as any).base });
      }
    });
    next();
  });

  // One accepts entry per network; CDP resolves "$0.01" to each chain's native USDC.
  const accept = (price: string, svmPayTo?: string, evmPayTo?: string) =>
    NETWORKS.map((network) => ({
      scheme: "exact",
      price,
      network,
      payTo: svmPayTo && NETWORK_INFO[network]!.family === "svm" ? svmPayTo : evmPayTo && NETWORK_INFO[network]!.family === "evm" ? evmPayTo : payToFor(network),
      maxTimeoutSeconds: 300,
    }));

  // Real local run of researchBrief("What is the Model Context Protocol?") on 2026-10-09, trimmed for the 402 header:
  // legacy fields (summary, bullets, snippet, wikipedia, next, ...) are also returned; see schema.
  const reportExample = {
    "answer": "The Model Context Protocol (MCP) is an open standard and open-source framework introduced by Anthropic in November 2024 to standardize the way artificial intelligence (AI) systems like large language models (LLMs) integrate and share data with external tools, systems, and data sources. MCP provides a standardized interface for reading files, executing functions, and handling contextual prompts.",
    "answer_citations": [1],
    "key_points": [{"text": "This repository is a collection of reference implementations for the Model Context Protocol (MCP), as well as references to community-built servers and additional resources.", "citations": [2]}, {"text": "The Model Context Protocol lets you build servers that expose data and functionality to LLM applications in a secure, standardized way.", "citations": [3]}],
    "confidence": "high",
    "confidence_why": "3 cited sources from 2 publisher(s), no primary/authoritative source found.",
    "checked_at": "2026-10-09T17:43:22.098Z",
    "permalink": "https://x402-seller-pmlm.onrender.com/a/example-mcp",
    "sources": [{"id": 1, "type": "encyclopedia", "publisher": "Wikipedia", "title": "Model Context Protocol", "url": "https://en.wikipedia.org/wiki/Model_Context_Protocol", "published": "2026-10-06", "quote": "The Model Context Protocol (MCP) is an open standard and open-source framework introduced by Anthropic in November 2024 to standardize the way artificial intelligence (AI) systems like large language models (LLMs)…"}, {"id": 2, "type": "web_page", "publisher": "GitHub", "title": "modelcontextprotocol/servers: Model Context Protocol Servers", "url": "https://github.com/modelcontextprotocol/servers", "published": "2026-10-07", "quote": "This repository is a collection of reference implementations for the Model Context Protocol (MCP), as well as references to community-built servers and additional resources."}, {"id": 3, "type": "web_page", "publisher": "GitHub", "title": "modelcontextprotocol/python-sdk: The official Python SDK for Model Context Protocol servers and clients", "url": "https://github.com/modelcontextprotocol/python-sdk", "published": "2026-10-05", "quote": "The Model Context Protocol lets you build servers that expose data and functionality to LLM applications in a secure, standardized way."}],
    "query": "What is the Model Context Protocol?",
    "sourceCount": 3,
    "method": "extractive (Wikipedia lead + ranked sentences)",
    "latencyMs": 1087,
  };

  const readExample = {
    "url": "https://en.wikipedia.org/wiki/HTTP_402",
    "finalUrl": "https://en.wikipedia.org/wiki/HTTP_402",
    "status": 200,
    "contentType": "text/html; charset=UTF-8",
    "title": "List of HTTP status codes - Wikipedia",
    "description": null,
    "lang": "en",
    "publishedAt": null,
    "markdown": "From Wikipedia, the free encyclopedia\n\n(Redirected from [HTTP 402](https://en.wikipedia.org/w/index.php?title=HTTP_402&redirect=no))\n\nThis article lists standard and notable non-standard [HTTP response status codes](https://en.wikipedia.org/wiki/HTTP#response-status-code). Standardized codes are defined by [IETF](https://en.wikipedia.org/wiki/IETF) as documented in [Request for…",
    "wordCount": 6414,
    "truncated": true,
    "headings": [{"level": 2, "text": "Standard codes"}, {"level": 3, "text": "1xx informational response"}, {"level": 3, "text": "2xx success"}, {"level": 3, "text": "3xx redirection"}],
    "links": [{"text": "HTTP 402", "url": "https://en.wikipedia.org/w/index.php?title=HTTP_402&redirect=no"}, {"text": "HTTP response status codes", "url": "https://en.wikipedia.org/wiki/HTTP#response-status-code"}, {"text": "IETF", "url": "https://en.wikipedia.org/wiki/IETF"}],
    "fetchMs": 801,
    "fetchedAt": "2026-10-06T07:02:52.859Z",
  };

  const checkExample = {
    "target": "https://x402-seller-pmlm.onrender.com/report",
    "method": "GET",
    "score": 100,
    "grade": "A",
    "passed": 22,
    "total": 22,
    "indexable": true,
    "serviceName": "Research Brief with Citations",
    "priceUsdIfUsdc": 0.01,
    "networks": ["eip155:8453", "eip155:137", "eip155:42161", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "eip155:43114", "eip155:1329"],
    "latencyMs": 79,
    "checks": [{"id": "status_402", "pass": true, "severity": "required", "detail": "HTTP 402 (unpaid probe must return 402)"}, {"id": "latency_under_1500ms", "pass": true, "severity": "ranking", "detail": "79 ms"}, {"id": "service_name_set", "pass": true, "severity": "ranking", "detail": "Research Brief with Citations"}, {"id": "tags_set", "pass": true, "severity": "ranking", "detail": "5 tag(s): research brief, web research, summarize a topic, wikipedia summary, answer with sources"}, {"id": "bazaar_extension", "pass": true, "severity": "required", "detail": "extensions.bazaar present"}, {"id": "output_example", "pass": true, "severity": "ranking", "detail": "17 top-level fields in the output example"}, {"id": "example_matches_schema", "pass": true, "severity": "advisory", "detail": "required output fields present in example"}, {"id": "cdp_validator", "pass": true, "severity": "required", "detail": "Coinbase validator: valid=true, simulation=accepted"}],
    "fixes": [],
    "bazaarListing": {"listed": true, "calls30d": 8, "uniquePayers30d": 4, "lastCalledAt": "2026-10-06T05:32:44.371Z", "lastUpdated": "2026-10-06T05:32:44.958Z", "indexedServiceName": "Research Brief with Citations", "indexedTags": ["research brief", "web research", "summarize a topic", "wikipedia summary", "answer with sources"], "metadataStale": []},
    "searchRanks": [{"query": "Research Brief with Citations", "rank": 1, "of": 9, "leader": {"resource": "https://x402-seller-pmlm.onrender.com/report", "calls30d": 8, "payers30d": 4}}, {"query": "research brief", "rank": 1, "of": 9, "leader": {"resource": "https://x402-seller-pmlm.onrender.com/report", "calls30d": 8, "payers30d": 4}}, {"query": "web research", "rank": null, "of": 11, "leader": {"resource": "https://market.datapackvibe.com/x402/demand-next-web-research-methods-researchers", "calls30d": 2, "payers30d": 2}}],
    "cdpValidator": {"valid": true, "simulation": "accepted", "indexed": true, "lastCrawledAt": "2026-10-06T05:32:45.591Z", "failedRequired": [], "failedAdvisory": []},
    "checkedAt": "2026-10-06T07:03:04.512Z",
    "totalMs": 1423,
    "note": "One unpaid probe from this service plus Coinbase's own free validator probe; nothing is ever paid to the target. Bazaar rank = relevance (name, tags,…",
  };

  const newsExample = {
    "query": "bitcoin ETF",
    "terms": ["bitcoin", "etf"],
    "hours": 72,
    "count": 3,
    "articles": [{"title": "Bitcoin ETFs notch third inflow week as Ether ETFs shed $138M", "url": "https://cointelegraph.com/markets/bitcoin-etf-third-inflow-week-ether-funds-red?utm_source=rss_feed&utm_medium=rss&utm_campaign=rss_partner_inbound", "source": "Cointelegraph", "publishedAt": "2026-10-05T08:00:49.000Z", "provider": "rss", "partialMatch": false, "score": 1.49}, {"title": "Bitcoin News Today: BTC Buyers Watch ETF Momentum as Remittix", "url": "https://www.openpr.com/news/4652365/bitcoin-news-today-btc-buyers-watch-etf-momentum-as-remittix", "source": "openpr.com", "publishedAt": "2026-10-06T00:45:00.000Z", "provider": "gdelt", "partialMatch": false, "score": 1.456}, {"title": "'Uptober' Starts Green as Bitcoin ETFs Draw $134 Million", "url": "https://decrypt.co/380007/uptober-starts-green-bitcoin-etfs-draw-134-million", "source": "Decrypt", "publishedAt": "2026-10-04T15:01:03.000Z", "provider": "rss", "partialMatch": false, "score": 1.372}],
    "outlets": ["Cointelegraph", "openpr.com", "Decrypt"],
    "providers": ["rss", "gdelt"],
    "totalMatches": 3,
    "providerStatus": {"gdeltIndex": {"articles": 23729, "hours": 24, "newest": "2026-10-06T07:00:00.000Z"}, "gdeltApi": "off", "hackernews": 0, "rssFeeds": "25/26", "rssPoolAgeSec": 14},
    "note": "Headlines and links only; open the url (or /read) for the full article. Sources: GDELT Project global news index (gdeltproject.org, last 24 h), ~26 major-outlet RSS feeds, Hacker News.",
    "latencyMs": 469,
    "generatedAt": "2026-10-06T07:03:25.003Z",
  };

  const priceExample = {
    "token": {"symbol": "WETH", "name": "Wrapped Ether", "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "decimals": 18, "chain": "ethereum"},
    "priceUsd": 2697.7325,
    "confidence": "high",
    "change24hPct": -0.99,
    "priceUsd24hAgo": 2724.2224,
    "change24h": {"pool": "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640", "at": "2026-10-05T06:56:35.000Z", "method": "archive slot0 at block 26124517"},
    "totalSupply": 2116529.2,
    "fdvUsd": 5709829480,
    "supplyNote": "wrapped/bridged token: totalSupply is the amount on this chain only, so fdvUsd is not the asset's market cap",
    "poolSpreadPct": 0.58,
    "outlierPools": 0,
    "totalDepthUsd": 333868633,
    "pools": [{"dex": "uniswap-v3", "pool": "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640", "feeTier": 500, "quote": "USDC", "priceUsd": 2697.2053, "depthUsd": 149287475, "explorer": "https://etherscan.io/address/0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640"}, {"dex": "uniswap-v3", "pool": "0x4e68Ccd3E89f51C3074ca5072bbAC773960dFa36", "feeTier": 3000, "quote": "USDT", "priceUsd": 2698.4682, "depthUsd": 111380489, "explorer": "https://etherscan.io/address/0x4e68Ccd3E89f51C3074ca5072bbAC773960dFa36"}],
    "block": {"number": 26131717, "timestamp": "2026-10-06T07:02:47.000Z"},
    "method": "Uniswap v3 spot price (slot0) from public RPC; depth-weighted across pools within 3% of the deepest; USDC/USDT treated as $1",
    "note": "priced as WETH",
    "generatedAt": "2026-10-06T07:02:53.811Z",
    "cached": false,
    "latencyMs": 950,
  };

  const solPriceExample = {
    "token": {"symbol": "JUP", "name": "Jupiter", "mint": "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "decimals": 6, "chain": "solana"},
    "priceUsd": 0.346897,
    "confidence": "medium",
    "totalSupply": 6861486300,
    "fdvUsd": 2380229716,
    "poolSpreadPct": 0.27,
    "outlierPools": 0,
    "totalDepthUsd": 1070052,
    "pools": [{"dex": "orca-whirlpool", "pool": "C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz", "quote": "SOL", "priceUsd": 0.346944, "depthUsd": 936757, "explorer": "https://solscan.io/account/C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz"}, {"dex": "raydium-clmm", "pool": "EZVkeboWeXygtq8LMyENHyXdF5wpYrtExRNH9UwB1qYw", "quote": "SOL", "priceUsd": 0.346859, "depthUsd": 52494, "explorer": "https://solscan.io/account/EZVkeboWeXygtq8LMyENHyXdF5wpYrtExRNH9UwB1qYw"}],
    "change24hPct": null,
    "change24hNote": "not available for Solana (public RPC keeps no historical account state)",
    "solUsd": 119.73926,
    "slot": 453828473,
    "method": "Orca Whirlpool + Raydium CLMM sqrt_price, PumpSwap reserves and launchpad bonding curves read from public Solana RPC; depth-weighted across pools within 3% of the deepest; USDC/USDT treated as $1",
    "generatedAt": "2026-10-06T07:02:59.431Z",
    "cached": false,
    "latencyMs": 5619,
  };
  const balanceExample = {
    "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
    "ens": "vitalik.eth",
    "chains": [{"chain": "ethereum", "block": 26131717, "native": {"symbol": "ETH", "balance": 5.753008903, "priceUsd": 2697.7011, "usd": 15519.9}, "tokens": [{"symbol": "WETH", "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "balance": 1.465109425, "usd": 3952.43, "priceUsd": 2697.7011}, {"symbol": "USDT", "address": "0xdAC17F958D2ee523a2206206994597C13D831ec7", "balance": 291.368219, "usd": 291.37, "priceUsd": 1, "priceSource": "stablecoin (assumed $1)"}], "totalUsd": 19839.17, "tokensChecked": 18}, {"chain": "base", "block": 52240416, "native": {"symbol": "ETH", "balance": 3.128821803, "priceUsd": 2697.8033, "usd": 8440.95}, "tokens": [{"symbol": "DEGEN", "address": "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", "balance": 3000574.185, "usd": 3154.8, "priceUsd": 0.0011}, {"symbol": "WETH", "address": "0x4200000000000000000000000000000000000006", "balance": 0.2003812866, "usd": 540.59, "priceUsd": 2697.8033}], "totalUsd": 12192.44, "tokensChecked": 11}, {"chain": "arbitrum", "block": 512172625, "native": {"symbol": "ETH", "balance": 0.1594117609, "priceUsd": 2696.8778, "usd": 429.91}, "tokens": [{"symbol": "USD₮0", "address": "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", "balance": 253.338516, "usd": 253.34, "priceUsd": 1, "priceSource": "stablecoin (assumed $1)"}, {"symbol": "USDC", "address": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "balance": 158.021811, "usd": 158.02, "priceUsd": 1, "priceSource": "stablecoin (assumed $1)"}], "totalUsd": 1005.02, "tokensChecked": 9}, {"chain": "polygon", "block": 95043351, "native": {"symbol": "POL", "balance": 592.7197672, "priceUsd": 0.109, "usd": 64.6}, "tokens": [{"symbol": "USDT0", "address": "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "balance": 80.720892, "usd": 80.72, "priceUsd": 1, "priceSource": "stablecoin (assumed $1)"}, {"symbol": "USDC", "address": "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", "balance": 76.687483, "usd": 76.69, "priceUsd": 1, "priceSource": "stablecoin (assumed $1)"}], "totalUsd": 245.29, "tokensChecked": 9}],
    "totalUsd": 33281.92,
    "note": "Balances read live from public RPC nodes. EVM: native coin + a curated list of major tokens per chain (add more with tokens=); Solana: SOL…",
    "generatedAt": "2026-10-06T07:03:01.443Z",
    "cached": false,
    "latencyMs": 2011,
  };
  const txExample = {
    "chain": "base",
    "status": "success",
    "hash": "0xa565aff51f0109d9a9c9028faa45338b3ebab49543fc25457e82326664ca8c52",
    "blockNumber": 52088549,
    "timestamp": "2026-10-02T18:40:45.000Z",
    "confirmations": 151869,
    "from": "0x8F5cB67B49555E614892b7233CFdDEBFB746E531",
    "to": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "contractCreated": null,
    "value": {"amount": 0, "symbol": "ETH", "usd": 0},
    "method": {"selector": "0xe3ee160e", "name": "transferWithAuthorization (EIP-3009, used by x402 USDC payments)"},
    "gasUsed": 86518,
    "effectiveGasPriceGwei": 0.007335,
    "fee": {"amount": 6.346180088e-07, "symbol": "ETH", "usd": 0.0017, "note": "L2 execution fee; any L1 data fee is charged separately by the rollup"},
    "tokenTransfers": [{"token": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "symbol": "USDC", "standard": "erc20", "from": "0x4C29Ec4F680CA88d0019edBfe3A8FF5c80499494", "to": "0x079471E6F43b6feeF80895E19cBFcBB496904852", "amount": 0.01, "raw": "10000"}],
    "logCount": 2,
    "explorer": "https://basescan.org/tx/0xa565aff51f0109d9a9c9028faa45338b3ebab49543fc25457e82326664ca8c52",
    "generatedAt": "2026-10-06T07:03:02.147Z",
    "cached": false,
    "latencyMs": 703,
  };
  const gasExample = {
    "chains": [{"chain": "ethereum", "block": 26131718, "baseFeeGwei": 0.129579, "priorityFeeGwei": {"slow": 0.001, "standard": 0.050912, "fast": 1}, "maxFeePerGasGwei": {"slow": 0.260158, "standard": 0.31007, "fast": 1.25916}, "gasUsedRatio": 0.529, "nativeSymbol": "ETH", "nativeUsd": 2697.7, "costStandard": {"nativeTransfer": {"native": 3.79031e-06, "usd": 0.01023}, "erc20Transfer": {"native": 1.17319e-05, "usd": 0.03165}, "swap": {"native": 3.24884e-05, "usd": 0.08764}}}, {"chain": "base", "block": 52240417, "baseFeeGwei": 0.005, "priorityFeeGwei": {"slow": 0, "standard": 0.0011, "fast": 0.00292}, "maxFeePerGasGwei": {"slow": 0.01, "standard": 0.0111, "fast": 0.01292}, "gasUsedRatio": 0.089, "nativeSymbol": "ETH", "nativeUsd": 2697.8, "costStandard": {"nativeTransfer": {"native": 1.281e-07, "usd": 0.00035}, "erc20Transfer": {"native": 3.965e-07, "usd": 0.00107}, "swap": {"native": 1.098e-06, "usd": 0.00296}}, "note": "L2 execution cost only; the rollup adds a small L1 data fee per tx"}, {"chain": "arbitrum", "block": 512172634, "baseFeeGwei": 0.020016, "priorityFeeGwei": {"slow": 0, "standard": 0, "fast": 0}, "maxFeePerGasGwei": {"slow": 0.040032, "standard": 0.040032, "fast": 0.040032}, "gasUsedRatio": 0.08, "nativeSymbol": "ETH", "nativeUsd": 2696.88, "costStandard": {"nativeTransfer": {"native": 4.20336e-07, "usd": 0.00113}, "erc20Transfer": {"native": 1.30104e-06, "usd": 0.00351}, "swap": {"native": 3.60288e-06, "usd": 0.00972}}, "note": "L2 execution cost only; the rollup adds a small L1 data fee per tx"}, {"chain": "polygon", "block": 95043353, "baseFeeGwei": 246.188, "priorityFeeGwei": {"slow": 30, "standard": 85.1987, "fast": 288.274}, "maxFeePerGasGwei": {"slow": 522.376, "standard": 577.574, "fast": 780.65}, "gasUsedRatio": 0.178, "nativeSymbol": "POL", "nativeUsd": 0.10899, "costStandard": {"nativeTransfer": {"native": 0.00695912, "usd": 0.00076}, "erc20Transfer": {"native": 0.0215401, "usd": 0.00235}, "swap": {"native": 0.0596496, "usd": 0.0065}}}, {"chain": "solana", "slot": 453828503, "baseFeeLamportsPerSignature": 5000, "priorityFeeMicroLamportsPerCu": {"slow": 0, "standard": 0, "fast": 0}, "sampleSlots": 150, "nativeSymbol": "SOL", "nativeUsd": 119.7404, "costFor200kCu": {"slow": {"sol": 5e-06, "usd": 0.0006}, "standard": {"sol": 5e-06, "usd": 0.0006}, "fast": {"sol": 5e-06, "usd": 0.0006}}, "note": "Per-slot minimum priority fees paid by txs touching the busiest SOL/USDC pool over the last ~150 slots (a swap-competitive estimate); 1 signature"}],
    "cheapestEvmForErc20Transfer": "base",
    "generatedAt": "2026-10-06T07:03:03.088Z",
    "cached": false,
    "latencyMs": 940,
  };

  const tokenExample = {
    token: { name: "USD Coin", symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", mint: null, decimals: 6, chain: "ethereum", kind: "erc20" },
    totalSupply: 42500000000,
    totalSupplyRaw: "42500000000000000",
    explorer: "https://etherscan.io/address/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    method: "ERC-20 name/symbol/decimals/totalSupply from public RPC",
    supplyNote: "totalSupply is the amount on this chain only, not the asset's global supply",
    alsoDeployedOn: ["base", "arbitrum", "polygon"],
    note: "Also found on base, arbitrum, polygon. Pass chain= to pick one.",
    generatedAt: "2026-11-17T20:00:00.000Z",
    cached: false,
    latencyMs: 180,
  };

  const searchExample = {"query": "best open source vector database", "n": 3, "count": 3, "results": [{"rank": 1, "title": "We Tried and Tested 10 Best Vector Databases for RAG Pipelines - ZenML Blog", "url": "https://www.zenml.io/blog/vector-databases-for-rag", "domain": "zenml.io", "snippet": "Milvus is a highly scalable, open-source vector database. Built with a cloud-native, distributed architecture that separates compute and storage, Milvus can sca", "published": "2025-10-01T00:00:00.000Z", "text": "On this pageThe choice of Vector database for RAG pipelines can make or break your agent’s core paradigm.\nA well-chosen vector store recalls relevant documents with low query latency, and a poor choice can slow down responses and cause…"}, {"rank": 2, "title": "r/MachineLearning on Reddit: What's the best Vector DB? What's new in vector db and how is one better than other? [D]", "url": "https://www.reddit.com/r/MachineLearning/comments/1ijxrqj/whats_the_best_vector_db_whats_new_in_vector_db/", "domain": "reddit.com", "snippet": "Wow, all the answers here are good answers (yep, those are vector databases), but there's no context or reasoning besides u/electric_hotdog2k 's suggestion of M", "published": null, "text": null}, {"rank": 3, "title": "Milvus | High-Performance Vector Database Built for Scale", "url": "https://milvus.io/", "domain": "milvus.io", "snippet": "Based on our research, Milvus was selected as the vector database of choice (over Chroma and Pinecone). Milvus is an open-source vector database designed specif", "published": null, "text": null}], "source": "brave", "pages_loaded": 1, "fetched_at": "2026-10-07T17:01:23.760Z", "latencyMs": 1031};

  pinAnswer("example-mcp", reportExample); // the permalink shown in the /report example resolves

  const strArr = { type: "array", items: { type: "string" } };
  // Batch danger check: price = RUG_PRICE x unique tokens (1..BATCH_MAX), read from the request (query tokens= or JSON body).
  const batchExample = { product: "RugRadar", batch: true, count: 2, priceUsd: 0.02, results: [{ ok: true, token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", chain: "solana", riskScore: 40, riskLevel: "medium", confidence: "high", verdict: "Some high-risk patterns found.", tensionLine: null, reasons: ["Mint authority is still active: more tokens can be created.", "Freeze authority is still active."], canSell: true, cached: false }, { ok: true, token: "0x532f27101965dd16442E59d40670FaF5eBB142E4", chain: "base", riskScore: 5, riskLevel: "low", confidence: "high", verdict: "No major high-risk patterns found.", tensionLine: null, reasons: [], canSell: true, cached: false }], summary: { highRisk: 0, mediumRisk: 1, lowRisk: 1, highestRisk: { token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", chain: "solana", riskScore: 40 } }, note: "Danger warnings only: a low score is not a safety guarantee and never a buy signal." };
  const batchOutSchema = { properties: { product: { type: "string" }, batch: { type: "boolean" }, count: { type: "integer" }, priceUsd: { type: "number" }, results: { type: "array", items: { type: "object", properties: { ok: { type: "boolean" }, token: { type: "string" }, chain: { type: "string" }, riskScore: { type: "integer", minimum: 0, maximum: 100 }, riskLevel: { type: "string", enum: ["low", "medium", "high"] }, confidence: { type: ["string", "null"] }, verdict: { type: ["string", "null"] }, reasons: { type: "array", items: { type: "string" } }, canSell: { type: ["boolean", "string", "null"] }, cached: { type: "boolean" } } } }, summary: { type: "object" } }, required: ["results", "summary"] };
  const batchRoute = (post: boolean) => ({
    accepts: NETWORKS.map((network) => ({
      scheme: "exact",
      price: (ctx: any) => batchPrice(batchCount(ctx?.adapter?.getBody?.(), ctx?.adapter?.getQueryParams?.() ?? {}), RUG_PRICE),
      network,
      payTo: NETWORK_INFO[network]!.family === "svm" ? RUG_PAY_TO_SVM : RUG_PAY_TO_EVM,
      maxTimeoutSeconds: 300,
    })),
    description: `${RUG_EDGE_SHORT} RugRadar batch danger check: 1-${BATCH_MAX} token addresses in one call (Solana, Base, BNB, Ethereum, Arbitrum), ${RUG_PRICE} per unique token (price follows the count). Per token: 0-100 danger score, risk level, plain warnings, can-you-sell. All or nothing: failed batches are free.`,
    mimeType: "application/json",
    serviceName: "RugRadar Batch: Check Many Tokens for Rug Risk",
    tags: ["batch rug check", "bulk token safety", "multi token danger check", "rug check api", "honeypot check"],
    iconUrl: RUG_ICON_URL,
    extensions: {
      ...declareDiscoveryExtension({
        ...(post ? { method: "POST", bodyType: "json" } : {}),
        input: post ? { tokens: ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "0x532f27101965dd16442E59d40670FaF5eBB142E4"] } : { tokens: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN,0x532f27101965dd16442E59d40670FaF5eBB142E4" },
        inputSchema: {
          properties: {
            tokens: post
              ? { type: "array", minItems: 1, maxItems: BATCH_MAX, items: { type: "string", minLength: 32, maxLength: 44 }, description: `1-${BATCH_MAX} Solana mints or 0x token contracts (price = ${RUG_PRICE} x unique tokens)` }
              : { type: "string", description: `Comma-separated token addresses, 1-${BATCH_MAX} (price = ${RUG_PRICE} x unique tokens)` },
            chain: { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"], description: "optional chain for all tokens; omit to auto-detect (Solana mints = solana, 0x = detected EVM chain)" },
          },
          required: ["tokens"],
        },
        output: { example: batchExample, schema: batchOutSchema },
      } as any),
    },
  });
  const routes = {
    "GET /report": {
      accepts: accept(REPORT_PRICE),
      description:
        `Web research in one call: ask a question and get a short cited answer, summarize a topic or get a Wikipedia summary. Returns a 1-3 sentence answer, key points tied to source ids, and the sources used (typically 1-5: title, URL, publisher, date, supporting quote), confidence and a free permalink. Sources: Wikipedia first, plus web pages, Stack Overflow, GitHub, papers, docs. Example: "What is the Model Context Protocol?". ${perCall(REPORT_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Research Brief with Citations",
      tags: ["research brief", "web research", "summarize a topic", "wikipedia summary", "answer a question with sources"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { q: "What is the Model Context Protocol?" },
          inputSchema: {
            properties: {
              q: { type: "string", minLength: 2, maxLength: 300, description: "Question or topic in plain words, e.g. 'What is the Model Context Protocol?', 'How does a heat pump work?', 'history of the transistor'" },
              depth: { type: "string", enum: ["quick", "standard"], description: "quick = encyclopedia + instant answer only (faster); standard (default) adds official docs, Stack Overflow, GitHub, articles linked from Hacker News, and scholarly papers" },
              lang: { type: "string", pattern: "^[a-z]{2,3}$", description: "Wikipedia language code, default en" },
            },
            required: ["q"],
          },
          output: {
            example: reportExample,
            schema: {
              properties: {
                answer: { type: "string", description: "1-3 sentence direct answer (plain text; ids in answer_citations)" },
                answer_citations: { type: "array", items: { type: "integer" }, description: "source ids supporting the answer" },
                key_points: { type: "array", description: "Key points, each tied to the source ids that support it", items: { type: "object", properties: { text: { type: "string" }, citations: { type: "array", items: { type: "integer" } } }, required: ["text", "citations"] } },
                confidence_why: { type: "string", description: "One line: why this confidence level" },
                checked_at: { type: "string", description: "ISO time the sources were checked" },
                permalink: { type: "string", description: "Free shareable page for this answer (/a/<id>; add ?format=json). Kept in memory, may reset on redeploy" },
                query: { type: "string" },
                topic: { type: "string", description: "Topic extracted from q (request words like 'summarize' removed)" },
                summary: { type: "string", description: "Same answer with inline [n] citations" },
                bullets: { ...strArr, description: "Key points, each with [n] citations" },
                sources: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "integer" },
                      type: { type: "string", enum: ["encyclopedia", "instant_answer", "discussion", "paper", "web_page"] },
                      provider: { type: "string" },
                      title: { type: "string" },
                      url: { type: "string" },
                      snippet: { type: "string" },
                      publishedAt: { type: ["string", "null"] },
                      publisher: { type: "string" },
                      published: { type: ["string", "null"], description: "YYYY-MM-DD when known" },
                      quote: { type: "string", description: "Sentence from this source that supports the cited claim" },
                    },
                    required: ["id", "title", "url"],
                  },
                },
                sourceCount: { type: "integer" },
                providers: strArr,
                confidence: { type: "string", enum: ["high", "medium", "low"], description: "high = 3+ cited sources from 2+ providers or 2+ primary/authoritative publishers" },
                confidenceBasis: { type: "string" },
                wikipedia: {
                  type: ["object", "null"],
                  description: "Wikipedia summary card for the topic, when one matches",
                  properties: { title: { type: "string" }, description: { type: ["string", "null"] }, extract: { type: "string" }, url: { type: "string" }, thumbnail: { type: ["string", "null"] }, lastEdited: { type: ["string", "null"] }, wikidataId: { type: ["string", "null"] } },
                },
                next: { type: "array", description: "Suggested follow-up calls", items: { type: "object", properties: { endpoint: { type: "string" }, call: { type: "string" }, why: { type: "string" } } } },
                method: { type: "string", description: "extractive, extractive (Wikipedia lead + ranked sentences), or llm-synthesis:<model>" },
                depth: { type: "string" },
                lang: { type: "string" },
                cached: { type: "boolean" },
                latencyMs: { type: "integer" },
                generatedAt: { type: "string" },
              },
              required: ["answer", "key_points", "sources", "confidence", "checked_at", "query"],
            },
          },
        }),
      },
    },
    "GET /read": {
      accepts: accept(READ_PRICE),
      description:
        `URL to markdown: read any web page as clean, LLM-ready markdown. Use when an agent has a URL (article, docs, blog, product page) and needs the text without HTML, scripts or menus, e.g. to scrape article text or feed a page to an LLM. Pass url (https). Returns title, description, publish date, markdown, word count, headings and links. ${perCall(READ_PRICE)}`,
      mimeType: "application/json",
      serviceName: "URL to Markdown",
      tags: ["url to markdown", "web page to markdown", "read url", "scrape article text", "html to markdown"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { url: "https://en.wikipedia.org/wiki/HTTP_402" },
          inputSchema: {
            properties: {
              url: { type: "string", description: "Public https URL of the page to read" },
              maxChars: { type: "integer", minimum: 1000, maximum: 100000, description: "Max markdown characters to return (default 20000)" },
            },
            required: ["url"],
          },
          output: {
            example: readExample,
            schema: {
              properties: {
                url: { type: "string" },
                finalUrl: { type: "string" },
                status: { type: "integer" },
                title: { type: ["string", "null"] },
                description: { type: ["string", "null"] },
                publishedAt: { type: ["string", "null"] },
                markdown: { type: "string" },
                wordCount: { type: "integer" },
                truncated: { type: "boolean" },
                headings: { type: "array", items: { type: "object" } },
                links: { type: "array", items: { type: "object" } },
                fetchedAt: { type: "string" },
              },
              required: ["url", "markdown"],
            },
          },
        }),
      },
    },
    "GET /check": {
      accepts: accept(CHECK_PRICE),
      description:
        `x402 endpoint check: validate an x402 endpoint and audit its Bazaar listing before you pay for it or list it. One unpaid probe (never pays the target) grades the 402 challenge, schemas, examples, name, tags and latency, and adds Coinbase's validator verdict, the live Bazaar listing (30-day calls, payers, stale metadata) and search rank for its own name and tags. Returns score, grade and prioritized fixes. ${perCall(CHECK_PRICE)}`,
      mimeType: "application/json",
      serviceName: "x402 Endpoint Checker",
      tags: ["x402 endpoint check", "validate x402 endpoint", "x402 bazaar ranking", "x402 listing audit", "api testing"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { url: "https://x402-seller-pmlm.onrender.com/report" },
          inputSchema: {
            properties: {
              url: { type: "string", description: "Public https URL of an x402-protected endpoint (yours or one you are about to pay)" },
              method: { type: "string", enum: ["GET", "POST"], description: "HTTP method to probe (default GET)" },
            },
            required: ["url"],
          },
          output: {
            example: checkExample,
            schema: {
              properties: {
                target: { type: "string" },
                score: { type: "integer", minimum: 0, maximum: 100 },
                grade: { type: "string", enum: ["A", "B", "C", "D", "F"] },
                passed: { type: "integer" },
                total: { type: "integer" },
                indexable: { type: "boolean" },
                serviceName: { type: ["string", "null"] },
                priceUsdIfUsdc: { type: ["number", "null"] },
                networks: strArr,
                latencyMs: { type: "integer" },
                checks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, pass: { type: "boolean" }, severity: { type: "string", enum: ["required", "ranking", "advisory"] }, detail: { type: "string" }, fix: { type: "string" } } } },
                fixes: { ...strArr, description: "Failed checks, required first, each with a concrete fix" },
                bazaarListing: { type: "object", description: "Live CDP Bazaar entry: listed, calls30d, uniquePayers30d, lastCalledAt, indexed name/tags, metadataStale" },
                searchRanks: { type: "array", description: "Bazaar search position for the endpoint's own serviceName and first tags", items: { type: "object", properties: { query: { type: "string" }, rank: { type: ["integer", "null"] }, of: { type: "integer" }, leader: { type: ["object", "null"] } } } },
                cdpValidator: { type: ["object", "null"], description: "Coinbase /x402/validate verdict: valid, simulation, indexed, failed checks" },
                checkedAt: { type: "string" },
                totalMs: { type: "integer" },
              },
              required: ["target", "score", "grade", "checks", "fixes"],
            },
          },
        }),
      },
    },
    "GET /news": {
      accepts: accept(NEWS_PRICE),
      description:
        `News search: latest news headlines on any topic from thousands of outlets, updated every 15 minutes. Use when an agent needs what happened in the last 1-7 days (companies, crypto, politics, sports, tech). Pass q (keywords). Returns deduplicated headlines with outlet, link, publish time and match score from the GDELT global news index, major outlets and Hacker News. ${perCall(NEWS_PRICE)}`,
      mimeType: "application/json",
      serviceName: "News Search & Headlines",
      tags: ["news search", "news headlines", "latest news", "crypto news", "breaking news"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { q: "bitcoin ETF" },
          inputSchema: {
            properties: {
              q: { type: "string", minLength: 2, maxLength: 200, description: "Keywords, e.g. 'bitcoin ETF', 'OpenAI', 'Federal Reserve rate cut'" },
              hours: { type: "integer", minimum: 1, maximum: 168, description: "Look-back window in hours (default 72, max 168)" },
              limit: { type: "integer", minimum: 1, maximum: 25, description: "Max articles (default 10, max 25)" },
            },
            required: ["q"],
          },
          output: {
            example: newsExample,
            schema: {
              properties: {
                query: { type: "string" },
                terms: strArr,
                hours: { type: "integer" },
                count: { type: "integer" },
                articles: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      title: { type: "string" },
                      url: { type: "string" },
                      source: { type: "string", description: "Outlet or domain" },
                      publishedAt: { type: ["string", "null"] },
                      provider: { type: "string", enum: ["gdelt", "hackernews", "rss"] },
                      score: { type: "number", description: "0-1 keyword match (IDF-weighted)" },
                      partialMatch: { type: "boolean", description: "true if not every keyword matched" },
                    },
                    required: ["title", "url", "source"],
                  },
                },
                outlets: strArr,
                providers: strArr,
                providerStatus: { type: "object" },
                latencyMs: { type: "integer" },
                generatedAt: { type: "string" },
              },
              required: ["query", "count", "articles"],
            },
          },
        }),
      },
    },
    "GET /search": {
      accepts: accept(SEARCH_PRICE),
      description:
        `Web search API (SERP) with page text: like a search API key, pay per call. Pass q, optional n (1-10, default 5). Returns ranked results with title, url, domain, snippet, publish date and up to 1500 chars of cleaned main text from each page, fetched live, so agents can answer without opening links. Fresh results for news, docs, products, local businesses, definitions. ${perCall(SEARCH_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Web Search API + Page Text",
      tags: ["web search", "search api", "serp", "search results with page text", "google search alternative"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { q: "best open source vector database", n: 3 },
          inputSchema: {
            properties: {
              q: { type: "string", minLength: 2, maxLength: 300, description: "Search query, e.g. 'best open source vector database', 'Fed rate decision', 'plumber Beaverton OR'" },
              n: { type: "integer", minimum: 1, maximum: 10, description: "Number of results (default 5, max 10)" },
            },
            required: ["q"],
          },
          output: {
            example: searchExample,
            schema: {
              properties: {
                query: { type: "string" },
                n: { type: "integer" },
                count: { type: "integer" },
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      rank: { type: "integer" },
                      title: { type: "string" },
                      url: { type: "string" },
                      domain: { type: "string" },
                      snippet: { type: "string" },
                      published: { type: ["string", "null"], description: "ISO date if the page or index states one" },
                      text: { type: ["string", "null"], description: "Cleaned main page text, max ~1500 chars; null if the page blocked or timed out" },
                    },
                    required: ["rank", "title", "url", "domain", "snippet"],
                  },
                },
                source: { type: "string", enum: ["brave", "duckduckgo", "bing", "bing-rss", "wikipedia"] },
                pages_loaded: { type: "integer" },
                fetched_at: { type: "string" },
                latencyMs: { type: "integer" },
              },
              required: ["query", "count", "results", "source", "fetched_at"],
            },
          },
        }),
      },
    },
    "POST /search": {
      accepts: accept(SEARCH_PRICE),
      description:
        `Web search API (SERP) with page text: like a search API key, pay per call. Pass q, optional n (1-10, default 5). Returns ranked results with title, url, domain, snippet, publish date and up to 1500 chars of cleaned main text from each page, fetched live, so agents can answer without opening links. Fresh results for news, docs, products, local businesses, definitions. ${perCall(SEARCH_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Web Search API + Page Text",
      tags: ["web search", "search api", "serp", "search results with page text", "google search alternative"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          method: "POST",
          bodyType: "json",
          input: { q: "best open source vector database", n: 3 },
          inputSchema: {
            properties: {
              q: { type: "string", minLength: 2, maxLength: 300, description: "Search query, e.g. 'best open source vector database', 'Fed rate decision', 'plumber Beaverton OR'" },
              n: { type: "integer", minimum: 1, maximum: 10, description: "Number of results (default 5, max 10)" },
            },
            required: ["q"],
          },
          output: {
            example: searchExample,
            schema: {
              properties: {
                query: { type: "string" },
                n: { type: "integer" },
                count: { type: "integer" },
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      rank: { type: "integer" },
                      title: { type: "string" },
                      url: { type: "string" },
                      domain: { type: "string" },
                      snippet: { type: "string" },
                      published: { type: ["string", "null"], description: "ISO date if the page or index states one" },
                      text: { type: ["string", "null"], description: "Cleaned main page text, max ~1500 chars; null if the page blocked or timed out" },
                    },
                    required: ["rank", "title", "url", "domain", "snippet"],
                  },
                },
                source: { type: "string", enum: ["brave", "duckduckgo", "bing", "bing-rss", "wikipedia"] },
                pages_loaded: { type: "integer" },
                fetched_at: { type: "string" },
                latencyMs: { type: "integer" },
              },
              required: ["query", "count", "results", "source", "fetched_at"],
            },
          },
        } as any),
      },
    },
    "GET /price": {
      accepts: accept(TOKEN_PRICE),
      description:
        `Crypto token price: live USD price, 24h change, total supply and FDV for any token, read onchain from DEX pools (Uniswap v3 on Ethereum, Base, Arbitrum, Polygon; Orca, Raydium, PumpSwap on Solana), so every number is verifiable. Pass token (ETH, BTC, SOL, PEPE... or contract/mint address), optional chain. Returns price, change, pools, depth, spread, confidence, block. ${perCall(TOKEN_PRICE)} Or buy credits once, then call with your key.`,
      mimeType: "application/json",
      serviceName: "Crypto Token Price",
      tags: ["token price", "crypto price", "price change 24h", "onchain price", "fully diluted valuation"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "ETH" },
          inputSchema: {
            properties: {
              token: { type: "string", minLength: 1, maxLength: 42, description: `Symbol (${PRICE_SYMBOLS.slice(0, 12).join(", ")}, ...) or ERC-20 contract address` },
              chain: { type: "string", enum: PRICE_CHAINS, description: "Chain for an address (default ethereum); symbols use their deepest chain" },
            },
            required: ["token"],
          },
          output: {
            example: priceExample,
            schema: {
              properties: {
                token: { type: "object", properties: { symbol: { type: ["string", "null"] }, name: { type: ["string", "null"] }, address: { type: "string" }, decimals: { type: "integer" }, chain: { type: "string" } } },
                priceUsd: { type: "number" },
                change24hPct: { type: ["number", "null"], description: "% change vs ~24 h ago (EVM: pool oracle or archive node; null on Solana)" },
                priceUsd24hAgo: { type: "number" },
                totalSupply: { type: "number", description: "Token total supply read from the contract / mint" },
                fdvUsd: { type: "number", description: "Fully diluted valuation = price x total supply (not circulating market cap)" },
                confidence: { type: "string", enum: ["high", "medium", "low"] },
                poolSpreadPct: { type: "number" },
                totalDepthUsd: { type: "number" },
                pools: { type: "array", items: { type: "object" } },
                block: { type: "object", properties: { number: { type: "integer" }, timestamp: { type: "string" } } },
                method: { type: "string" },
                generatedAt: { type: "string" },
              },
              required: ["token", "priceUsd", "pools", "block"],
            },
          },
        }),
      },
    },
    "GET /solana-price": {
      accepts: accept(SOL_PRICE),
      description:
        `Solana token price: live USD price of any SPL token or memecoin by symbol or mint, incl. new launches, read onchain from Orca, Raydium CLMM, PumpSwap and launchpad bonding curves (no third-party API). Pass token (SOL, JUP, BONK, WIF... or mint). Returns price, supply, FDV, pools with depth, spread, confidence, slot. ${perCall(SOL_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Solana Token Price",
      tags: ["solana token price", "sol price", "spl token price", "new launch price", "memecoin price"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "JUP" },
          inputSchema: {
            properties: { token: { type: "string", minLength: 1, maxLength: 44, description: `Symbol (${SOLANA_PRICE_SYMBOLS.slice(0, 10).join(", ")}, ...) or SPL mint address (incl. new launches)` } },
            required: ["token"],
          },
          output: {
            example: solPriceExample,
            schema: {
              properties: {
                token: { type: "object", properties: { symbol: { type: ["string", "null"] }, name: { type: ["string", "null"] }, mint: { type: "string" }, decimals: { type: "integer" }, chain: { type: "string" } } },
                priceUsd: { type: "number" },
                confidence: { type: "string", enum: ["high", "medium", "low"] },
                thinLiquidity: { type: "boolean" },
                totalSupply: { type: "number" },
                fdvUsd: { type: "number", description: "price x mint supply" },
                poolSpreadPct: { type: "number" },
                totalDepthUsd: { type: "number" },
                pools: { type: "array", items: { type: "object" } },
                solUsd: { type: "number" },
                slot: { type: "integer" },
                generatedAt: { type: "string" },
              },
              required: ["token", "priceUsd", "pools", "slot"],
            },
          },
        }),
      },
    },
    "GET /rug-check": {
      accepts: accept(RUG_PRICE, RUG_PAY_TO_SVM, RUG_PAY_TO_EVM),
      description:
        `${RUG_EDGE_SHORT} RugRadar: Solana rug check / rug pull checker for new Solana launches, plus BNB (four.meme), Base, Ethereum, Arbitrum via chain=. 0-100 danger score and plain warning reasons. ${perCall(RUG_PRICE)} 1 free full report/agent/day (${agentFreeCap()}/day total).`,
      mimeType: "application/json",
      serviceName: "RugRadar: Solana Rug Check & Token Safety Score",
      tags: ["rug check", "rug pull checker", "solana token safety", "new launch rug check", "honeypot check"],
      iconUrl: RUG_ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", chain: "solana" },
          inputSchema: {
            properties: {
              token: { type: "string", minLength: 32, maxLength: 44, description: "Solana SPL mint address (incl. new launches) or EVM token contract (0x...) on base/bnb/ethereum/arbitrum" },
              mint: { type: "string", minLength: 32, maxLength: 44, description: "Alias for token (same value); either token or mint is accepted" },
              chain: { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"], description: "default solana for Solana mints; 0x addresses auto-detect the EVM chain (fallback base)" },
            },
            required: ["token"],
          },
          output: {
            example: {
              product: "RugRadar", chain: "solana", token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
              riskScore: 40, riskLevel: "medium", confidence: "high",
              verdict: "Mint authority is still active: more tokens can be created.",
              buyerSummary: "Mint authority is still active: more tokens can be created.",
              signalCount: 48,
              reasons: ["Mint authority is still active: more tokens can be created.", "Freeze authority is still active."],
              buyer: { canSell: true, sellImpactPct: 0.4 },
            },
            schema: {
              properties: {
                product: { type: "string" }, chain: { type: "string" }, token: { type: "string" },
                riskScore: { type: "integer", minimum: 0, maximum: 100 }, riskLevel: { type: "string", enum: ["low", "medium", "high"] },
                confidence: { type: "string" }, verdict: { type: "string" }, buyerSummary: { type: "string" },
                signalCount: { type: "integer" }, reasons: { type: "array", items: { type: "string" } },
                buyer: { type: ["object", "null"] }, checks: { type: "array", items: { type: "object" } },
                facts: { type: "object" },
              },
              required: ["riskScore", "riskLevel", "reasons", "buyerSummary"],
            },
          },
        }),
      },
    },
    "GET /token-safety": {
      accepts: accept(RUG_PRICE, RUG_PAY_TO_SVM, RUG_PAY_TO_EVM),
      description:
        // Oct 18: agent-job-first wording for the "token safety" / "is this token safe" / "token risk score" searches, where this
        // route was missing from Bazaar's top 20 (rug-check already ranks #1 for rug queries). Oct 19: "Solana token safety" back
        // in the name/description/tags (dropping it lost that search, #7 -> out of top 20).
        `Token danger-warning check for agents: mint/freeze authority, concentrated supply, unlocked liquidity, live sell test. Score 0-100 with plain warning reasons. Warnings only — never a buy signal. Solana (new launches) default; Base/BNB/Ethereum/Arbitrum via chain=. ${perCall(RUG_PRICE)} 1 free full report/agent/day (${agentFreeCap()}/day total).`,
      mimeType: "application/json",
      serviceName: "RugRadar Token Danger Warnings (Solana + EVM)",
      tags: ["token safety", "token danger warnings", "solana token safety", "token risk score", "memecoin safety", "token security scan"],
      iconUrl: RUG_ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", chain: "solana" },
          inputSchema: {
            properties: {
              token: { type: "string", minLength: 32, maxLength: 44, description: "Solana SPL mint address (incl. new launches) or EVM token contract (0x...) on base/bnb/ethereum/arbitrum" },
              mint: { type: "string", minLength: 32, maxLength: 44, description: "Alias for token (same value); either token or mint is accepted" },
              chain: { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"], description: "default solana for Solana mints; 0x addresses auto-detect the EVM chain (fallback base)" },
            },
            required: ["token"],
          },
          output: {
            example: {
              product: "RugRadar", chain: "solana", token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
              riskScore: 40, riskLevel: "medium", confidence: "high",
              verdict: "Mint authority is still active: more tokens can be created.",
              buyerSummary: "Mint authority is still active: more tokens can be created.",
              signalCount: 48,
              reasons: ["Mint authority is still active: more tokens can be created.", "Freeze authority is still active."],
              buyer: { canSell: true, sellImpactPct: 0.4 },
            },
            schema: {
              properties: {
                product: { type: "string" }, chain: { type: "string" }, token: { type: "string" },
                riskScore: { type: "integer", minimum: 0, maximum: 100 }, riskLevel: { type: "string", enum: ["low", "medium", "high"] },
                confidence: { type: "string" }, verdict: { type: "string" }, buyerSummary: { type: "string" },
                signalCount: { type: "integer" }, reasons: { type: "array", items: { type: "string" } },
                buyer: { type: ["object", "null"] }, checks: { type: "array", items: { type: "object" } },
                facts: { type: "object" },
              },
              required: ["riskScore", "riskLevel", "reasons", "buyerSummary"],
            },
          },
        }),
      },
    },
    "GET /honeypot-check": {
      accepts: accept(RUG_PRICE, RUG_PAY_TO_SVM, RUG_PAY_TO_EVM),
      description:
        `${RUG_EDGE_SHORT} Honeypot check: can I sell this token? Simulated buy/sell and tax (GoPlus) on Base, BNB, Ethereum, Arbitrum; live sell quote plus freeze authority on Solana. 0-100 score. ${perCall(RUG_PRICE)} 1 free full report/agent/day (${agentFreeCap()}/day total).`,
      mimeType: "application/json",
      serviceName: "Honeypot Check (RugRadar)",
      tags: ["honeypot check", "honeypot", "can i sell this token", "bsc honeypot check", "honeypot detector"],
      iconUrl: RUG_ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", chain: "solana" },
          inputSchema: {
            properties: {
              token: { type: "string", minLength: 32, maxLength: 44, description: "Solana SPL mint address (incl. new launches) or EVM token contract (0x...) on base/bnb/ethereum/arbitrum" },
              mint: { type: "string", minLength: 32, maxLength: 44, description: "Alias for token (same value); either token or mint is accepted" },
              chain: { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"], description: "default solana for Solana mints; 0x addresses auto-detect the EVM chain (fallback base)" },
            },
            required: ["token"],
          },
          output: {
            example: {
              product: "RugRadar", chain: "solana", token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
              riskScore: 40, riskLevel: "medium", confidence: "high",
              verdict: "Mint authority is still active: more tokens can be created.",
              buyerSummary: "Mint authority is still active: more tokens can be created.",
              signalCount: 48,
              reasons: ["Mint authority is still active: more tokens can be created.", "Freeze authority is still active."],
              buyer: { canSell: true, sellImpactPct: 0.4 },
            },
            schema: {
              properties: {
                product: { type: "string" }, chain: { type: "string" }, token: { type: "string" },
                riskScore: { type: "integer", minimum: 0, maximum: 100 }, riskLevel: { type: "string", enum: ["low", "medium", "high"] },
                confidence: { type: "string" }, verdict: { type: "string" }, buyerSummary: { type: "string" },
                signalCount: { type: "integer" }, reasons: { type: "array", items: { type: "string" } },
                buyer: { type: ["object", "null"] }, checks: { type: "array", items: { type: "object" } },
                facts: { type: "object" },
              },
              required: ["riskScore", "riskLevel", "reasons", "buyerSummary"],
            },
          },
        }),
      },
    },
    "GET /rug-check/batch": batchRoute(false),
    "POST /rug-check/batch": batchRoute(true),
    "GET /watch": {
      accepts: NETWORKS.map((network) => ({
        scheme: "exact",
        price: (ctx: any) => `$${WATCH_PLANS[planOf(ctx?.adapter?.getQueryParam?.("hours") ?? "24") ?? "24"].priceUsd}`,
        network,
        payTo: NETWORK_INFO[network]!.family === "svm" ? RUG_PAY_TO_SVM : RUG_PAY_TO_EVM,
        maxTimeoutSeconds: 300,
      })),
      description: `RugRadar Watch + Alert: watch one Solana token (including launchpad tokens) for 24h ($0.05) or 48h ($0.10). Re-checked about every 10 min; signed webhook alert when the dev sells, liquidity drops 30%+, mint/freeze authority appears, risk score jumps 20+ points, or it can't be sold.`,
      mimeType: "application/json",
      serviceName: "RugRadar Watch + Alert (token rug alerts)",
      tags: ["rug alert", "token watch", "launchpad token alert", "dev sell alert", "liquidity alert"],
      iconUrl: RUG_ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", hours: "24", webhook: "https://example.com/rugradar-hook" },
          inputSchema: {
            properties: {
              token: { type: "string", minLength: 32, maxLength: 44, description: "Solana mint address" },
              hours: { type: "string", enum: ["24", "48"], description: "24 ($0.05) or 48 ($0.10); default 24" },
              webhook: { type: "string", description: "https URL that receives signed JSON POST alerts" },
            },
            required: ["token", "webhook"],
          },
          output: {
            example: { watchId: "w_example", token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", status: "active", hours: 24, expiresAt: "2026-10-20T00:00:00.000Z", secret: "whsec_returned_once", checkEveryMin: 10 },
            schema: { properties: { watchId: { type: "string" }, status: { type: "string" }, hours: { type: "integer" }, expiresAt: { type: "string" }, secret: { type: "string" } }, required: ["watchId", "secret", "expiresAt"] },
          },
        }),
      },
    },
    "GET /credits/buy": {
      accepts: NETWORKS.map((network) => ({
        scheme: "exact",
        price: (ctx: any) => { const n = Math.floor(Number(ctx?.adapter?.getQueryParam?.("credits") ?? 1)); return `$${((Number.isFinite(n) && n >= 1 && n <= 1000 ? n : 1) * Number(usd(RUG_PRICE))).toFixed(2)}`; },
        network,
        payTo: NETWORK_INFO[network]!.family === "svm" ? RUG_PAY_TO_SVM : RUG_PAY_TO_EVM,
        maxTimeoutSeconds: 300,
      })),
      description:
        `${RUG_EDGE_SHORT} RugRadar prepaid credits: buy 1-1000 rug check / honeypot check credits at ${usd(RUG_PRICE)} USDC each (?credits=N). Returns a secret key once; send it as X-RugRadar-Key to skip the x402 step (~1.8x faster, measured). Balance: /credits/balance.`,
      mimeType: "application/json",
      serviceName: "RugRadar Credits (prepaid rug checks)",
      tags: ["rugradar credits", "prepaid api credits", "rug check api key", "bulk rug check", "honeypot check credits"],
      iconUrl: RUG_ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { credits: "100" },
          inputSchema: { properties: { credits: { type: "string", pattern: "^[0-9]{1,4}$", description: "number of credits, 1-1000 (default 1)" } }, required: [] },
          output: {
            example: { product: "RugRadar", key: "rr_example_secret_returned_once", credits: 100, priceUsd: 1, use: "send header X-RugRadar-Key: <key>", balance: `${PUBLIC_URL}/credits/balance` },
            schema: { properties: { product: { type: "string" }, key: { type: "string" }, credits: { type: "integer" }, priceUsd: { type: "number" }, use: { type: "string" }, balance: { type: "string" } }, required: ["key", "credits"] },
          },
        }),
      },
    },
    "GET /balance": {
      accepts: accept(BALANCE_PRICE),
      description:
        `Wallet balance and token balances (ERC20 balance, SPL): token balances and USD portfolio value for any wallet, read live onchain. EVM (Ethereum, Base, Arbitrum, Polygon in one call; ENS names work) or Solana (SOL + SPL tokens). Use to check a wallet before paying, trading or airdrops. Pass address, optional chain and tokens. Returns per-chain native + ERC-20/SPL balances, prices and total USD. ${perCall(BALANCE_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Wallet & Token Balances (ERC20, SPL)",
      tags: ["wallet balance", "erc20 balance", "token balances", "portfolio value", "solana wallet"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { address: "vitalik.eth" },
          inputSchema: {
            properties: {
              address: { type: "string", minLength: 3, maxLength: 64, description: "0x EVM address, ENS name (name.eth) or Solana address" },
              chain: { type: "string", enum: ["all", "ethereum", "base", "arbitrum", "polygon", "solana"], description: "EVM: one chain or all (default). Solana addresses are detected automatically" },
              tokens: { type: "string", description: "Optional extra token contracts (EVM, single chain) or SPL mints, comma-separated, max 20" },
            },
            required: ["address"],
          },
          output: {
            example: balanceExample,
            schema: {
              properties: {
                address: { type: "string" },
                ens: { type: "string" },
                chains: { type: "array", items: { type: "object", properties: { chain: { type: "string" }, native: { type: "object" }, tokens: { type: "array", items: { type: "object" } }, totalUsd: { type: "number" } } } },
                totalUsd: { type: "number" },
                generatedAt: { type: "string" },
              },
              required: ["address", "chains", "totalUsd"],
            },
          },
        }),
      },
    },
    "GET /tx": {
      accepts: accept(TX_PRICE),
      description:
        `Transaction receipt and tx status decoder: status, receipt and decoded token transfers for any tx hash or Solana signature, read onchain. EVM (auto-detects Ethereum, Base, Arbitrum, Polygon): success/reverted, block time, confirmations, from/to, method, fee in USD, every ERC-20/NFT transfer; flags x402 USDC payments. Solana: status, fee, SOL + token balance changes. Use to verify a payment landed. ${perCall(TX_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Transaction Receipt & Tx Status Decoder",
      tags: ["transaction receipt", "decode transaction", "tx status", "verify payment", "token transfers"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { hash: "0xa565aff51f0109d9a9c9028faa45338b3ebab49543fc25457e82326664ca8c52" },
          inputSchema: {
            properties: {
              hash: { type: "string", minLength: 64, maxLength: 90, description: "0x tx hash (EVM) or base58 transaction signature (Solana)" },
              chain: { type: "string", enum: ["ethereum", "base", "arbitrum", "polygon", "solana"], description: "Optional; EVM hashes are searched on all four chains when omitted" },
            },
            required: ["hash"],
          },
          output: {
            example: txExample,
            schema: {
              properties: {
                chain: { type: "string" },
                status: { type: "string", enum: ["success", "reverted", "failed", "pending"] },
                timestamp: { type: ["string", "null"] },
                from: { type: "string" },
                to: { type: ["string", "null"] },
                method: { type: "object" },
                fee: { type: "object" },
                tokenTransfers: { type: "array", items: { type: "object" } },
                tokenChanges: { type: "array", items: { type: "object" } },
                explorer: { type: "string" },
              },
              required: ["chain", "status", "explorer"],
            },
          },
        }),
      },
    },
    "GET /gas": {
      accepts: accept(GAS_PRICE),
      description:
        `Gas price: live gas fees for Ethereum, Base, Arbitrum, Polygon and Solana in one call. Use before sending a transaction to pick a fee or the cheapest chain. Returns base fee, slow/standard/fast priority fees, max fee, congestion, and the USD cost of a transfer, an ERC-20 transfer and a swap per chain, plus Solana priority fees. Optional chain. ${perCall(GAS_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Gas Price",
      tags: ["gas price", "gas fees", "ethereum gas", "estimate gas", "solana priority fee"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { chain: "all" },
          inputSchema: {
            properties: { chain: { type: "string", enum: ["all", "ethereum", "base", "arbitrum", "polygon", "solana"], description: "One chain or all (default)" } },
          },
          output: {
            example: gasExample,
            schema: {
              properties: {
                chains: { type: "array", items: { type: "object", properties: { chain: { type: "string" }, baseFeeGwei: { type: "number" }, priorityFeeGwei: { type: "object" }, costStandard: { type: "object" } } } },
                cheapestEvmForErc20Transfer: { type: ["string", "null"] },
                generatedAt: { type: "string" },
              },
              required: ["chains"],
            },
          },
        }),
      },
    },
    "GET /token": {
      accepts: accept(TOKEN_META_PRICE),
      description:
        `Token metadata: name, symbol, decimals, total supply and chain for any ERC-20 or Solana mint, read from public RPC (Ethereum, Base, Arbitrum, Polygon, Solana). Pass token (ETH, USDC, JUP, or a contract/mint). Works even when /price has no deep pool. Optional chain=. ${perCall(TOKEN_META_PRICE)}`,
      mimeType: "application/json",
      serviceName: "Token Metadata",
      tags: ["token metadata", "token decimals", "token supply", "erc-20 metadata", "spl token info"],
      iconUrl: ICON_URL,
      extensions: {
        ...declareDiscoveryExtension({
          input: { token: "USDC" },
          inputSchema: {
            properties: {
              token: { type: "string", minLength: 1, maxLength: 44, description: "Symbol (ETH, USDC, JUP, BONK, …), 0x ERC-20 address, or Solana mint" },
              chain: { type: "string", enum: ["ethereum", "base", "arbitrum", "polygon", "solana"], description: "Optional; auto-detected for addresses. Symbols use their default chain." },
            },
            required: ["token"],
          },
          output: {
            example: tokenExample,
            schema: {
              properties: {
                token: { type: "object", properties: { name: { type: ["string", "null"] }, symbol: { type: ["string", "null"] }, address: { type: ["string", "null"] }, mint: { type: ["string", "null"] }, decimals: { type: "integer" }, chain: { type: "string" }, kind: { type: "string", enum: ["erc20", "spl", "native"] } }, required: ["decimals", "chain", "kind"] },
                totalSupply: { type: ["number", "null"], description: "On-chain total supply for this chain; null for native coins" },
                totalSupplyRaw: { type: ["string", "null"] },
                explorer: { type: "string" },
                method: { type: "string" },
                supplyNote: { type: "string" },
                alsoDeployedOn: { type: "array", items: { type: "string" } },
                note: { type: "string" },
                generatedAt: { type: "string" },
              },
              required: ["token", "totalSupply", "explorer", "generatedAt"],
            },
          },
        }),
      },
    },
  };
  for (const [k, r] of Object.entries(routes)) if (r.description.length > 500) console.warn(`description too long (${r.description.length}) for ${k}`);

  // Facilitators: CDP first so it wins every network it supports (Bazaar indexing);
  // PayAI picks up the rest (Avalanche, Sei). First facilitator listing a network wins.
  const needPayai = NETWORKS.some((n) => NETWORK_INFO[n]!.facilitator === "payai");
  // The SDK's getSupported only retries on HTTP 429; a cold-start network blip ("TypeError: fetch failed") made
  // initialize() skip CDP entirely, so PayAI silently took over Base/Polygon/Arbitrum/Solana (no CDP Bazaar credit).
  // Retry network errors with backoff (~31s worst case) and say which facilitator failed.
  const supportedStatus: Record<string, "ok" | "failed"> = {};
  const withSupportedRetry = <T extends { getSupported: () => Promise<any> }>(name: string, client: T): T => {
    const orig = client.getSupported.bind(client);
    client.getSupported = async () => {
      let last: unknown;
      for (let attempt = 1; attempt <= 6; attempt++) {
        try {
          const r = await orig();
          if (attempt > 1) console.log(`[facilitator] ${name} /supported ok on attempt ${attempt}`);
          supportedStatus[name] = "ok";
          return r;
        } catch (e: any) {
          last = e;
          const why = e?.cause?.code || e?.cause?.message || "";
          console.warn(`[facilitator] ${name} /supported attempt ${attempt}/6 failed: ${e}${why ? ` (${why})` : ""}`);
          if (attempt < 6) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
        }
      }
      supportedStatus[name] = "failed";
      throw last;
    };
    return client;
  };
  const facilitators = [
    withSupportedRetry("cdp", createCdpFacilitatorClient({ apiKeyId: process.env.CDP_API_KEY_ID, apiKeySecret: process.env.CDP_API_KEY_SECRET })),
    ...(needPayai ? [withSupportedRetry("payai", new HTTPFacilitatorClient({ url: PAYAI_FACILITATOR_URL }))] : []),
  ];
  const resourceServer = new x402ResourceServer(facilitators);
  for (const scheme of getCdpDefaultSchemes()) resourceServer.register(scheme.network as any, scheme.server as any);
  for (const ext of getCdpExtensionRegistrations()) resourceServer.registerExtension(ext as any);
  const hasEvm = NETWORKS.some((n) => NETWORK_INFO[n]!.family === "evm");
  // Builder code only when Base is offered: it attributes Base settlements (extensions are per route, not per network,
  // same as the CDP SDK's own server, which adds it to every route with an EVM option; other facilitators ignore it).
  const builderCode = BUILDER_CODE_EXT && NETWORKS.includes("eip155:8453") ? { [BUILDER_CODE]: BUILDER_CODE_EXT } : {};
  // Unpaid API calls used to get an empty {} body; agents that read the body (not the header) saw nothing.
  // Now: what the tool returns, the price, how to pay, and a real sample output, so a look can become a buy.
  // The PAYMENT-REQUIRED header stays the canonical x402 v2 challenge (no x402Version/accepts in the body,
  // so v1-style parsers never mistake this for a challenge). Browsers still get the paywall HTML.
  const unpaidBodyFor = (k: string, r: any) => {
    const path = k.split(" ")[1] as PaidPath;
    const info = r.extensions?.bazaar?.info ?? {};
    const base = {
      error: "payment_required",
      tool: r.serviceName,
      priceUsd: Number(usd(PAID[path])),
      whatYouGet: r.description,
      charged: "Only when the call succeeds (HTTP 2xx). Failed calls are free.",
      howToPay: `x402 v2: decode the base64 JSON in this response's PAYMENT-REQUIRED header (one accepts entry per network: ${NETWORK_NAMES.join(", ")}; USDC), sign with any x402 client (e.g. @x402/fetch wrapFetchWithPayment), then retry the same request with the PAYMENT-SIGNATURE header.`,
      ...(path === "/rug-check/batch" ? { priceNote: `${RUG_PRICE} per unique token (1-${BATCH_MAX} tokens); the PAYMENT-REQUIRED header carries the exact total for the tokens you sent.` } : {}),
      exampleInput: info.input?.queryParams ?? info.input?.body ?? null,
      exampleOutput: info.output?.example ?? null,
      ...(RUG_PATHS.has(path) ? { credits: creditTip(), creditKey: `Repeat use: buy credits once (${PUBLIC_URL}/credits/buy?credits=10, paid via x402) to get a key, then send header X-RugRadar-Key: <key> on each call instead of paying per request.` } : {}),
      more: { examples: `${PUBLIC_URL}/examples`, llms: `${PUBLIC_URL}/llms.txt`, openapi: `${PUBLIC_URL}/openapi.json` },
    };
    return (ctx?: any) => {
      const token = SEE_ALSO_PATHS.has(path) ? tokenFromQuery(path, (name) => queryFromUnpaidContext(ctx, name)) : "";
      return { contentType: "application/json", body: { ...base, ...(SEE_ALSO_PATHS.has(path) ? { see_also: seeAlsoLine(token) } : {}) } };
    };
  };
  const settleFailedBody = (_ctx: unknown, f: { errorReason?: string; errorMessage?: string }) => ({
    contentType: "application/json",
    body: {
      error: "settlement_failed",
      charged: false,
      reason: f?.errorReason ?? "unknown",
      ...(f?.errorMessage ? { detail: String(f.errorMessage).slice(0, 200) } : {}),
      next: "You were not charged. Retry with a fresh payment signature; if it keeps failing, try another listed network.",
    },
  });
  const resolvedRoutes = Object.fromEntries(
    Object.entries(routes).map(([k, r]) => {
      const path = k.split(" ")[1] ?? "";
      const paywall = POINTER_PATHS.has(path)
        ? { customPaywallHtml: pointerPaywallHtml((r as any).serviceName ?? (r as any).description ?? k, path === "/watch" ? "$0.05 (24h) / $0.10 (48h)" : PAID[path as PaidPath]) }
        : {};
      return [k, {
        ...r,
        description: capDescription(k, (r as { description?: string }).description),
        unpaidResponseBody: unpaidBodyFor(k, r),
        settlementFailedResponseBody: settleFailedBody,
        ...paywall,
        extensions: { ...builderCode, ...r.extensions }, // CDP gas-sponsoring extensions (eip2612/erc20Approval) dropped: their 402 entries started failing validation ("missing required info") on every paid route; USDC EIP-3009 payments do not need them
      }];
    }),
  );
  const server = new x402HTTPResourceServer(resourceServer, resolvedRoutes as any);
  await server.initialize(); // fetches /supported from each facilitator and fails fast on an unsupported network
  if (supportedStatus.cdp === "failed")
    console.error("[facilitator] CDP /supported failed after 6 tries: CDP networks now settle via PayAI (no CDP Bazaar credit) until the next restart");
  const payToAddr = PAY_TO_EVM;
  const payToSolana = NETWORKS.some((n) => NETWORK_INFO[n]!.family === "svm") ? PAY_TO_SVM : null;
  // Oct 18: the boot freeze (7.4 s blocked loop right at listen, 0.1 CPU) was @x402/express validating every route's Bazaar
  // schema synchronously, building a fresh Ajv (meta-schema compile) per route in one go. We register the Bazaar extension
  // ourselves, hand the middleware a view whose `routes` has no Bazaar entries (so it skips that loop), and run the same
  // validation one route at a time with yields, 2 minutes after boot. Payment handling is unchanged (same server object).
  if (!resourceServer.hasExtension("bazaar")) resourceServer.registerExtension(bazaarResourceServerExtension as any);
  const mwView = new Proxy(server as any, { get: (t, k) => { if (k === "routes") return {}; const v = Reflect.get(t, k, t); return typeof v === "function" ? v.bind(t) : v; } });
  // Dec 7: copy x402Version + accepts from the PAYMENT-REQUIRED header into the 402 JSON body (header unchanged).
  // Dec 11: repeat unpaid probes (same IP+UA+route) get a slim but still payable challenge; floods get a tiny 429. First looks and payers are untouched.
  app.use(probeLimiter({
    openapi: `${PUBLIC_URL}/openapi.json`,
    isPaidPath: (p) => p in PAID,
    exempt: (req) => classify(req.method, String(req.header("user-agent") ?? "")).agent === "cdp-bazaar",
    fullPerRoute: Number(process.env.PROBE_FULL_PER_ROUTE ?? 2),
    maxPerClient: Number(process.env.PROBE_MAX_PER_HOUR ?? 60),
  }).middleware);
  app.use(challengeBodyMiddleware);
  app.use(paymentMiddlewareFromHTTPServer(mwView));
  setTimeout(() => {
    void track("bazaar route validation", async () => {
      for (const [pattern, cfg] of Object.entries(resolvedRoutes as Record<string, any>)) { validateBazaarRouteExtensions({ [pattern]: cfg } as any); await new Promise((r) => setImmediate(r)); }
    }).catch(() => {});
  }, Number(process.env.BAZAAR_VALIDATE_DELAY_MS ?? 120_000)).unref?.();

  // ---------- free discovery surface ----------
  const catalog = () =>
    leadWithDangerPaths(Object.keys(PAID) as PaidPath[]).map((p) => {
      const r = (routes as any)[`GET ${p}`];
      return {
        method: "GET",
        path: p,
        url: `${PUBLIC_URL}${p}`,
        price: PAID[p],
        priceUsd: parsePriceUsd(PAID[p]),
        ...(p === "/watch" ? { prices: { "hours=24": "$0.05", "hours=48": "$0.10" }, priceNote: "24h watch $0.05, 48h watch $0.10 (hours=24|48)" } : {}),
        ...(p === "/rug-check/batch" ? { priceNote: `${RUG_PRICE} per unique token, 1-${BATCH_MAX} tokens per call (also POST with a JSON tokens array); total = tokens x ${RUG_PRICE}` } : {}),
        ...(p === "/credits/buy" ? { priceNote: `${RUG_PRICE} per credit; total = credits x ${RUG_PRICE}` } : {}),
        network: NETWORKS[0],
        networks: NETWORKS,
        asset: "USDC",
        description: r.description,
        tags: r.tags,
        exampleInput: r.extensions.bazaar.info.input.queryParams,
      };
    });

  app.get("/health", (_req, res) => { res.set("Cache-Control", "no-store").json({ ok: true }); }); // tiny: keep-awake pingers cap response size
  app.get("/health/full", (_req, res) => {
    res.json({
      ok: true,
      jupiter: { ...jupStat, gate: jupGateStat },
      env: X402_ENV,
      networks: NETWORKS,
      prices: PAID,
      price: REPORT_PRICE,
      dailySpendCapUsd: DAILY_SPEND_CAP_USD,
      settledTodayUsd: sumSettledTodayUsd(),
      spentTodayUsd: sumSettledTodayUsd(),
      circuitOpen: circuitOpen(),
      sinceStart: { startedAt, ...counters },
      payToEvmAddress: payToAddr,
      payToSolanaAddress: payToSolana,
      facilitators: Object.fromEntries(NETWORKS.map((n) => [n, NETWORK_INFO[n]!.facilitator])),
      news: newsStatus(),
      traffic: { ...trafficStats(Object.keys(PAID), false), full: `${PUBLIC_URL}/stats` },
      memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    });
  });

  // Free: one real example response per paid route (same data as the Bazaar output examples), so agents
  // and people can see exactly what they get before paying.
  app.get("/examples", (_req, res) => {
    const r = routes as any;
    res.set("Cache-Control", "public, max-age=3600").json({
      service: SERVICE_NAME,
      note: "Real responses captured Oct 6-9, 2026 for exactly the input shown (values change; long text and arrays trimmed so the 402 header stays small). Call any route without payment to get its 402 challenge.",
      examples: Object.keys(r).filter((k) => k.startsWith("GET ")).map((k) => ({
        route: k,
        url: `${PUBLIC_URL}${k.split(" ")[1]}`,
        priceUsd: Number(usd(PAID[k.split(" ")[1] as PaidPath])),
        serviceName: r[k].serviceName,
        input: r[k].extensions.bazaar.info.input.queryParams ?? r[k].extensions.bazaar.info.input.body ?? null,
        output: r[k].extensions.bazaar.info.output.example,
      })),
    });
  });

  app.get("/a/:id", (req, res) => {
    const a = getAnswer(String(req.params.id));
    const json = req.query.format === "json" || req.accepts(["html", "json"]) === "json";
    res.set("Cache-Control", "public, max-age=300").vary("Accept");
    if (!a) {
      const msg = "Answer not found. Permalinks are kept in memory and reset when the server restarts or redeploys.";
      res.status(404);
      if (json) res.json({ error: "not_found", message: msg });
      else res.type("html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><p style="font:17px system-ui;max-width:640px;margin:40px auto;padding:0 16px">${msg} <a href="${PUBLIC_URL}/">${SERVICE_NAME}</a></p>`);
      return;
    }
    if (json) res.json(a);
    else res.type("html").send(answerHtml(a, `${PUBLIC_URL}/llms.txt`, "Research Brief with Citations"));
  });

  app.get("/stats", (req, res) => {
    const data = { service: SERVICE_NAME, generatedAt: new Date().toISOString(), ...trafficStats(Object.keys(PAID), true), rugradar: rugradarStats(), agentFree: agentFreeStats(), sales: salesStats() };
    res.set("Cache-Control", "no-store").vary("Accept");
    const wantsHtml = req.query.view === "simple" || (req.query.format !== "json" && req.accepts(["json", "html"]) === "html");
    if (wantsHtml) res.type("html").send(statsHtml(data as Parameters<typeof statsHtml>[0], Object.keys(PAID)));
    else res.json(data);
  });
  // Slim paid-counter feed for the box health monitor (avoids downloading the full /stats dump every 5 min).
  // Private, owner-only: paid RugRadar checks (payer, token, time) for the paper caller-wallet tracker. Never public.
  app.get(OWNER_CHECKS_PATH, ownerChecksHandler(PAYMENTS_LOG, () => walletHistory.all()));
  app.get("/stats/payments", (_req, res) => {
    res.set("Cache-Control", "no-store").json(paymentsSnapshot(Object.keys(PAID)));
  });

  app.get("/", (req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    if ((req.headers.accept ?? "").includes("text/html")) {
      res.type("text/plain").send(llmsTxt());
      return;
    }
    res.json({ name: SERVICE_NAME, description: `RugRadar danger-warning checks ($0.01: /rug-check, /token-safety, /honeypot-check) plus pay-per-call research and onchain data tools for AI agents over x402 (${ON_NETWORKS}).`, docs: `${PUBLIC_URL}/llms.txt`, openapi: `${PUBLIC_URL}/openapi.json`, resources: catalog() });
  });

  const llmsTxt = () =>
    [
      `# ${DISPLAY_TITLE}`,
      "",
      `> Pay-per-call research and token-safety tools for autonomous AI agents. No API key, no signup: pay per request in ${ON_NETWORKS}`,
      `> (${NETWORKS.join(", ")}) with the x402 protocol (HTTP 402 + PAYMENT-REQUIRED / PAYMENT-SIGNATURE headers; CDP facilitator, PayAI for Avalanche/Sei).`,
      `> Pay to: ${payToAddr} (EVM chains)${payToSolana ? `, ${payToSolana} (Solana)` : ""}. ${ERRORS_DOC}`,
      "",
      "## RugRadar danger checks (start here for a token address)",
      `- GET ${PUBLIC_URL}/rug-check?token=<mint|0x>  (${RUG_PRICE}) — 0-100 danger-warning report on Solana, Base, BNB, Ethereum and Arbitrum (chain=; 0x addresses auto-detect). Flags mint/freeze authority, concentrated supply, unlocked liquidity, live can-you-sell, taxes/fees. Alias: mint=. Warnings only — never a buy signal. Failed calls free. Free: ${AGENT_FREE_TEXT}`,
      `- GET ${PUBLIC_URL}/token-safety?token=<mint|0x>  (${RUG_PRICE}) — same engine as /rug-check (same price, same daily free report; not an extra free call). Optional chain=.`,
      `- GET ${PUBLIC_URL}/honeypot-check?token=<mint|0x>  (${RUG_PRICE}) — sellability / honeypot check: simulated buy/sell + tax on EVM; live sell quote + freeze authority on Solana. Optional chain=. Same daily free report (shared, not per route).`,
      `- POST ${PUBLIC_URL}/rug-check/batch  body {"tokens":["<mint|0x>", ...]}  (${RUG_PRICE} per unique token, 1-${BATCH_MAX} tokens; also GET ?tokens=a,b,c) — danger-check several tokens in one call: score, level, plain warnings and can-you-sell per token (optional chain= or per-token {token,chain}). All or nothing: if any token cannot be checked the call is not charged and finished results still come back. Credit key: 1 credit per token. MCP: rug_check_batch.`,
      `- MCP (streamable HTTP): ${PUBLIC_URL}/mcp — rug_check and honeypot_check (${RUG_PRICE} each), rug_check_batch (${RUG_PRICE} per token), token_price (${TOKEN_PRICE}, or ${PRICE_CREDITS} credit with a credit key), watch_token ($0.05/24h, $0.10/48h), list_watches and cancel_watch (free with a credit key). HTTP-only (not in MCP): /token-safety and the research tools below. Agent guide: ${PUBLIC_URL}/agents.md (same as /skill.md).`,
      `- GET ${PUBLIC_URL}/credits/buy?credits=N  (${RUG_PRICE} each) — prepaid credits (1-1000); send X-RugRadar-Key to skip x402. Balance: /credits/balance.`,
      `- GET ${PUBLIC_URL}/watch?token=<solana mint>&hours=24|48&webhook=<https url>  ($0.05 for 24h, $0.10 for 48h) — re-checked ~every 10 min; HMAC-signed webhook (X-RugRadar-Signature) when mint/freeze authority appears, liquidity drops 30%+, or it can't be sold. Credit keys: POST /rugradar/watch with X-RugRadar-Key (5 / 10 credits).`,
      `Discover: ${PUBLIC_URL}/openapi.json (canonical for AgentCash / x402scan), ${PUBLIC_URL}/llms.txt, ${PUBLIC_URL}/.well-known/x402 (legacy). After this origin is live: npx agentcash@latest add ${PUBLIC_URL}`,
      "",
      "## Other paid endpoints",
      `- GET ${PUBLIC_URL}/report?q=<question or topic>  (${REPORT_PRICE}) — research brief with citations: ask a question, get a short cited answer in one call. Returns a 1-3 sentence answer, key points tied to source ids, the sources used (typically 1-5; title, URL, publisher, date, supporting quote), confidence with reason, Wikipedia summary card, free permalink and suggested follow-up calls. Sources: Wikipedia first, plus Stack Overflow, GitHub READMEs, Crossref papers, DuckDuckGo instant answers, official docs, HN-linked articles, and top web pages for practical questions Wikipedia doesn't cover (e.g. best time to visit Japan), when they match (off-topic sources dropped). Optional depth=quick|standard, lang=en. No sources found -> 422 (not charged).`,
      `- GET ${PUBLIC_URL}/read?url=<https url>  (${READ_PRICE}) — web page to clean LLM-ready markdown with title, description, publish date, headings, links. Optional maxChars (default 20000).`,
      `- GET ${PUBLIC_URL}/check?url=<https x402 endpoint>  (${CHECK_PRICE}) — x402 endpoint check + Bazaar listing audit: one unpaid probe, score, grade, prioritized fixes, Coinbase validator verdict, live Bazaar listing (30-day calls/payers, stale metadata) and search rank for its own name and tags. Optional method=GET|POST.`,
      `- GET ${PUBLIC_URL}/news?q=<keywords>  (${NEWS_PRICE}) — news search: recent headlines (outlet, link, publish time, match score) from the GDELT global news index (15-min updates), major publisher feeds and Hacker News. Optional hours=1-168 (default 72), limit=1-25 (default 10). Headlines + links only; use /read for full text.`,
      `- GET|POST ${PUBLIC_URL}/search?q=<query>  (${SEARCH_PRICE}) — web search API / SERP with page text: ranked results (title, url, domain, snippet, published) plus up to 1500 chars of cleaned main text per page, fetched live. Optional n=1-10 (default 5). POST takes JSON {"q": "...", "n": 5}. No API key; failed searches are not charged.`,
      `- GET ${PUBLIC_URL}/price?token=<symbol|address>  (${TOKEN_PRICE}, or ${PRICE_CREDITS} credit with X-RugRadar-Key: buy credits once, then call with your key) — crypto token price read onchain: USD price + 24h change + total supply + FDV from Uniswap v3 pools (ethereum, base, arbitrum, polygon) or Orca/Raydium/PumpSwap (solana): pools, depth, cross-pool spread, confidence, block. Optional chain=. Pools under $25k depth -> 422 (not charged).`,
      `- GET ${PUBLIC_URL}/solana-price?token=<symbol|mint>  (${SOL_PRICE}) — Solana token price by symbol or SPL mint from Orca Whirlpool, Raydium CLMM, PumpSwap and launchpad bonding curves (public RPC): price, pools, depth, spread, confidence, slot. Pools under $5k depth -> 422; under $25k flagged thinLiquidity.`,
      `- GET ${PUBLIC_URL}/balance?address=<0x|name.eth|solana address>  (${BALANCE_PRICE}) — wallet balance: native + major tokens with USD values on ethereum, base, arbitrum, polygon (all in one call) or Solana. Optional chain=, tokens=<comma-separated contracts or mints>.`,
      `- GET ${PUBLIC_URL}/tx?hash=<0x hash|solana signature>  (${TX_PRICE}) — transaction lookup: status, block time, from/to, method, fee in USD, decoded token transfers (EVM chains auto-detected) or SOL/token balance changes (Solana). Optional chain=.`,
      `- GET ${PUBLIC_URL}/gas  (${GAS_PRICE}) — gas price tracker: base fee, slow/standard/fast priority fees, USD cost of a transfer, ERC-20 transfer and swap on ethereum, base, arbitrum, polygon + Solana priority fees. Optional chain=.`,
      `- GET ${PUBLIC_URL}/token?token=<symbol|address|mint>  (${TOKEN_META_PRICE}) — token metadata: name, symbol, decimals, total supply and chain from public RPC (ethereum, base, arbitrum, polygon, solana). No DEX pool required. Optional chain=. Failed calls free.`,
      "## How to pay",
      `1. Call the endpoint without payment -> HTTP 402 with base64 JSON in the PAYMENT-REQUIRED header (x402Version 2, scheme exact; one accepts entry per network: ${NETWORKS.map((n) => `${NETWORK_INFO[n]!.name} USDC ${NETWORK_INFO[n]!.usdc}`).join("; ")}).`,
      "2. Pick one accepts entry. EVM: sign an EIP-3009 USDC authorization for `amount` (atomic units, 6 decimals) to `payTo`. Solana: partially sign a USDC TransferChecked (facilitator is fee payer). Retry with the PAYMENT-SIGNATURE header.",
      "3. Response 200 + JSON body + PAYMENT-RESPONSE header (settlement tx). Any x402 client works: @x402/fetch, @x402/axios, x402 Python, Coinbase Agentic Wallet / CDP MCP.",
      "",
      "## Free",
      `- ${PUBLIC_URL}/examples — one real sample response per paid route`,
      `- ${PUBLIC_URL}/stats — traffic: unpaid 402s, paid calls and unique visitors per route (bots and crawlers split out)`,
      `- ${PUBLIC_URL}/openapi.json — OpenAPI 3.1 with x-payment-info`,
      `- ${PUBLIC_URL}/.well-known/x402 — x402 discovery document`,
      `- ${PUBLIC_URL}/llms.txt — agent-readable usage guide`,
      `- ${PUBLIC_URL}/skill.md and ${PUBLIC_URL}/agents.md — RugRadar install guide for AI agents (same markdown at both paths)`,
      `- ${PUBLIC_URL}/health — status`,
      `- ${PUBLIC_URL}/rugradar — free RugRadar landing page (human UI + free checks); for bots & agents: ${PUBLIC_URL}/rugradar#agents; add the free card to your bot or site: ${PUBLIC_URL}/rugradar#developers`,
      "",
      "## Example",
      `curl -i "${PUBLIC_URL}/rug-check?token=<token-address>"   # 402 challenge for a danger check`,
      `curl -i "${PUBLIC_URL}/report?q=What+is+the+Model+Context+Protocol%3F"   # 402 challenge for a research brief`,
      "",
    ].join("\n");

  app.get("/llms.txt", (_req, res) => res.set("Cache-Control", "public, max-age=3600").type("text/plain").send(llmsTxt()));

  app.get("/robots.txt", (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600").type("text/plain").send(robotsTxt(PUBLIC_URL));
  });

  const ICON_PNG = (() => { try { return fs.readFileSync(path.join(__dirname, "assets", "icon.png")); } catch { return null; } })();
  app.use("/rugradar", express.static(path.join(__dirname, "assets", "rugradar"), { maxAge: "7d", index: false, redirect: false }));
  app.get("/favicon.ico", (_req, res) => res.sendFile(path.join(__dirname, "assets", "rugradar", "favicon.ico"), { maxAge: "7d" }));
  app.get("/favicon.svg", (_req, res) => res.type("image/svg+xml").set("Cache-Control", "public, max-age=604800").send(FAVICON_SVG));
  registerPaper(app);
  // Wallet checkout (Phantom/Solflare credit packs). On (Jimmy confirmed the wallets Oct 18) unless RUGRADAR_WALLET_PAY=0 (kill switch);
  // also needs a durable credit store and a stable order secret. Receiving wallet = RugRadar's existing Solana payTo (RUG_PAY_TO_SVM,
  // USDC to its ATA, SOL direct); RUGRADAR_WALLET_PAY_TO overrides. Free public RPC only.
  const ORDER = orderSecret();
  const walletPay: PayDeps = {
    get enabled() { return process.env.RUGRADAR_WALLET_PAY !== "0" && ORDER.durable && canSell(); },
    recipient: process.env.RUGRADAR_WALLET_PAY_TO?.trim() || RUG_PAY_TO_SVM,
    secret: ORDER.secret, rpc: (m, p) => solRpc(m, p, { timeoutMs: 5000, nullIsMiss: m === "getTransaction" }), solUsd: solUsdPublic,
    issue: (n, refs) => issueKeyOnce(n, refs), isRedeemed: async (r) => { await initCredits(); return isRedeemed(r); },
  };
  registerWalletPay(app, walletPay);
  registerWatchRoutes(app, watchDeps);
  app.get("/watch", watchPaidHandler(watchDeps, decodeB64Json));
  const watchTimer = setInterval(() => { track("watch checks", () => watcher.tick()).catch(() => {}); }, 30_000); watchTimer.unref?.();
  process.once("SIGTERM", () => { watcher.flush().catch(() => {}); recent.flush().catch(() => {}); walletHistory.flush().catch(() => {}); });
  registerRugradarWeb(app, { publicUrl: PUBLIC_URL, port: PORT, priceUsd: usd(RUG_PRICE), batch: { max: BATCH_MAX, call: (args, key) => mcpRugBatch(args, key, { publicUrl: PUBLIC_URL, priceUnit: RUG_PRICE, credits: { spendN, refundN } }) }, speed: CREDIT_GAP_S ? CREDIT_SPEED : null, rugCheck: (t, c) => rugCheck(t, c), paidCheck: (t, c) => paidRugCheck(t, c), spend, refund, recent, balance: creditBalance, wallets: walletHistory, watch: { create: (k, a) => createWithCredits(watchDeps, k, a), config: () => watchConfig(watchDeps), list: (k) => listWatchesForKey(watchDeps, k), cancel: (k, id) => cancelWatchForKey(watchDeps, k, id) }, swap: swapConfig(), researchPrices: { report: REPORT_PRICE, read: READ_PRICE, news: NEWS_PRICE, price: TOKEN_PRICE }, priceKey: priceKeyDeps });
  app.get("/icon.png", (_req, res) => {
    if (!ICON_PNG) return res.redirect(302, "/icon.svg");
    res.type("image/png").set("Cache-Control", "public, max-age=86400").send(ICON_PNG);
  });

  app.get("/icon.svg", (_req, res) => {
    res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0052FF"/><circle cx="28" cy="28" r="13" fill="none" stroke="#fff" stroke-width="5"/><path d="M38 38l12 12" stroke="#fff" stroke-width="6" stroke-linecap="round"/></svg>',
    );
  });

  // x402scan-style discovery doc (compat) + richer legacy JSON
  const wellKnown = () => ({
    version: 1,
    name: SERVICE_NAME,
    title: DISPLAY_TITLE,
    description: `Pay-per-call research and onchain data tools for AI agents: cited research briefs, URL to markdown, news search, token prices (EVM + Solana), token metadata, wallet balances, transaction lookup, gas prices, x402 endpoint checks, RugRadar rug/honeypot/token-safety checks. ${ON_NETWORKS} via x402.`,
    resources: catalog().map((c) => c.url),
    items: catalog(),
    network: NETWORKS[0],
    networks: NETWORKS,
    payTo: payToAddr,
    payToSolana,
    openapi: `${PUBLIC_URL}/openapi.json`,
    llms: `${PUBLIC_URL}/llms.txt`,
    free: ["/health", "/stats", "/stats/payments", "/examples", "/a/<id>", "/llms.txt", "/skill.md", "/agents.md", "/openapi.json", "/.well-known/x402", "/robots.txt", "/rugradar", "/credits/balance"],
  });
  // Agent Charts website proof (public claim value; not a secret)
  app.get("/.well-known/agentcharts.txt", (_req, res) =>
    res.set("Cache-Control", "public, max-age=300").type("text/plain").send(AGENTCHARTS_PROOF_BODY),
  );
  // 402 Index domain verification (public SHA-256 hash of the claim token, not the token itself)
  app.get("/.well-known/402index-verify.txt", (_req, res) =>
    res.type("text/plain").send(process.env.INDEX402_VERIFY_HASH ?? "95632cdce38229948423be81cdaefe38e617bdffe5177f3ff38d3439ff63ee65"),
  );
  app.get("/.well-known/x402", (_req, res) => res.set("Cache-Control", "public, max-age=300").json(wellKnown()));
  app.get("/.well-known/x402.json", (_req, res) => res.set("Cache-Control", "public, max-age=300").json(wellKnown()));

  app.get("/openapi.json", (_req, res) => {
    const qp = (name: string, schema: any, required: boolean, description: string) => ({ name, in: "query", required, description, schema });
    const errs = {
      "400": { description: "Missing or invalid input (not charged)" },
      "402": { description: "Payment required: x402 v2 challenge in PAYMENT-REQUIRED header" },
      "422": { description: "Nothing usable found / target unreachable (not charged)" },
      "503": { description: "Temporarily unavailable (not charged)" },
    };
    const pay = (price: string) => ({
      "x-payment-info": {
        protocols: NETWORKS.map((network) => ({ x402: { version: 2, scheme: "exact", network, asset: NETWORK_INFO[network]!.usdc, payTo: payToFor(network) } })),
        price: { mode: "fixed", currency: "USD", amount: usd(price) },
      },
    });
    const payRug = (price: string) => ({
      "x-payment-info": {
        protocols: NETWORKS.map((network) => ({
          x402: {
            version: 2, scheme: "exact", network, asset: NETWORK_INFO[network]!.usdc,
            payTo: NETWORK_INFO[network]!.family === "svm" ? RUG_PAY_TO_SVM : RUG_PAY_TO_EVM,
          },
        })),
        price: { mode: "fixed", currency: "USD", amount: usd(price) },
      },
    });
    const r = routes as any;
    res.set("Cache-Control", "public, max-age=3600").json({
      openapi: "3.1.0",
      info: {
        title: DISPLAY_TITLE,
        version: "2.0.0",
        description: `RugRadar danger-warning checks ($0.01) and pay-per-call research / onchain data tools for AI agents over x402 (${ON_NETWORKS}). ` + ERRORS_DOC,
        contact: { name: "RugRadar", url: `${PUBLIC_URL}/rugradar` },
        "x-guidance":
          "For a token address, start with GET /rug-check or GET /token-safety ($0.01) for danger warnings (mint/freeze authority, concentrated supply, unlocked liquidity, live can-you-sell) on Solana, Base, BNB, Ethereum and Arbitrum. Use GET /honeypot-check ($0.01) for the sell/honeypot check alone. Params: token (or mint), optional chain. Warnings only — never treat a low score as safe. Call unpaid to get HTTP 402, then retry with PAYMENT-SIGNATURE (or send X-RugRadar-Key). Other tools: /price ($0.005) for a USD price, /watch for alerts, /report /read /news /search for research. Guides: /agents.md and /llms.txt. AgentCash: npx agentcash@latest add <origin>.",
      },
      servers: [{ url: PUBLIC_URL }],
      paths: {
        "/health": { get: { operationId: "health", summary: "Service status (free)", security: [], responses: { "200": { description: "Status JSON" } } } },
        "/llms.txt": { get: { operationId: "llmsTxt", summary: "Agent-readable usage guide (free)", security: [], responses: { "200": { description: "text/plain" } } } },
        "/skill.md": { get: { operationId: "skillMd", summary: "RugRadar install guide for AI agents (free, text/markdown)", security: [], responses: { "200": { description: "text/markdown" } } } },
        "/agents.md": { get: { operationId: "agentsMd", summary: "RugRadar install guide for AI agents (free, same as /skill.md)", security: [], responses: { "200": { description: "text/markdown" } } } },
        "/report": {
          get: {
            operationId: "researchBrief",
            summary: "Research brief with citations: a short cited answer to a question in one call",
            description: r["GET /report"].description,
            tags: ["Research"],
            parameters: [
              qp("q", { type: "string", minLength: 2, maxLength: 300 }, true, "Research question or topic"),
              qp("depth", { type: "string", enum: ["quick", "standard"] }, false, "quick or standard (default)"),
              qp("lang", { type: "string" }, false, "Wikipedia language code (default en)"),
            ],
            ...pay(REPORT_PRICE),
            responses: { "200": { description: "Research brief", content: { "application/json": { schema: r["GET /report"].extensions.bazaar.schema.properties.output.properties.example, example: reportExample } } }, ...errs },
          },
        },
        "/read": {
          get: {
            operationId: "readPage",
            summary: "Web page to clean markdown",
            description: r["GET /read"].description,
            tags: ["Web"],
            parameters: [qp("url", { type: "string", format: "uri" }, true, "Public https URL"), qp("maxChars", { type: "integer", minimum: 1000, maximum: 100000 }, false, "Max markdown chars (default 20000)")],
            ...pay(READ_PRICE),
            responses: { "200": { description: "Page content", content: { "application/json": { schema: r["GET /read"].extensions.bazaar.schema.properties.output.properties.example, example: readExample } } }, ...errs },
          },
        },
        "/check": {
          get: {
            operationId: "checkX402Endpoint",
            summary: "x402 endpoint readiness + Bazaar ranking check",
            description: r["GET /check"].description,
            tags: ["Developer"],
            parameters: [qp("url", { type: "string", format: "uri" }, true, "x402 endpoint URL"), qp("method", { type: "string", enum: ["GET", "POST"] }, false, "Probe method")],
            ...pay(CHECK_PRICE),
            responses: { "200": { description: "Score and fixes", content: { "application/json": { schema: r["GET /check"].extensions.bazaar.schema.properties.output.properties.example, example: checkExample } } }, ...errs },
          },
        },
        "/news": {
          get: {
            operationId: "newsSearch",
            summary: "Recent news headlines on a topic",
            description: r["GET /news"].description,
            tags: ["News"],
            parameters: [
              qp("q", { type: "string", minLength: 2, maxLength: 200 }, true, "Keywords"),
              qp("hours", { type: "integer", minimum: 1, maximum: 168 }, false, "Look-back window in hours (default 72)"),
              qp("limit", { type: "integer", minimum: 1, maximum: 25 }, false, "Max articles (default 10)"),
            ],
            ...pay(NEWS_PRICE),
            responses: { "200": { description: "Headlines", content: { "application/json": { schema: r["GET /news"].extensions.bazaar.schema.properties.output.properties.example, example: newsExample } } }, ...errs },
          },
        },
        "/search": (() => {
          const op = (post: boolean) => ({
            operationId: post ? "webSearchPost" : "webSearch",
            summary: "Web search: ranked results with snippet and cleaned page text",
            description: r["GET /search"].description,
            tags: ["Search"],
            ...(post
              ? { requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { q: { type: "string", minLength: 2, maxLength: 300 }, n: { type: "integer", minimum: 1, maximum: 10 } }, required: ["q"] } } } } }
              : { parameters: [qp("q", { type: "string", minLength: 2, maxLength: 300 }, true, "Search query"), qp("n", { type: "integer", minimum: 1, maximum: 10 }, false, "Number of results (default 5)")] }),
            ...pay(SEARCH_PRICE),
            responses: { "200": { description: "Search results", content: { "application/json": { schema: r["GET /search"].extensions.bazaar.schema.properties.output.properties.example, example: searchExample } } }, ...errs },
          });
          return { get: op(false), post: op(true) };
        })(),
        "/price": {
          get: {
            operationId: "tokenPrice",
            summary: "Token price + 24h change, read onchain (EVM Uniswap v3, Solana DEXs)",
            description: r["GET /price"].description,
            tags: ["Crypto"],
            parameters: [
              qp("token", { type: "string", minLength: 1, maxLength: 44 }, true, "Symbol, ERC-20 address or Solana mint"),
              qp("chain", { type: "string", enum: PRICE_CHAINS }, false, "Chain for an address (default ethereum; mints use solana)"),
            ],
            ...pay(TOKEN_PRICE),
            responses: { "200": { description: "Price with pool evidence", content: { "application/json": { schema: r["GET /price"].extensions.bazaar.schema.properties.output.properties.example, example: priceExample } } }, ...errs },
          },
        },
        "/solana-price": {
          get: {
            operationId: "solanaTokenPrice",
            summary: "Solana token price by symbol or mint (Orca, Raydium, PumpSwap, launchpads)",
            description: r["GET /solana-price"].description,
            tags: ["Crypto"],
            parameters: [qp("token", { type: "string", minLength: 1, maxLength: 44 }, true, "Symbol (SOL, JUP, BONK...) or SPL mint address")],
            ...pay(SOL_PRICE),
            responses: { "200": { description: "Price with pool evidence", content: { "application/json": { schema: r["GET /solana-price"].extensions.bazaar.schema.properties.output.properties.example, example: solPriceExample } } }, ...errs },
          },
        },
        "/balance": {
          get: {
            operationId: "walletBalance",
            summary: "Wallet balances with USD values (EVM chains or Solana)",
            description: r["GET /balance"].description,
            tags: ["Crypto"],
            parameters: [
              qp("address", { type: "string", minLength: 3, maxLength: 64 }, true, "0x address, ENS name or Solana address"),
              qp("chain", { type: "string", enum: ["all", "ethereum", "base", "arbitrum", "polygon", "solana"] }, false, "Default all EVM chains"),
              qp("tokens", { type: "string" }, false, "Extra token contracts or mints, comma-separated (max 20)"),
            ],
            ...pay(BALANCE_PRICE),
            responses: { "200": { description: "Balances", content: { "application/json": { schema: r["GET /balance"].extensions.bazaar.schema.properties.output.properties.example, example: balanceExample } } }, ...errs },
          },
        },
        "/tx": {
          get: {
            operationId: "transactionLookup",
            summary: "Transaction status + decoded token transfers (EVM or Solana)",
            description: r["GET /tx"].description,
            tags: ["Crypto"],
            parameters: [
              qp("hash", { type: "string", minLength: 64, maxLength: 90 }, true, "0x tx hash or Solana signature"),
              qp("chain", { type: "string", enum: ["ethereum", "base", "arbitrum", "polygon", "solana"] }, false, "Optional; auto-detected"),
            ],
            ...pay(TX_PRICE),
            responses: { "200": { description: "Transaction", content: { "application/json": { schema: r["GET /tx"].extensions.bazaar.schema.properties.output.properties.example, example: txExample } } }, ...errs },
          },
        },
        "/gas": {
          get: {
            operationId: "gasPrice",
            summary: "Live gas / priority fees with USD cost per transaction type",
            description: r["GET /gas"].description,
            tags: ["Crypto"],
            parameters: [qp("chain", { type: "string", enum: ["all", "ethereum", "base", "arbitrum", "polygon", "solana"] }, false, "Default all")],
            ...pay(GAS_PRICE),
            responses: { "200": { description: "Fees", content: { "application/json": { schema: r["GET /gas"].extensions.bazaar.schema.properties.output.properties.example, example: gasExample } } }, ...errs },
          },
        },
        "/token": {
          get: {
            operationId: "tokenMetadata",
            summary: "Token metadata: name, symbol, decimals, total supply, chain",
            description: r["GET /token"].description,
            tags: ["Crypto"],
            parameters: [
              qp("token", { type: "string", minLength: 1, maxLength: 44 }, true, "Symbol, 0x ERC-20 address, or Solana mint"),
              qp("chain", { type: "string", enum: ["ethereum", "base", "arbitrum", "polygon", "solana"] }, false, "Optional; auto-detected for addresses"),
            ],
            ...pay(TOKEN_META_PRICE),
            responses: { "200": { description: "Metadata", content: { "application/json": { schema: r["GET /token"].extensions.bazaar.schema.properties.output.properties.example, example: tokenExample } } }, ...errs },
          },
        },
        "/rug-check": {
          get: {
            operationId: "rugCheck",
            summary: "RugRadar: Solana rug check & token safety score (multi-chain)",
            description: r["GET /rug-check"].description,
            tags: ["RugRadar"],
            parameters: [
              qp("token", { type: "string", minLength: 32, maxLength: 44 }, true, "Solana mint or EVM token contract (mint= alias also accepted)"),
              qp("mint", { type: "string", minLength: 32, maxLength: 44 }, false, "Alias for token"),
              qp("chain", { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"] }, false, "Default solana for Solana mints; 0x addresses auto-detect the EVM chain (fallback base)"),
            ],
            ...payRug(RUG_PRICE),
            responses: { "200": { description: "Risk score and buyer signals", content: { "application/json": { schema: r["GET /rug-check"].extensions.bazaar.schema.properties.output.properties.example, example: r["GET /rug-check"].extensions.bazaar.info.output.example } } }, ...errs },
          },
        },
        "/rug-check/batch": (() => {
          const op = (post: boolean) => ({
            operationId: post ? "rugCheckBatchPost" : "rugCheckBatch",
            summary: `RugRadar batch: danger-check 1-${BATCH_MAX} tokens in one call`,
            description: r["GET /rug-check/batch"].description,
            tags: ["RugRadar"],
            ...(post
              ? { requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { tokens: { type: "array", minItems: 1, maxItems: BATCH_MAX, items: { type: "string", minLength: 32, maxLength: 44 } }, chain: { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"] } }, required: ["tokens"] } } } } }
              : { parameters: [qp("tokens", { type: "string" }, true, `Comma-separated token addresses (1-${BATCH_MAX})`), qp("chain", { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"] }, false, "Optional chain for all tokens; omit to auto-detect")] }),
            "x-payment-info": { ...payRug(RUG_PRICE)["x-payment-info"], price: { mode: "dynamic", currency: "USD", min: usd(RUG_PRICE), max: String(+(Number(usd(RUG_PRICE)) * BATCH_MAX).toFixed(6)), note: `${RUG_PRICE} per unique token x number of tokens (1-${BATCH_MAX})` } },
            responses: { "200": { description: "Per-token danger report", content: { "application/json": { schema: r["POST /rug-check/batch"].extensions.bazaar.schema.properties.output.properties.example, example: r["POST /rug-check/batch"].extensions.bazaar.info.output.example } } }, ...errs },
          });
          return { get: op(false), post: op(true) };
        })(),
        "/token-safety": {
          get: {
            operationId: "tokenSafety",
            summary: "RugRadar token safety / memecoin risk score",
            description: r["GET /token-safety"].description,
            tags: ["RugRadar"],
            parameters: [
              qp("token", { type: "string", minLength: 32, maxLength: 44 }, true, "Solana mint or EVM token contract (mint= alias also accepted)"),
              qp("mint", { type: "string", minLength: 32, maxLength: 44 }, false, "Alias for token"),
              qp("chain", { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"] }, false, "Default solana for Solana mints; 0x addresses auto-detect the EVM chain (fallback base)"),
            ],
            ...payRug(RUG_PRICE),
            responses: { "200": { description: "Risk score and buyer signals", content: { "application/json": { schema: r["GET /token-safety"].extensions.bazaar.schema.properties.output.properties.example, example: r["GET /token-safety"].extensions.bazaar.info.output.example } } }, ...errs },
          },
        },
        "/honeypot-check": {
          get: {
            operationId: "honeypotCheck",
            summary: "Honeypot check: can I sell this token? (RugRadar)",
            description: r["GET /honeypot-check"].description,
            tags: ["RugRadar"],
            parameters: [
              qp("token", { type: "string", minLength: 32, maxLength: 44 }, true, "Solana mint or EVM token contract (mint= alias also accepted)"),
              qp("mint", { type: "string", minLength: 32, maxLength: 44 }, false, "Alias for token"),
              qp("chain", { type: "string", enum: ["solana", "base", "bnb", "ethereum", "arbitrum"] }, false, "Default solana for Solana mints; 0x addresses auto-detect the EVM chain (fallback base)"),
            ],
            ...payRug(RUG_PRICE),
            responses: { "200": { description: "Risk score and sellability signals", content: { "application/json": { schema: r["GET /honeypot-check"].extensions.bazaar.schema.properties.output.properties.example, example: r["GET /honeypot-check"].extensions.bazaar.info.output.example } } }, ...errs },
          },
        },
        "/watch": {
          get: {
            operationId: "watchToken",
            summary: "RugRadar Watch + Alert: 24h ($0.05) or 48h ($0.10) watch on one Solana token, signed webhook alerts",
            description: r["GET /watch"].description,
            tags: ["RugRadar"],
            parameters: [
              qp("token", { type: "string", minLength: 32, maxLength: 44 }, true, "Solana mint address"),
              qp("hours", { type: "string", enum: ["24", "48"] }, false, "24 ($0.05, default) or 48 ($0.10)"),
              qp("webhook", { type: "string" }, true, "https URL for signed JSON POST alerts (X-RugRadar-Signature)"),
            ],
            "x-payment-info": { ...payRug("$0.05")["x-payment-info"], price: { mode: "dynamic", currency: "USD", min: "0.05", max: "0.10", note: "hours=24: 0.05, hours=48: 0.10" } },
            responses: { "200": { description: "Watch started (secret returned once)", content: { "application/json": { example: r["GET /watch"].extensions.bazaar.info.output.example } } }, ...errs },
          },
        },
      },
    });
  });

  // ---------- paid handlers (only reached after a verified payment) ----------
  app.get("/report", async (req, res) => {
    res.locals.paidHandlerRan = true;
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (q.length < 2 || q.length > 300) {
      res.status(400).json({ error: "bad_input", message: "q is required (2-300 chars). You were not charged." });
      return;
    }
    // Jimmy Dec 8: a token address as the topic runs the RugRadar danger check (same output as paid /rug-check), never the research brief. Failures are uncharged 4xx/5xx.
    const tokenAddr = tokenAddressInQuery(q);
    if (tokenAddr) {
      const t = await runTokenReport(tokenAddr, typeof req.query.chain === "string" ? req.query.chain.trim() : "", {
        resolveChain: (tk, c) => resolveRugChain(tk, c),
        check: (tk, c) => paidRugCheck(tk, c, { noCache: req.query.nocache === "1" }),
        decorate: (raw) => ({ tensionLine: raw?.tensionLine ?? null, tip: creditTip(), freeFacts: freeFacts(raw), warnDetails: warnDetails(raw) }),
        classify: (e) => (e instanceof SolanaInputError ? "input" : e instanceof RugBusyError ? "busy" : "other"),
      });
      if (t.status === 200) primeFromLimited(limitedReport(t.body), tokenAddr, t.chain!);
      else if (t.status === 503 && !t.retryAfter) console.warn("[/report token] check failed");
      if (t.retryAfter) res.set("Retry-After", "5");
      res.status(t.status).json(t.body);
      return;
    }
    const body = await researchBrief(q, { lang: String(req.query.lang ?? "en"), depth: req.query.depth === "quick" ? "quick" : "standard" });
    if (!body) {
      res.status(422).json({ error: "no_sources", message: "No sources found for this query; try rephrasing. You were not charged." });
      return;
    }
    // Shareable permalink (free page). Removed again if the payment does not settle.
    const id = newAnswerId();
    const out = withSeeAlso({ ...body, permalink: `${PUBLIC_URL}/a/${id}` });
    saveAnswer(id, out);
    res.on("finish", () => { if (!decodeB64Json(res.getHeader("payment-response"))?.success) deleteAnswer(id); });
    res.json(out);
  });

  app.get("/read", async (req, res) => {
    res.locals.paidHandlerRan = true;
    const url = typeof req.query.url === "string" ? req.query.url.trim() : "";
    const maxChars = Math.min(100_000, Math.max(1000, Number(req.query.maxChars ?? 20_000) || 20_000));
    if (!url) {
      res.status(400).json({ error: "bad_input", message: "url is required (https). You were not charged." });
      return;
    }
    try {
      const out = await readPage(url, maxChars);
      if ("error" in out) {
        res.status(422).json({ ...out, message: `${(out as any).message ?? "Page could not be read"}. You were not charged.` });
        return;
      }
      res.json(withSeeAlso(out));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof InputError) res.status(400).json({ error: "bad_input", message: `${msg}. You were not charged.` });
      else res.status(422).json({ error: "read_failed", message: `Could not fetch the page (${/timeout|abort/i.test(msg) ? "timed out after 12 s" : msg}); retry or try another URL. You were not charged.` });
    }
  });

  app.get("/check", async (req, res) => {
    res.locals.paidHandlerRan = true;
    const target = typeof req.query.url === "string" ? req.query.url.trim() : "";
    const method = req.query.method === "POST" ? "POST" : "GET";
    if (!target) {
      res.status(400).json({ error: "bad_input", message: "url is required (https). You were not charged." });
      return;
    }
    try {
      res.json(withSeeAlso(await checkX402Endpoint(target, method)));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(err instanceof InputError ? 400 : 422).json({ error: err instanceof InputError ? "bad_input" : "check_failed", message: `${msg}. You were not charged.` });
    }
  });

  app.get("/news", async (req, res) => {
    res.locals.paidHandlerRan = true;
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (q.length < 2 || q.length > 200) {
      res.status(400).json({ error: "bad_input", message: "q is required (2-200 chars). You were not charged." });
      return;
    }
    const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
    try {
      const out: any = await newsSearch(q, { hours: num(req.query.hours), limit: num(req.query.limit) });
      if (out.error === "no_search_terms") {
        res.status(400).json({ ...out, message: "q has no searchable keywords. You were not charged." });
        return;
      }
      if (out.error) {
        res.status(422).json({ ...out, message: "No matching headlines in the window; try broader keywords or more hours. You were not charged." });
        return;
      }
      res.json(withSeeAlso(out));
    } catch (err) {
      res.status(503).json({ error: "news_unavailable", message: `${err instanceof Error ? err.message : String(err)}. You were not charged.` });
    }
  });

  const searchHandler = async (req: Request, res: Response) => {
    res.locals.paidHandlerRan = true;
    const src = req.method === "POST" && req.body && typeof req.body === "object" ? { ...req.query, ...req.body } : req.query;
    const q = typeof src.q === "string" ? src.q.trim() : "";
    if (q.length < 2 || q.length > 300) {
      res.status(400).json({ error: "bad_input", message: "q is required (2-300 chars). You were not charged." });
      return;
    }
    const n = src.n === undefined || src.n === "" ? 5 : Number(src.n);
    if (!Number.isFinite(n) || n < 1 || n > 10) {
      res.status(400).json({ error: "bad_input", message: "n must be 1-10 (default 5). You were not charged." });
      return;
    }
    try {
      const out: any = await webSearch(q, n);
      if (out.error) {
        res.status(422).json({ ...out, message: "No relevant results from any search source; try different keywords. You were not charged." });
        return;
      }
      res.json(withSeeAlso(out));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof InputError) res.status(400).json({ error: "bad_input", message: `${msg}. You were not charged.` });
      else res.status(503).json({ error: "search_unavailable", message: `${msg}. You were not charged.` });
    }
  };
  app.get("/search", searchHandler);
  app.post("/search", searchHandler);

  app.get("/price", async (req, res) => {
    res.locals.paidHandlerRan = true;
    const token = typeof req.query.token === "string" ? req.query.token.trim() : "";
    if (!token || token.length > 44) {
      res.status(400).json({ error: "bad_input", message: "token is required (symbol like ETH, an 0x ERC-20 address or a Solana mint). You were not charged." });
      return;
    }
    try {
      const out: any = await tokenPrice(token, typeof req.query.chain === "string" ? req.query.chain : undefined);
      if (out.error) {
        res.status(422).json({ ...out, message: `${out.message}. You were not charged.` });
        return;
      }
      res.json(withSeeAlso(out));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PriceInputError || err instanceof SolanaInputError) res.status(400).json({ error: "bad_input", message: `${msg}. You were not charged.` });
      else res.status(503).json({ error: "rpc_unavailable", message: "Public RPC nodes did not answer; retry shortly. You were not charged." });
    }
  });

  /** Shared handler shape: input errors -> 400, { error } results -> 422, anything else -> 503. Never charged on non-2xx. */
  const onchainHandler =
    (run: (req: Request) => Promise<any>, inputErrors: Array<new (...a: any[]) => Error>, unavailable: string, seeAlso = false) =>
    async (req: Request, res: Response) => {
      res.locals.paidHandlerRan = true;
      try {
        const out = await run(req);
        if (out?.error) {
          res.status(422).json({ ...out, message: `${out.message ?? out.error}. You were not charged.` });
          return;
        }
        res.json(seeAlso ? withSeeAlso(out) : out);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (inputErrors.some((E) => err instanceof E)) res.status(400).json({ error: "bad_input", message: `${msg}. You were not charged.` });
        else if (err instanceof RugBusyError) res.status(503).set("Retry-After", "5").json({ error: "busy", message: `${msg}. You weren't charged.` });
        else {
          console.warn(`[${req.path}] ${msg.slice(0, 200)}`);
          res.status(503).json({ error: "rpc_unavailable", message: `${unavailable}; retry shortly. You were not charged.` });
        }
      }
    };
  const qs = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  // Batch danger check (x402 or credit key above): validate first, then one worker pool; any failed token = uncharged 4xx/5xx with the finished results.
  const batchHandler = async (req: Request, res: Response) => {
    res.locals.paidHandlerRan = true;
    const input = parseBatchInput(req.body, req.query as Record<string, unknown>), bad = validateItems(input.items);
    if (bad) { res.status(400).json({ error: "bad_input", message: `${bad}. You were not charged.` }); return; }
    try {
      const out = await runBatch(input.items);
      if (out.status === 503) res.set("Retry-After", "5");
      res.status(out.status).json(batchBody(out, RUG_PRICE, creditTip()));
    } catch (err) {
      if (!(err instanceof RugBusyError)) console.warn(`[${req.path}] ${String(err instanceof Error ? err.message : err).slice(0, 200)}`);
      res.status(503).set("Retry-After", "5").json({ error: "busy", message: "Batch checks are busy. You weren't charged; retry in a few seconds." });
    }
  };
  app.get("/rug-check/batch", batchHandler);
  app.post("/rug-check/batch", batchHandler);

  app.get("/credits/buy", async (req, res) => {
    res.locals.paidHandlerRan = true;
    const n = Math.floor(Number(req.query.credits ?? 1));
    if (!Number.isFinite(n) || n < 1 || n > 1000) { res.status(400).json({ error: "invalid_input", message: "credits must be 1-1000. You were not charged." }); return; }
    try {
      const ref = `${new Date().toISOString()}:${randomUUID()}`;
      const { key, credits } = await issueKey(n, ref);
      res.on("finish", () => { const pr = decodeB64Json(res.getHeader("payment-response")); if (!pr?.success) revokeKey(key).catch(() => {}); });
      res.set("Cache-Control", "no-store").json({ product: "RugRadar", key, credits, priceUsd: +(n * Number(usd(RUG_PRICE))).toFixed(2), use: "Send header X-RugRadar-Key: <key> to /rug-check, /token-safety or /honeypot-check. Keep the key secret; it is shown only once and cannot be recovered.", balance: `${PUBLIC_URL}/credits/balance (send the same header)`, store: creditsStatus().store });
    } catch (e) { res.status(503).json({ error: "credits_unavailable", message: "Credit store is temporarily unavailable. You were not charged." }); }
  });
  app.get("/credits/balance", async (req, res) => {
    const key = req.header("x-rugradar-key");
    res.set("Cache-Control", "no-store");
    if (!key) { res.status(400).json({ error: "missing_key", message: "Send your key in the X-RugRadar-Key header.", ...creditsStatus(), selling: canSell() }); return; }
    const c = await creditBalance(key);
    res.json({ product: "RugRadar", credits: c ?? 0, known: c != null, ...creditsStatus() });
  });
  app.get(
    ["/rug-check", "/token-safety", "/honeypot-check"],
    onchainHandler(
      async (req) => {
        const token = qs(req.query.token) || qs(req.query.mint);
        if (!token) throw new SolanaInputError("token is required (Solana mint address or 0x contract; chain auto-detected if omitted)");
        const chain = await resolveRugChain(token, qs(req.query.chain));
        const raw = await paidRugCheck(token, chain, { noCache: req.query.nocache === "1" }); const out = { ...raw, tensionLine: raw?.tensionLine ?? null, tip: creditTip(), freeFacts: freeFacts(raw), warnDetails: warnDetails(raw) };
        (req as any).rrCheck = { token: String(raw?.token ?? token), chain: String(raw?.chain ?? chain), score: raw?.riskScore, base: baselineOf(raw) };
        if (!out.error) primeFromLimited(limitedReport(out), token, chain);
        return out;
      },
      [SolanaInputError],
      "Public Solana RPC / token data APIs did not answer",
    ),
  );
  app.get(
    "/solana-price",
    onchainHandler(
      async (req) => {
        const token = qs(req.query.token);
        if (!token || token.length > 44) throw new SolanaInputError("token is required (symbol like SOL/JUP/BONK or an SPL mint address)");
        return solanaTokenPrice(token);
      },
      [SolanaInputError],
      "Public Solana RPC nodes did not answer",
      true,
    ),
  );
  app.get(
    "/balance",
    onchainHandler(
      async (req) => {
        const address = qs(req.query.address);
        if (!address || address.length > 64) throw new WalletInputError("address is required (0x address, ENS name or Solana address)");
        return walletBalances(address, { chain: qs(req.query.chain) || undefined, tokens: qs(req.query.tokens) || undefined });
      },
      [WalletInputError],
      "Public RPC nodes did not answer",
      true,
    ),
  );
  app.get(
    "/tx",
    onchainHandler(
      async (req) => {
        const hash = qs(req.query.hash);
        if (!hash || hash.length > 100) throw new TxInputError("hash is required (0x transaction hash or Solana signature)");
        return txLookup(hash, qs(req.query.chain) || undefined);
      },
      [TxInputError],
      "Public RPC nodes did not answer",
      true,
    ),
  );
  app.get(
    "/gas",
    onchainHandler(async (req) => gasNow(qs(req.query.chain) || undefined), [GasInputError], "Public RPC nodes did not answer", true),
  );
  app.get(
    "/token",
    onchainHandler(
      async (req) => {
        const token = qs(req.query.token);
        if (!token || token.length > 44) throw new TokenInputError("token is required (symbol, 0x ERC-20 address, or Solana mint)");
        return tokenInfo(token, qs(req.query.chain) || undefined);
      },
      [TokenInputError],
      "Public RPC nodes did not answer",
      true,
    ),
  );

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if ((err as { type?: string })?.type === "entity.parse.failed") {
      if (req.path === "/mcp") { res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
      res.status(400).json({ error: "invalid_json", message: "Request body is not valid JSON" }); return;
    }
    const message = err instanceof Error ? err.message : String(err);
    appendPaymentLog({ type: "error", kind: "express_error", message });
    if (!res.headersSent) res.status(502).json({ error: "payment_or_server_error", message });
  });

  // Nov 21: restore TradingView alerts from the RugRadar GitHub store before requests arrive (ids must not reset).
  const releaseTv = holdTvAlerts();
  void initCredits().then(() => {
    if (creditsStatus().store !== "github") return;
    return attachTvAlerts({
      name: "private GitHub store (rugradar-credits repo)",
      load: async () => {
        await syncStore();
        const meta = await loadDoc<{ v: 1; nextId: number; savedAt: string; savedThroughId: number } | null>("tv-alerts-meta.json", null);
        const files: Record<string, string> = {};
        for (const n of await listDocs("tv-alerts-", ".jsonl")) files[n] = await loadRaw(n);
        return { meta, files };
      },
      write: (docs, msg) => saveStoreFiles(docs, msg),
    });
  }).catch(() => {}).finally(releaseTv);

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    startTraffic();
    // Oct 18: /stats counters survive restarts: restored from / saved to the private RugRadar GitHub store (traffic.json)
    initCredits().then(() => { if (creditsStatus().store === "github") void attachCounts("private GitHub store (rugradar-credits repo)", { load: () => loadDoc<unknown>("rugradar-counts.json", null), sync: () => syncStore(), write: (doc) => saveDoc("rugradar-counts.json", doc, "rugradar counts") }); }).catch(() => {});
    initCredits().then(() => { if (creditsStatus().store === "github") return attachDurable({
      name: "private GitHub store (rugradar-credits repo)",
      load: async () => { const out: Record<string, unknown> = {}; for (const n of await listDocs("traffic")) out[n] = await loadDoc<unknown>(n, null); return out; },
      sync: () => syncStore(),
      write: (docs, msg) => saveDocs(docs, msg),
    }); }).catch(() => {});
    setTimeout(() => jupBackground.run(true, () => startPaper({ rugCheck: (m) => rugCheck(m, "solana"), flagged: flaggedWallets })).catch(() => {}), 20_000); // paper bot yields Jupiter quota to people
    startSales({ evm: [PAY_TO_EVM, RUG_PAY_TO_EVM], svm: [PAY_TO_SVM, RUG_PAY_TO_SVM] }, PUBLIC_URL);
    warmNews();
    console.log(`x402 seller listening on http://localhost:${PORT}  env=${X402_ENV} networks=${NETWORKS.join(",")} (${NETWORK_LABEL})`);
    console.log(`  paid: /report ${REPORT_PRICE}, /read ${READ_PRICE}, /check ${CHECK_PRICE}, /news ${NEWS_PRICE}, /price ${TOKEN_PRICE}, /solana-price ${SOL_PRICE}, /balance ${BALANCE_PRICE}, /tx ${TX_PRICE}, /gas ${GAS_PRICE}, /token ${TOKEN_META_PRICE}, /search ${SEARCH_PRICE}; payTo=${payToAddr}${payToSolana ? ` solana=${payToSolana}` : ""}${Object.keys(builderCode).length ? ` builderCode=${BUILDER_CODE_RAW}` : ""}`);
  });
  // Render's proxy reuses idle connections; Node's 5 s default closes them first and some requests hang. Keep them open longer than the proxy.
  httpServer.keepAliveTimeout = 65_000; httpServer.headersTimeout = 66_000;
}

main().catch((err) => {
  console.error("Failed to start x402 seller:", err);
  process.exit(1);
});
