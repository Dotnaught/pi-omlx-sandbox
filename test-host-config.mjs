import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { promisify } from "node:util";

import { applyHostConfig, exportHostConfig, shareableProviders } from "./host-config.mjs";

const base = mkdtempSync(join(tmpdir(), "host-config-"));
after(() => rmSync(base, { recursive: true }));

const SECRET = "literal-secret-value";
const TEE = {
  baseUrl: "https://api.trustedrouter.com/v1",
  api: "openai-completions",
  apiKey: "$TRUSTEDROUTER_API_KEY",
  models: [{ id: "glm", samplingParams: { provider: { only: ["tinfoil"] } } }],
};

let agent;
let out;
let config;

function put(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
}
const json = (...path) => JSON.parse(readFileSync(join(...path), "utf8"));
const files = (root) => readdirSync(root, { recursive: true }).map(String).sort();

beforeEach(() => {
  const root = mkdtempSync(join(base, "case-"));
  [agent, out, config] = ["agent", "out", "config"].map((name) => join(root, name));
  put(agent, "settings.json", {
    theme: "dark",
    compaction: { enabled: true },
    defaultModel: "host-model",
    packages: ["npm:x"],
    extensions: ["/Users/me/ext"],
    futureToken: SECRET,
  });
  put(agent, "models.json", { providers: { "tee-tinfoil": TEE } });
  put(agent, "CLAUDE.md", "host rules");
  put(agent, "extensions/hello/index.ts", "export default () => {}");
});

test("exports nothing outside the approved list", () => {
  for (const path of ["auth.json", "models.1.bak", "sandbox.json", "trust.json"]) {
    put(agent, path, SECRET);
  }
  put(agent, "sessions/s.jsonl", SECRET);
  const credentials = [
    ...["auth.json", "credentials.json", "secrets.json", "token.json", "Auth.JSON"],
    ...[".env", ".ENV", ".env.local", "prod.env", "a.pem", "b.key", "c.p12"],
    ...[".npmrc", ".netrc", "id_rsa", "id_ed25519"],
  ];
  for (const name of credentials) {
    put(agent, `extensions/hello/${name}`, SECRET);
  }
  for (const name of ["omlx", "trustedrouter", "sandbox-guard"]) {
    put(agent, `extensions/${name}/index.ts`, "");
  }
  exportHostConfig(agent, out);
  assert.deepEqual(files(out), [
    "CLAUDE.md",
    "extensions",
    "extensions/hello",
    "extensions/hello/index.ts",
    "models.json",
    "settings.json",
  ]);
  assert.deepEqual(json(out, "settings.json"), { theme: "dark", compaction: { enabled: true } });
  assert.equal(statSync(out).mode & 0o777, 0o700);
});

test("shares only TrustedRouter providers that name the key variable", () => {
  const shared = shareableProviders({
    "tee-tinfoil": { ...TEE, headers: { "X-Key": SECRET }, models: [{ id: "a", headers: {} }] },
    literal: { ...TEE, apiKey: SECRET },
    elsewhere: { ...TEE, baseUrl: "https://api.trustedrouter.com.evil.example/v1" },
    broken: { apiKey: TEE.apiKey },
    omlx: TEE,
    trustedrouter: TEE,
  });
  assert.deepEqual(shared, { "tee-tinfoil": { ...TEE, models: [{ id: "a" }] } });
});

test("keeps the provider pin on shared models", () => {
  assert.deepEqual(shareableProviders({ tee: TEE }).tee.models, TEE.models);
});

test("keeps links inside the extensions directory and drops the rest", () => {
  put(agent, "extensions/pkg/lib.ts", "lib");
  symlinkSync("../pkg/lib.ts", join(agent, "extensions/hello/inside.ts"));
  symlinkSync("../../settings.json", join(agent, "extensions/hello/outside.json"));
  symlinkSync("missing.ts", join(agent, "extensions/hello/dangling.ts"));
  exportHostConfig(agent, out);
  assert.equal(readFileSync(join(out, "extensions/hello/inside.ts"), "utf8"), "lib");
  assert.deepEqual(readdirSync(join(out, "extensions/hello")).sort(), ["index.ts", "inside.ts"]);
});

test("a second export drops what the host removed and keeps the mounted directory", () => {
  exportHostConfig(agent, out);
  const { ino } = statSync(out);
  rmSync(join(agent, "extensions/hello"), { recursive: true });
  rmSync(join(agent, "CLAUDE.md"));
  exportHostConfig(agent, out);
  assert.deepEqual(files(out), ["extensions", "models.json", "settings.json"]);
  assert.equal(statSync(out).ino, ino);
});

test("exports an empty config directory", () => {
  rmSync(agent, { recursive: true });
  exportHostConfig(agent, out);
  assert.deepEqual(json(out, "models.json"), { providers: {} });
});

test("refuses malformed host JSON without replacing the last copy", () => {
  exportHostConfig(agent, out);
  put(agent, "models.json", "{");
  assert.throws(() => exportHostConfig(agent, out), /models\.json is not valid JSON/);
  assert.ok(existsSync(join(out, "extensions/hello/index.ts")));
});

test("reads the comments and trailing commas Pi accepts", () => {
  const text = `\uFEFF{ // mine
    "providers": { "tee": ${JSON.stringify({ ...TEE, name: 'a "//" b,}' })}, }, }`;
  put(agent, "models.json", text);
  exportHostConfig(agent, out);
  const { tee } = json(out, "models.json").providers;
  assert.equal(tee.baseUrl, TEE.baseUrl);
  assert.equal(tee.name, 'a "//" b,}');
});

test("ignores a null provider", () => {
  assert.deepEqual(shareableProviders({ broken: null }), {});
});

test("parallel exports all succeed and leave one complete copy", async () => {
  const module = new URL("./host-config.mjs", import.meta.url).href;
  // Repeated in each process, because a collision needs two swaps at the same instant.
  const script = `
    const { exportHostConfig } = await import(${JSON.stringify(module)});
    for (let i = 0; i < 40; i += 1) exportHostConfig(...process.argv.slice(1));
  `;
  const args = ["--input-type=module", "-e", script, agent, out];
  const run = () => promisify(execFile)(process.execPath, args);
  await Promise.all(Array.from({ length: 5 }, run));
  assert.ok(existsSync(join(out, "extensions/hello/index.ts")));
  assert.deepEqual(readdirSync(dirname(out)).sort(), ["agent", "out"]);
});

test("apply undoes what the host stopped sharing", () => {
  put(config, "CLAUDE.md", "image rules");
  put(config, "settings.json", { quietStartup: true });
  exportHostConfig(agent, out);
  applyHostConfig(out, config);
  applyHostConfig(out, config);
  assert.equal(readFileSync(join(config, "CLAUDE.md"), "utf8"), "host rules");

  put(agent, "settings.json", { compaction: { enabled: false } });
  rmSync(join(agent, "CLAUDE.md"));
  exportHostConfig(agent, out);
  applyHostConfig(out, config);
  applyHostConfig(out, config);
  assert.equal(readFileSync(join(config, "CLAUDE.md"), "utf8"), "image rules");
  assert.deepEqual(json(config, "settings.json"), {
    quietStartup: true,
    compaction: { enabled: false },
    extensions: [join(out, "extensions")],
  });
});

test("apply changes nothing when any part of the copy is broken", () => {
  exportHostConfig(agent, out);
  put(config, "settings.json", { quietStartup: true });
  for (const file of ["models.json", "settings.json"]) {
    const intact = readFileSync(join(out, file), "utf8");
    put(out, file, "{");
    assert.throws(() => applyHostConfig(out, config), /not valid JSON/);
    put(out, file, intact);
    assert.deepEqual(readdirSync(config), ["settings.json"]);
    assert.deepEqual(json(config, "settings.json"), { quietStartup: true });
  }
});

test("apply merges the copy and leaves the sandbox's own settings", () => {
  exportHostConfig(agent, out);
  put(config, "settings.json", { theme: "light", quietStartup: true, extensions: ["/own"] });
  put(config, "models.json", { providers: { omlx: { models: [] }, stale: {} } });
  applyHostConfig(out, config);
  applyHostConfig(out, config);
  assert.deepEqual(json(config, "settings.json"), {
    theme: "dark",
    quietStartup: true,
    compaction: { enabled: true },
    extensions: ["/own", join(out, "extensions")],
  });
  assert.deepEqual(Object.keys(json(config, "models.json").providers), ["tee-tinfoil", "omlx"]);
  assert.equal(readFileSync(join(config, "CLAUDE.md"), "utf8"), "host rules");
});

test("apply does nothing without a mounted copy", () => {
  applyHostConfig(out, config);
  assert.equal(existsSync(config), false);
});
