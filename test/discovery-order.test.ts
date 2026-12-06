import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DANGER_DISCOVERY_PATHS, leadWithDangerPaths } from "../src/lib/discovery-order.js";

test("leadWithDangerPaths puts rug-check, token-safety, honeypot-check before /report", () => {
  assert.deepEqual([...DANGER_DISCOVERY_PATHS], ["/rug-check", "/token-safety", "/honeypot-check"]);
  const paid = [
    "/report", "/read", "/check", "/news", "/price", "/solana-price",
    "/balance", "/tx", "/gas", "/token", "/search",
    "/rug-check", "/token-safety", "/honeypot-check", "/credits/buy", "/watch",
  ];
  const ordered = leadWithDangerPaths(paid);
  assert.deepEqual(ordered.slice(0, 3), ["/rug-check", "/token-safety", "/honeypot-check"]);
  assert.ok(ordered.indexOf("/rug-check") < ordered.indexOf("/report"));
  assert.ok(ordered.indexOf("/token-safety") < ordered.indexOf("/report"));
  assert.ok(ordered.indexOf("/honeypot-check") < ordered.indexOf("/report"));
  // remaining paths keep their original relative order
  assert.deepEqual(
    ordered.slice(3),
    ["/report", "/read", "/check", "/news", "/price", "/solana-price", "/balance", "/tx", "/gas", "/token", "/search", "/credits/buy", "/watch"],
  );
});

test("catalog() and /.well-known/x402 use leadWithDangerPaths", () => {
  const server = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  assert.match(server, /leadWithDangerPaths\(Object\.keys\(PAID\) as PaidPath\[\]\)/);
  const well = server.slice(server.indexOf("const wellKnown = "), server.indexOf('app.get("/.well-known/x402"'));
  assert.match(well, /resources:\s*catalog\(\)/);
  assert.match(well, /items:\s*catalog\(\)/);
});
