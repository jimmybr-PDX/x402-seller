/**
 * Agent-facing RugRadar guide served at GET /skill.md and GET /agents.md
 * (Bankr, AgentCash, Claude/Cursor, OpenClaw, and other AI clients).
 */
import { agentFreeCap } from "./agent-free.js";
import { DISPLAY_TITLE } from "./display-title.js";

export const SKILL_CONTENT_TYPE = "text/markdown; charset=utf-8";

const money = (p: string) => (p.startsWith("$") ? p : `$${p}`);

/** Concise install/usage markdown for external AI agents. */
export function rugradarAgentGuide(publicUrl: string, priceUsd = "0.01"): string {
  const base = publicUrl.replace(/\/$/, "");
  const p = money(priceUsd);
  return [
    `# ${DISPLAY_TITLE}`,
    "",
    "On-chain rug and honeypot danger-warning check for token addresses on Solana (including new launches), Base, Ethereum, BNB Chain, and Arbitrum.",
    "",
    "RugRadar reports **warnings only**. Never say or imply a token is \"safe\". Do not give financial advice. Call a contract or mint a **token address** (not a \"CA\").",
    "",
    "## Pricing",
    "",
    `- ${p} USDC per \`/rug-check\` or \`/honeypot-check\` call via x402 (no API key, no account) on Base, Solana, and other supported x402 networks.`,
    `- Prepaid credits: \`GET ${base}/credits/buy?credits=N\` at ${p} each (1 credit = 1 rug or honeypot check). Send header \`X-RugRadar-Key\` to skip the x402 round trip.`,
    `- 1 free full report per agent per day (up to ${agentFreeCap()} free a day across all agents), then ${p} per check. Call \`/rug-check\`, \`/token-safety\`, \`/honeypot-check\` or the MCP \`rug_check\` / \`honeypot_check\` with a token and no payment: the first call from your IP each day returns the full report. After that (or when the day's free reports are used up) the call returns 402 and says so. Days reset at midnight Pacific. Failed checks do not use your free report.`,
    `- 1 free check every day on the web UI: ${base}/rugradar`,
    "",
    "## HTTP endpoints",
    "",
    `- \`GET ${base}/rug-check?token=<address>&chain=<solana|base|ethereum|bnb|arbitrum>\` (${p}) — full 0-100 danger-warning report (mint/freeze authority, holders, liquidity, sellability, taxes/fees). Same engine also at \`/token-safety\`.`,
    `- \`GET ${base}/honeypot-check?token=<address>&chain=<chain>\` (${p}) — fast sellability / honeypot check.`,
    `- \`POST ${base}/rug-check/batch\` body \`{"tokens":["<address>", ...]}\` (${p} per unique token, 1-10 tokens; or \`GET ${base}/rug-check/batch?tokens=a,b,c\`) — danger-check several tokens in one call: score, level, plain warnings and can-you-sell for each. Optional \`chain\` or per-token \`{"token","chain"}\`. All or nothing: if any token cannot be checked, nothing is charged. Credit key: 1 credit per token.`,
    `- \`GET ${base}/price?token=<address>\` ($0.005, or half a credit with \`X-RugRadar-Key\`) — USD price and 24h change.`,
    `- \`GET ${base}/watch?token=<solana-mint>&hours=24&webhook=<https-url>\` ($0.05 / 24h, $0.10 / 48h) — re-check a Solana token and send a signed webhook on material warning changes.`,
    "",
    "Call without payment to receive HTTP 402 and a `PAYMENT-REQUIRED` header, then retry with `PAYMENT-SIGNATURE` (any x402 client). Failed calls are not charged.",
    "",
    "## MCP",
    "",
    `\`${base}/mcp\` — streamable HTTP, JSON. Seven RugRadar tools:`,
    "",
    `- \`rug_check\` (${p})`,
    `- \`honeypot_check\` (${p})`,
    `- \`rug_check_batch\` (${p} per token, up to 10 tokens per call)`,
    `- \`token_price\` ($0.005, or half a credit with a credit key)`,
    "- `watch_token` ($0.05 / 24h, $0.10 / 48h)",
    "- `list_watches` (free with a credit key)",
    "- `cancel_watch` (free with a credit key)",
    "",
    "## Warnings checked",
    "",
    "Mint authority, freeze authority, concentrated supply, dev bag / dev sells, unlocked liquidity, honeypot / sellability, taxes and fees.",
    "",
    "## Rules for agents",
    "",
    "- Warnings only. Never say or imply a token is \"safe\".",
    "- No financial advice.",
    "- Say \"token address\", not \"CA\".",
    "- Do not mention or invent private detection methods.",
    "",
    `AgentCash (after this origin is live): npx agentcash@latest add ${base} — discovers /openapi.json (canonical) and /llms.txt. /.well-known/x402 remains for older clients.`,
    "",
    `More: ${base}/llms.txt · ${base}/openapi.json · ${base}/.well-known/x402 · ${base}/rugradar#agents`,
    "",
  ].join("\n");
}
