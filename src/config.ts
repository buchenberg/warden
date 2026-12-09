/**
 * User configuration file: ~/.warden/config.json holds the non-secret
 * settings (provider, model, paths, web surface, …). API keys never come
 * from the file — they always come from environment variables, so a config
 * file can be committed, shared, or synced without leaking credentials.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export const PROVIDERS = {
  openai:     { baseUrl: "https://api.openai.com/v1",    model: "gpt-4o-mini",                               keyEnv: "OPENAI_API_KEY",     keyRequired: true },
  // "deepseek-chat" is still served, but only as an alias the API reports back as
  // deepseek-flash. Name the real id, so a repoint is a visible change and not a silent one.
  deepseek:   { baseUrl: "https://api.deepseek.com/v1",  model: "deepseek-flash",                             keyEnv: "DEEPSEEK_API_KEY",   keyRequired: true },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "mistralai/mistral-small-3.2-24b-instruct", keyEnv: "OPENROUTER_API_KEY", keyRequired: true },
  lmstudio:   { baseUrl: "http://localhost:1234/v1",     model: undefined,                                   keyEnv: "LMSTUDIO_API_KEY",   keyRequired: false },
} as const;

export type ProviderName = keyof typeof PROVIDERS;

/**
 * One model endpoint — the same shape for every role in the config file.
 * All fields are optional; what is left out comes from the provider preset,
 * the environment, or (for the secondary roles) the Warden's own section.
 */
export interface EndpointSection {
  /** A known provider: its preset supplies the default base URL, model and key variable. */
  provider?: ProviderName | undefined;
  /** The model id sent to the provider. */
  model?: string | undefined;
  /** Overrides the provider's base URL. */
  baseUrl?: string | undefined;
  /** Environment variable holding the API key — the key itself never lives here. */
  apiKeyEnv?: string | undefined;
  /** Per-request timeout. */
  timeoutMs?: number | undefined;
}

/** The three roles a config section can configure, and the environment prefix each one answers to. */
export const ROLE_ENV = { warden: "WARDEN", bookkeeper: "BOOKKEEPER", embedder: "EMBEDDER" } as const;
export type ConfigRole = keyof typeof ROLE_ENV;

/** Everything the config file may set. All fields are optional. */
export interface WardenConfig {
  /** The Warden itself: the model that narrates and calls the tools. */
  warden?: EndpointSection | undefined;
  /**
   * The bookkeeper split: a second, cheap model that owns state bookkeeping
   * (HP after rolls, inventory, NPC disposition, durable facts) so the
   * Warden's context carries only narrative and mechanical calls. A model
   * here turns the split on; leaving the section out keeps the unified mode.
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
const LEGACY_TOP_LEVEL_KEYS = ["provider", "model", "baseUrl", "apiKeyEnv", "timeoutMs", "embeddingProvider", "embeddingModel", "store"] as const;

/** The fields every endpoint section accepts — one shape for all three roles. */
const ENDPOINT_KEYS = ["provider", "model", "baseUrl", "apiKeyEnv", "timeoutMs"] as const;

/** Fields that would smuggle a credential into the file; always rejected. */
const KEY_FIELDS = ["apiKey", "api_key", "key", "token"] as const;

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

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function fail(file: string, key: string, expected: string): never {
  throw new ConfigError(`${file}: config key '${key}' must be ${expected}`);
}

/**
 * One role's section: an object with the endpoint fields, and nothing that
 * could carry a credential. The same parser serves warden, bookkeeper and
 * embedder, which is what keeps the three shapes from drifting apart.
 */
function parseEndpointSection(file: string, role: ConfigRole, value: unknown): EndpointSection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(file, role, `an object with ${ENDPOINT_KEYS.join(", ")}`);
  }
  const section: EndpointSection = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((KEY_FIELDS as readonly string[]).includes(k)) {
      throw new ConfigError(
        `${file}: '${role}.${k}' must not be set in the config file — API keys come from the environment ` +
          `(${ROLE_ENV[role]}_API_KEY, WARDEN_API_KEY, or the variable named by apiKeyEnv)`,
      );
    }
    if (!(ENDPOINT_KEYS as readonly string[]).includes(k)) {
      throw new ConfigError(`${file}: unknown config key '${role}.${k}' — allowed keys: ${ENDPOINT_KEYS.join(", ")}`);
    }
    switch (k) {
      case "provider": {
        if (typeof v !== "string" || !Object.hasOwn(PROVIDERS, v)) {
          throw new ConfigError(`${file}: unknown ${role} provider '${String(v)}' — expected one of: ${Object.keys(PROVIDERS).join(", ")}`);
        }
        section.provider = v as ProviderName;
        break;
      }
      // JSON users write a bare number; a numeric string from a hand-edited file is accepted too.
      case "timeoutMs": {
        const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
        if (!Number.isFinite(n) || n <= 0) fail(file, `${role}.timeoutMs`, "a positive finite number");
        section.timeoutMs = n;
        break;
      }
      default: {
        if (!nonEmptyString(v)) fail(file, `${role}.${k}`, "a non-empty string");
        section[k as "model" | "baseUrl" | "apiKeyEnv"] = v;
      }
    }
  }
  return section;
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
    if ((KEY_FIELDS as readonly string[]).includes(key)) {
      throw new ConfigError(
        `${file}: '${key}' must not be set in the config file — API keys come from the environment ` +
          `(WARDEN_API_KEY, the provider's own variable, or the variable named by apiKeyEnv)`,
      );
    }
    if ((LEGACY_TOP_LEVEL_KEYS as readonly string[]).includes(key)) {
      const where =
        key === "store"
          ? "the store is always SQLite — remove 'store'"
          : key.startsWith("embedding")
            ? `use the "embedder" section: {"embedder": {"provider": ..., "model": ...}}`
            : `use the "warden" section: {"warden": {"${key}": ...}}`;
      throw new ConfigError(`${file}: '${key}' is no longer a top-level setting — ${where}`);
    }
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`${file}: unknown config key '${key}' — allowed keys: ${KNOWN_KEYS.join(", ")}`);
    }
    switch (key) {
      case "warden":
      case "bookkeeper":
      case "embedder": {
        cfg[key] = parseEndpointSection(file, key, value);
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
  return cfg;
}

/**
 * Parsed configs cached for the life of the process. Parsing depends on the
 * environment (a path field's leading ~ expands against the home directory),
 * so the key is the file path and the home together — not the path alone.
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
