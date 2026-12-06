import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DISPLAY_TITLE, SERVICE_NAME, FAVICON_SVG } from "../src/lib/display-title.js";
import { rugradarAgentGuide } from "../src/lib/rugradar-skill.js";

test("OpenAPI title leads with RugRadar; contact has name and url but no email; SERVICE_NAME stays short", () => {
  assert.equal(DISPLAY_TITLE, "RugRadar: token danger checks + agent tools");
  assert.match(DISPLAY_TITLE, /^RugRadar:/);
  assert.ok([...SERVICE_NAME].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) <= 126));
  assert.ok(SERVICE_NAME.length <= 32, `SERVICE_NAME is ${SERVICE_NAME.length} chars`);
  assert.match(SERVICE_NAME, /^RugRadar/);
  const server = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const web = fs.readFileSync(new URL("../src/lib/rugradar-web.ts", import.meta.url), "utf8");
  assert.doesNotMatch(server, /Agent Research Tools/);
  assert.match(server, /title: DISPLAY_TITLE/);
  assert.match(server, /contact: \{ name: "RugRadar", url: `\$\{PUBLIC_URL\}\/rugradar` \}/);
  assert.doesNotMatch(server, /contact:[\s\S]{0,200}email/);
  assert.match(server, /`# \$\{DISPLAY_TITLE\}`/);
  assert.match(server, /title: DISPLAY_TITLE/); // well-known + openapi
  assert.match(server, /name: SERVICE_NAME/);
  assert.match(web, /title: DISPLAY_TITLE/);
  assert.match(web, /rel="icon" href="\/favicon\.svg"/);
  const guide = rugradarAgentGuide("https://example.com", "0.01");
  assert.equal(guide.split("\n")[0], `# ${DISPLAY_TITLE}`);
});

test("favicon SVG is tiny and /favicon.svg + /favicon.ico are wired with cache headers", () => {
  assert.ok(FAVICON_SVG.startsWith("<svg "));
  assert.ok(Buffer.byteLength(FAVICON_SVG, "utf8") < 1024, `SVG is ${Buffer.byteLength(FAVICON_SVG)} bytes`);
  const server = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  assert.match(server, /app\.get\("\/favicon\.svg"/);
  assert.match(server, /favicon\.svg"[\s\S]*Cache-Control", "public, max-age=604800"/);
  assert.match(server, /app\.get\("\/favicon\.ico"[\s\S]{0,200}maxAge: "7d"/);
  assert.match(server, /"\/favicon\.svg"/); // free path
});
