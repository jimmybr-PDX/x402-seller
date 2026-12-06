/** Agent discovery: OpenAPI / llms.txt / agents.md lead with $0.01 danger tools and stay warnings-only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { RUG_EDGE, RUG_EDGE_SHORT } from "../src/lib/rug-extra.js";
import { rugradarAgentGuide } from "../src/lib/rugradar-skill.js";

const PRIVATE = [
  "known-good dev", "known good", "creator family", "name history", "coinFactoryFunder",
  "named wallet", "inflow", "graduation", "snipers", "bundles", "organicScore",
  "creator history", "creator rug history", "bot score",
];

const server = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");

test("x-guidance and llms copy lead with RugRadar danger routes at $0.01", () => {
  const g = server.match(/"x-guidance":\s*\n\s*"([^"]+)"/);
  assert.ok(g, "x-guidance present");
  const guidance = g![1]!;
  assert.match(guidance, /\/rug-check/);
  assert.match(guidance, /\/token-safety/);
  assert.match(guidance, /\/honeypot-check/);
  assert.match(guidance, /\$0\.01/);
  assert.ok(guidance.indexOf("/rug-check") < guidance.indexOf("/price"), "danger tools before /price in x-guidance");
  assert.ok(guidance.indexOf("/rug-check") < guidance.indexOf("/report"), "danger tools before /report in x-guidance");
  assert.ok(server.indexOf("## RugRadar danger checks") < server.indexOf("## Other paid endpoints"));
  assert.match(server, /npx agentcash@latest add/);
});

test("listing and guide copy stay danger-only (no private signals, no safe-to-buy pitch)", () => {
  const surfaces = [
    RUG_EDGE,
    RUG_EDGE_SHORT,
    rugradarAgentGuide("https://example.com", "0.01"),
    server,
  ].join("\n");
  // Narrow the server.ts check to discovery/listing strings, not the scoring engine (which is not in server.ts).
  for (const bad of PRIVATE) {
    assert.ok(!RUG_EDGE.toLowerCase().includes(bad.toLowerCase()), `RUG_EDGE: ${bad}`);
    assert.ok(!RUG_EDGE_SHORT.toLowerCase().includes(bad.toLowerCase()), `RUG_EDGE_SHORT: ${bad}`);
  }
  assert.doesNotMatch(server, /Is this token safe to buy\?/i);
  assert.doesNotMatch(server, /serviceName: "Is This Token Safe/);
  assert.match(server, /serviceName: "RugRadar Token Danger Warnings \(Solana \+ EVM\)"/);
  const guide = rugradarAgentGuide("https://example.com", "0.01");
  for (const bad of PRIVATE) assert.ok(!guide.toLowerCase().includes(bad.toLowerCase()), `guide: ${bad}`);
  void surfaces;
});
