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

/** Everything the config file may set. All fields are optional. */
export interface WardenConfig {
  provider?: ProviderName | undefined;
  model?: string | undefined;
  /** A second, small model for fact recall; optional — without one, recall is keyword-only. */
  embeddingProvider?: ProviderName | undefined;
  embeddingModel?: string | undefined;
  baseUrl?: string | undefined;
  /** Environment variable holding the API key — the key itself never lives here. */
  apiKeyEnv?: string | undefined;
  timeoutMs?: number | undefined;
  savesDir?: string | undefined;
  scenariosDir?: string | undefined;
  contentDir?: string | undefined;
  debug?: boolean | undefined;
  host?: string | undefined;
  port?: number | undefined;
  /**
   * The bookkeeper split: a second, cheap model that owns state bookkeeping
   * (HP after rolls, inventory, NPC disposition, durable facts) so the
   * Warden's context carries only narrative and mechanical calls. Setting
   * a model here turns the split on; leaving it out keeps the unified mode.
   */
  bookkeeper?: BookkeeperConfig | undefined;
}

/** The `bookkeeper` section of the config file. All fields are optional. */
export interface BookkeeperConfig {
  model?: string | undefined;
  baseUrl?: string | undefined;
  /** Environment variable holding the API key; defaults to the main model's key. */
  apiKeyEnv?: string | undefined;
  timeoutMs?: number | undefined;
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
const KNOWN_KEYS = [
  "provider",
  "model",
  "embeddingProvider",
  "embeddingModel",
  "baseUrl",
  "apiKeyEnv",
  "timeoutMs",
  "savesDir",
  "scenariosDir",
  "contentDir",
  "debug",
  "host",
  "port",
  "bookkeeper",
] as const;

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
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`${file}: unknown config key '${key}' — allowed keys: ${KNOWN_KEYS.join(", ")}`);
    }
    switch (key) {
      case "provider": {
        if (typeof value !== "string" || !Object.hasOwn(PROVIDERS, value)) {
          throw new ConfigError(
            `${file}: unknown provider '${String(value)}' — expected one of: ${Object.keys(PROVIDERS).join(", ")}`,
          );
        }
        cfg.provider = value as ProviderName;
        break;
      }
      case "embeddingProvider": {
        if (typeof value !== "string" || !Object.hasOwn(PROVIDERS, value)) {
          throw new ConfigError(
            `${file}: unknown embeddingProvider '${String(value)}' — expected one of: ${Object.keys(PROVIDERS).join(", ")}`,
          );
        }
        cfg.embeddingProvider = value as ProviderName;
        break;
      }
      case "timeoutMs": {
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          fail(file, key, "a positive finite number");
        }
        cfg.timeoutMs = value;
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
      case "model":
      case "embeddingModel":
      case "baseUrl":
      case "apiKeyEnv":
      case "host": {
        if (!nonEmptyString(value)) fail(file, key, "a non-empty string");
        cfg[key] = value;
        break;
      }
      case "bookkeeper": {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          fail(file, key, "an object with model, baseUrl, apiKeyEnv, timeoutMs");
        }
        const section: BookkeeperConfig = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if ((KEY_FIELDS as readonly string[]).includes(k)) {
            throw new ConfigError(
              `${file}: 'bookkeeper.${k}' must not be set in the config file — API keys come from the environment`,
            );
          }
          switch (k) {
            case "model":
            case "baseUrl":
            case "apiKeyEnv": {
              if (!nonEmptyString(v)) fail(file, `bookkeeper.${k}`, "a non-empty string");
              section[k] = v;
              break;
            }
            case "timeoutMs": {
              if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
                fail(file, "bookkeeper.timeoutMs", "a positive finite number");
              }
              section.timeoutMs = v;
              break;
            }
            default:
              throw new ConfigError(
                `${file}: unknown config key 'bookkeeper.${k}' — allowed keys: model, baseUrl, apiKeyEnv, timeoutMs`,
              );
          }
        }
        cfg.bookkeeper = section;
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
