/**
 * User configuration file: ~/.warden/config.json holds one section per model
 * endpoint — `warden`, `bookkeeper`, `embedder` — and every section has the
 * same three required fields: baseUrl, model and apiKey. Nothing about a
 * provider lives in code: point `baseUrl` at any OpenAI-compatible server
 * and it works. The key may sit in the file as a literal, and the
 * conventional form is a reference — `"${DEEPSEEK_API_KEY}"` — substituted
 * from the environment (and never written back), so the file itself can be
 * shared without carrying a credential.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * One model endpoint. Every section has exactly these three fields, all
 * required, and nothing is filled in from anywhere else — a section names
 * the server, the model and the key it uses, or it is an error.
 */
export interface EndpointSection {
  /** OpenAI-compatible base URL, e.g. "https://api.deepseek.com/v1". */
  baseUrl: string;
  /** The model id sent to the endpoint. */
  model: string;
  /** Sent as a bearer token; "" means none. "${VAR}" reads VAR from the environment. */
  apiKey: string;
}

/** The three roles a config section can configure, and the environment prefix each answers to. */
export const ROLE_ENV = { warden: "WARDEN", bookkeeper: "BOOKKEEPER", embedder: "EMBEDDER" } as const;
export type ConfigRole = keyof typeof ROLE_ENV;

/** Everything the config file may set. The three model sections are required. */
export interface WardenConfig {
  /** The Warden itself: the model that narrates and calls the tools. */
  warden?: EndpointSection | undefined;
  /**
   * The bookkeeper split: a second, cheap model that owns state bookkeeping
   * (HP after rolls, inventory, NPC disposition) so the Warden's context
   * carries only narrative and mechanical calls. A model here turns the
   * split on; leaving the section out keeps the unified mode.
   */
  bookkeeper?: EndpointSection | undefined;
  /** A small embedding model for semantic fact recall; leaving it out keeps keyword recall. */
  embedder?: EndpointSection | undefined;
  savesDir?: string | undefined;
  scenariosDir?: string | undefined;
  contentDir?: string | undefined;
  debug?: boolean | undefined;
  host?: string | undefined;
  port?: number | undefined;
}

/** A config file exists but cannot be used; the message names the file and why. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const CONFIG_FILE = path.join(".warden", "config.json");

/** The keys a config file may set; anything else is rejected. */
const KNOWN_KEYS = ["warden", "bookkeeper", "embedder", "savesDir", "scenariosDir", "contentDir", "debug", "host", "port"] as const;

/** Settings that used to sit at the top level; the error says where each one went. */
const LEGACY_TOP_LEVEL_KEYS = [
  "provider",
  "model",
  "baseUrl",
  "apiKey",
  "api_key",
  "key",
  "token",
  "apiKeyEnv",
  "timeoutMs",
  "embeddingProvider",
  "embeddingModel",
  "store",
] as const;

/** The fields every endpoint section requires — one shape for all three roles. */
const ENDPOINT_KEYS = ["baseUrl", "model", "apiKey"] as const;

/** A `${VAR}` reference inside a string value. */
const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** USERPROFILE is the home on Windows; everywhere else it is HOME. */
function homeDir(env: NodeJS.ProcessEnv): string | undefined {
  return process.platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME;
}

/** Where the config file lives for this environment; undefined means no file. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.WARDEN_CONFIG;
  if (override) {
    // A relative override resolves against the working directory.
    return path.isAbsolute(override) ? override : path.resolve(process.cwd(), override);
  }
  const home = homeDir(env);
  return home ? path.join(home, CONFIG_FILE) : undefined;
}

/** Expand a leading ~ or ~/ to the user's home directory. */
function expandHome(value: string, env: NodeJS.ProcessEnv): string {
  const home = homeDir(env);
  if (home === undefined) return value;
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/** Levenshtein distance, for a "did you mean" on a misspelled key. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const substituted = (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row[j] = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, substituted);
    }
    prev = row;
  }
  return prev[b.length] ?? 0;
}

/** The nearest candidate within two edits — one typo ("bookeeper") still resolves. */
function closeTo(value: string, candidates: readonly string[]): string | undefined {
  return candidates.find((candidate) => Math.abs(candidate.length - value.length) <= 2 && editDistance(candidate, value) <= 2);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function fail(file: string, key: string, expected: string): never {
  throw new ConfigError(`${file}: config key '${key}' must be ${expected}`);
}

/**
 * Replace every `${VAR}` in a config string with the environment variable of
 * that name. An unset variable is an error rather than an empty string: a
 * typo'd key name should say so at load, not surface as a 401 later.
 */
function interpolate(file: string, key: string, value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(ENV_REF, (_match, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) {
      throw new ConfigError(`${file}: '${key}' refers to \${${name}}, but ${name} is not set`);
    }
    return resolved;
  });
}

/**
 * One role's section: an object with the endpoint fields and nothing else.
 * The same parser serves warden, bookkeeper and embedder, which is what
 * keeps the three shapes from drifting apart.
 */
function parseEndpointSection(file: string, role: ConfigRole, value: unknown, env: NodeJS.ProcessEnv): EndpointSection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(file, role, `an object with ${ENDPOINT_KEYS.join(", ")}`);
  }
  const given = value as Record<string, unknown>;
  const missing = ENDPOINT_KEYS.filter((k) => !Object.hasOwn(given, k));
  if (missing.length > 0) {
    throw new ConfigError(
      `${file}: the "${role}" section is missing ${missing.join(", ")} — every model section has ` +
        `baseUrl, model and apiKey (apiKey may be "")`,
    );
  }
  for (const k of Object.keys(given)) {
    if (!(ENDPOINT_KEYS as readonly string[]).includes(k)) {
      throw new ConfigError(`${file}: unknown config key '${role}.${k}' — allowed keys: ${ENDPOINT_KEYS.join(", ")}`);
    }
  }

  const baseUrl = given.baseUrl;
  if (!nonEmptyString(baseUrl)) fail(file, `${role}.baseUrl`, "a non-empty string");
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
  } catch {
    fail(file, `${role}.baseUrl`, "an http(s) URL, e.g. https://api.example.com/v1");
  }
  if (!nonEmptyString(given.model)) fail(file, `${role}.model`, "a non-empty string");
  if (typeof given.apiKey !== "string") fail(file, `${role}.apiKey`, 'a string — "" when the endpoint takes no key');

  return {
    baseUrl: interpolate(file, `${role}.baseUrl`, baseUrl, env),
    model: interpolate(file, `${role}.model`, given.model, env),
    apiKey: interpolate(file, `${role}.apiKey`, given.apiKey, env),
  };
}

/** Read and validate one config file. A missing or empty file is no settings. */
function parseConfig(file: string, env: NodeJS.ProcessEnv): WardenConfig {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    // No file is the normal case: no settings, not an error.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ConfigError(`${file}: cannot read config file — ${(err as Error).message}`);
  }
  if (raw.trim() === "") return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`${file}: invalid JSON — ${(err as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    const kind = parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed;
    throw new ConfigError(`${file}: config must be a JSON object of settings, not ${kind}`);
  }

  const cfg: WardenConfig = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if ((LEGACY_TOP_LEVEL_KEYS as readonly string[]).includes(key)) {
      const where =
        key === "store"
          ? "the store is always SQLite — remove 'store'"
          : key.startsWith("embedding")
            ? `use the "embedder" section: {"embedder": {"baseUrl": ..., "model": ...}}`
            : key === "provider"
              ? `there is no provider name — every model section carries its own baseUrl, model and apiKey, e.g. {"warden": {"baseUrl": ..., "model": ...}}`
              : key === "timeoutMs"
                ? "timeouts are built in (120 s warden, 30 s bookkeeper, 20 s embedder) — remove 'timeoutMs'"
                : `use a model section: {"warden": {"${key === "apiKeyEnv" ? "apiKey" : key}": ...}}`;
      throw new ConfigError(`${file}: '${key}' is no longer a top-level setting — ${where}`);
    }
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
      const hint = closeTo(key, KNOWN_KEYS);
      throw new ConfigError(
        `${file}: unknown config key '${key}'${hint ? ` — did you mean '${hint}'?` : ""} — allowed keys: ${KNOWN_KEYS.join(", ")}`,
      );
    }
    switch (key) {
      case "warden":
      case "bookkeeper":
      case "embedder": {
        cfg[key] = parseEndpointSection(file, key, value, env);
        break;
      }
      case "port": {
        if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
          fail(file, key, "an integer between 1 and 65535");
        }
        cfg.port = value;
        break;
      }
      case "debug": {
        if (typeof value !== "boolean") fail(file, key, "true or false");
        cfg.debug = value;
        break;
      }
      // Paths get ~ expansion before they are handed out.
      case "savesDir":
      case "scenariosDir":
      case "contentDir": {
        if (!nonEmptyString(value)) fail(file, key, "a non-empty string");
        cfg[key] = expandHome(value, env);
        break;
      }
      case "host": {
        if (!nonEmptyString(value)) fail(file, key, "a non-empty string");
        cfg[key] = value;
        break;
      }
    }
  }
  const missingSections = (["warden", "bookkeeper", "embedder"] as const).filter((role) => cfg[role] === undefined);
  if (missingSections.length > 0) {
    throw new ConfigError(
      `${file}: the config file needs ${missingSections.length === 1 ? "a" : ""} ${missingSections.map((r) => `"${r}"`).join(", ")} ` +
        `section${missingSections.length === 1 ? "" : "s"} — every role has {"baseUrl": ..., "model": ..., "apiKey": ...}; ` +
        `there is no fallback and no role is optional`,
    );
  }
  return cfg;
}

/**
 * Parsed configs cached for the life of the process. Parsing depends on the
 * environment (a path field's leading ~ expands against the home directory,
 * and ${VAR} references read it), so the key is the file path and the home
 * together — not the path alone.
 */
const cache = new Map<string, WardenConfig>();

/** Forget the cache — tests rewrite config files at the same paths. */
export function resetUserConfigCache(): void {
  cache.clear();
}

/** Load the user's config: {} when there is no usable file. Throws ConfigError on a broken one. */
export function loadUserConfig(env: NodeJS.ProcessEnv = process.env): WardenConfig {
  const file = userConfigPath(env);
  if (file === undefined) return {};
  const key = `${file}\u0000${homeDir(env) ?? ""}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const cfg = parseConfig(file, env);
  cache.set(key, cfg);
  return cfg;
}

type ConfigKey = keyof WardenConfig;

/**
 * One setting, three sources: the environment variable when set and
 * non-empty, else the config file's value as a string (path fields already
 * expanded), else undefined for the caller's own default.
 */
export function userPref(key: ConfigKey, envName: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[envName];
  if (fromEnv) return fromEnv;
  const value = loadUserConfig(env)[key];
  return value === undefined ? undefined : String(value);
}
