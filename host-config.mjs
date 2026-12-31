// Shares an approved subset of the host's Pi config with a sandbox. `export` runs on the
// host (pi-sbx --host-config) and writes a filtered copy, which is what gets mounted;
// `apply` runs in the sandbox (pi-start.sh) and merges that copy into Pi's config.
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const SHARED_SETTINGS = ["theme", "defaultThinkingLevel", "modelThinkingLevels", "compaction"];
const SHARED_PROVIDER_FIELDS = ["name", "baseUrl", "api", "apiKey", "compat"];

// Only a reference to the variable that sbx fills with a placeholder is shared, so a
// key written into models.json stays on the host.
const TRUSTEDROUTER_KEY_REF = "$TRUSTEDROUTER_API_KEY";
const TRUSTEDROUTER_ORIGIN = "https://api.trustedrouter.com";

// omlx and trustedrouter ship in the image. sandbox-guard blocks Pi's tools unless
// pi-sandbox is running, and in here the container is the sandbox.
const SKIPPED_EXTENSIONS = new Set(["omlx", "trustedrouter", "sandbox-guard"]);
const PRIVATE_FILES = [
  /^(\.DS_Store|\.claude|\.git)$/,
  /^(\.env.*|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519))$/i,
  /^(auth|credentials?|secrets?|tokens?)\.json$/i,
  /\.(env|bak|pem|key|p12|pfx)$/i,
];

// What the last apply shared, so that anything since removed on the host can be undone.
const STATE_FILE = "host-config-state.json";
const IMAGE_INSTRUCTIONS = "CLAUDE.md.image";

const SWAP_ATTEMPTS = 50;

/** Drops the BOM, `//` comments and trailing commas that Pi accepts in models.json. */
function toStrictJson(text) {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? match);
}

function readObject(path) {
  if (!existsSync(path)) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(toStrictJson(readFileSync(path, "utf8")));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err.message})`, { cause: err });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must hold a JSON object`);
  }
  return parsed;
}

/** Reads a settings file, resetting an unusable one rather than failing the launch. */
export function readSettings(path) {
  try {
    return readObject(path);
  } catch (err) {
    console.error(`warning: resetting settings; ${err.message}`);
    return {};
  }
}

function pick(source, keys) {
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

function isShareableProvider(name, provider) {
  return (
    name !== "omlx" &&
    name !== "trustedrouter" &&
    provider?.apiKey === TRUSTEDROUTER_KEY_REF &&
    URL.canParse(provider.baseUrl) &&
    new URL(provider.baseUrl).origin === TRUSTEDROUTER_ORIGIN
  );
}

/** Keeps the providers a sandbox can authenticate, without headers, which may hold keys. */
export function shareableProviders(providers = {}) {
  return Object.fromEntries(
    Object.entries(providers)
      .filter(([name, provider]) => isShareableProvider(name, provider))
      .map(([name, provider]) => [
        name,
        {
          ...pick(provider, SHARED_PROVIDER_FIELDS),
          models: (provider.models ?? []).map(({ headers: _headers, ...model }) => model),
        },
      ]),
  );
}

function copyExtensions(source, target) {
  mkdirSync(target, { recursive: true });
  if (!existsSync(source)) {
    return;
  }
  const root = realpathSync(source);
  const isShareable = (path) => {
    if (PRIVATE_FILES.some((pattern) => pattern.test(basename(path)))) {
      return false;
    }
    if (!lstatSync(path).isSymbolicLink()) {
      return true;
    }
    // A link out of the directory would dangle in the sandbox or widen what is shared.
    const inside = existsSync(path) && realpathSync(path).startsWith(root + sep);
    if (!inside) {
      console.error(`warning: not sharing ${path}; it links outside ${root}`);
    }
    return inside;
  };
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (!SKIPPED_EXTENSIONS.has(entry) && isShareable(path)) {
      cpSync(path, join(target, entry), {
        recursive: true,
        verbatimSymlinks: true,
        filter: isShareable,
      });
    }
  }
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

// Another pi-sbx may be swapping its own copy in at the same moment. Whichever finishes
// last wins; both are complete copies of the same source.
function swapIn(next, current, discard) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(current, join(discard, `replaced-${attempt}`));
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
    }
    try {
      renameSync(next, current);
      return;
    } catch (err) {
      if (!["ENOTEMPTY", "EEXIST"].includes(err.code) || attempt === SWAP_ATTEMPTS) {
        throw err;
      }
    }
  }
}

/**
 * Writes the shareable part of a Pi config directory to outDir.
 *
 * outDir itself is kept, because running sandboxes have it mounted; its contents are
 * replaced only once the new copy is complete, so a failure leaves the last one usable.
 */
export function exportHostConfig(agentDir, outDir) {
  const settings = pick(readObject(join(agentDir, "settings.json")), SHARED_SETTINGS);
  const providers = shareableProviders(readObject(join(agentDir, "models.json")).providers);
  const instructions = join(agentDir, "CLAUDE.md");

  mkdirSync(outDir, { recursive: true });
  chmodSync(outDir, 0o700);
  const staging = mkdtempSync(join(dirname(outDir), ".staging-"));
  try {
    copyExtensions(join(agentDir, "extensions"), join(staging, "extensions"));
    writeJson(join(staging, "settings.json"), settings);
    writeJson(join(staging, "models.json"), { providers });
    const files = ["settings.json", "models.json"];
    if (existsSync(instructions)) {
      copyFileSync(instructions, join(staging, "CLAUDE.md"));
      files.push("CLAUDE.md");
    } else {
      rmSync(join(outDir, "CLAUDE.md"), { force: true });
    }
    swapIn(join(staging, "extensions"), join(outDir, "extensions"), staging);
    for (const file of files) {
      renameSync(join(staging, file), join(outDir, file));
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function applyInstructions(hostDir, configDir, wasShared) {
  const shared = join(hostDir, "CLAUDE.md");
  const active = join(configDir, "CLAUDE.md");
  const image = join(configDir, IMAGE_INSTRUCTIONS);
  if (existsSync(shared)) {
    if (!wasShared && existsSync(active)) {
      renameSync(active, image);
    }
    copyFileSync(shared, active);
    return true;
  }
  if (wasShared) {
    rmSync(active, { force: true });
    if (existsSync(image)) {
      renameSync(image, active);
    }
  }
  return false;
}

/** Merges a mounted host config into Pi's config directory; without one, does nothing. */
export function applyHostConfig(hostDir, configDir) {
  if (!existsSync(join(hostDir, "settings.json"))) {
    return;
  }
  // Everything is read before anything is written, so a broken copy changes nothing.
  const shared = readObject(join(hostDir, "settings.json"));
  const providers = hostProviders(hostDir);
  const settingsPath = join(configDir, "settings.json");
  const modelsPath = join(configDir, "models.json");
  const statePath = join(configDir, STATE_FILE);
  const state = readSettings(statePath);
  const settings = readSettings(settingsPath);
  const { omlx } = readSettings(modelsPath).providers ?? {};

  for (const key of Array.isArray(state.settings) ? state.settings : []) {
    delete settings[key];
  }
  const own = Array.isArray(settings.extensions) ? settings.extensions : [];

  mkdirSync(configDir, { recursive: true });
  const instructions = applyInstructions(hostDir, configDir, state.instructions === true);
  writeJson(statePath, { settings: Object.keys(shared), instructions });
  writeJson(settingsPath, {
    ...settings,
    ...shared,
    extensions: [...new Set([...own, join(hostDir, "extensions")])],
  });

  // A hosted session never reaches the oMLX step that rewrites models.json, so the
  // shared providers are written here and carried over there.
  writeJson(modelsPath, { providers: { ...providers, ...(omlx ? { omlx } : {}) } });
  chmodSync(modelsPath, 0o600);

  const names = Object.keys(providers);
  if (names.length > 0 && !process.env.TRUSTEDROUTER_API_KEY) {
    console.error(
      `warning: Pi will hide the shared models (${names.join(", ")}); ` +
        "TRUSTEDROUTER_API_KEY is not set in this sandbox\n" +
        "hint: store it with sbx secret set-custom (README step 5), then recreate the sandbox",
    );
  }
}

/** Returns the providers a mounted host config adds, or none without one. */
export function hostProviders(hostDir) {
  return readObject(join(hostDir, "models.json")).providers ?? {};
}

const COMMANDS = { export: exportHostConfig, apply: applyHostConfig };

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command, from, to] = process.argv.slice(2);
  try {
    if (!COMMANDS[command] || !from || !to) {
      throw new Error("usage: host-config.mjs export|apply FROM_DIR TO_DIR");
    }
    COMMANDS[command](from, to);
  } catch (err) {
    console.error(`error: host config ${command}: ${err.message}`);
    process.exit(1);
  }
}
