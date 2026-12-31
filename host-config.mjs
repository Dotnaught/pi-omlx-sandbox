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
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, sep } from "node:path";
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
const PRIVATE_FILE =
  /^(\.DS_Store|\.claude|\.git|\.env.*|\.npmrc|auth\.json|.*\.(env|bak|pem|key))$/;

function readObject(path) {
  if (!existsSync(path)) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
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
    provider.apiKey === TRUSTEDROUTER_KEY_REF &&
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
    if (PRIVATE_FILE.test(basename(path))) {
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

/**
 * Writes the shareable part of a Pi config directory to outDir.
 *
 * outDir itself is kept, because running sandboxes have it mounted; its contents are
 * replaced, so anything removed on the host disappears from the copy too.
 */
export function exportHostConfig(agentDir, outDir) {
  const settings = pick(readObject(join(agentDir, "settings.json")), SHARED_SETTINGS);
  const providers = shareableProviders(readObject(join(agentDir, "models.json")).providers);

  mkdirSync(outDir, { recursive: true });
  chmodSync(outDir, 0o700);
  const extensions = join(outDir, "extensions");
  const next = `${extensions}.next`;
  rmSync(next, { recursive: true, force: true });
  copyExtensions(join(agentDir, "extensions"), next);
  rmSync(extensions, { recursive: true, force: true });
  renameSync(next, extensions);

  writeJson(join(outDir, "settings.json"), settings);
  writeJson(join(outDir, "models.json"), { providers });
  const instructions = join(agentDir, "CLAUDE.md");
  if (existsSync(instructions)) {
    copyFileSync(instructions, join(outDir, "CLAUDE.md"));
  } else {
    rmSync(join(outDir, "CLAUDE.md"), { force: true });
  }
}

/** Merges a mounted host config into Pi's config directory; without one, does nothing. */
export function applyHostConfig(hostDir, configDir) {
  if (!existsSync(join(hostDir, "settings.json"))) {
    return;
  }
  mkdirSync(configDir, { recursive: true });
  const settingsPath = join(configDir, "settings.json");
  const settings = readSettings(settingsPath);
  const own = Array.isArray(settings.extensions) ? settings.extensions : [];
  writeJson(settingsPath, {
    ...settings,
    ...readObject(join(hostDir, "settings.json")),
    extensions: [...new Set([...own, join(hostDir, "extensions")])],
  });

  // A hosted session never reaches the oMLX step that rewrites models.json, so the
  // shared providers are written here and carried over there.
  const modelsPath = join(configDir, "models.json");
  const { omlx } = readSettings(modelsPath).providers ?? {};
  writeJson(modelsPath, { providers: { ...hostProviders(hostDir), ...(omlx ? { omlx } : {}) } });
  chmodSync(modelsPath, 0o600);

  if (existsSync(join(hostDir, "CLAUDE.md"))) {
    copyFileSync(join(hostDir, "CLAUDE.md"), join(configDir, "CLAUDE.md"));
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
