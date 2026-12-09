/**
 * A secondary model endpoint — the bookkeeper or the embedder — resolved from
 * its section of the config file and its environment variables. It has the
 * same shape as the Warden's own section (provider, model, baseUrl, apiKeyEnv,
 * timeoutMs) and one convenience: a model named without a provider borrows the
 * Warden's provider and, when it is that same provider, the Warden's base URL
 * and key. null means the role is off.
 *
 * Environment, per role: BOOKKEEPER_* or EMBEDDER_* for PROVIDER, MODEL,
 * API_BASE, API_KEY and TIMEOUT_MS, each beating the file. A key comes from
 * the section's apiKeyEnv variable, then the role's own variable, then
 * WARDEN_API_KEY, then the provider's — the same precedence the Warden's
 * section follows, and never from the file itself.
 */
import { loadUserConfig, PROVIDERS, userConfigPath, type EndpointSection, type ProviderName } from "../config.js";

export type EndpointRole = "bookkeeper" | "embedder";

/** What a secondary model needs to be called: the same fields as the Warden's `LlmConfig`. */
export interface EndpointConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number | undefined;
}

/** The config names a secondary model that cannot be used; the message says what to add. */
export class EndpointConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointConfigError";
  }
}

/**
 * A secondary model is expected to answer quickly: the bookkeeper runs after
 * the narration with the commit held open, the embedder between turns.
 */
export const DEFAULT_ENDPOINT_TIMEOUT_MS: Record<EndpointRole, number> = {
  bookkeeper: 30_000,
  embedder: 20_000,
};

export function resolveEndpoint(role: EndpointRole, env: NodeJS.ProcessEnv = process.env): EndpointConfig | null {
  const PREFIX = role.toUpperCase();
  const file = loadUserConfig(env);
  const section: EndpointSection | undefined = file[role];
  const model = env[`${PREFIX}_MODEL`] || section?.model;
  const explicit = env[`${PREFIX}_PROVIDER`] || section?.provider;
  if (!model && !explicit) return null;

  // With no provider named anywhere, the key that answers picks the preset —
  // the warden's own rule, so a role can be switched on from the environment alone.
  const impliedProvider = env.DEEPSEEK_API_KEY ? "deepseek" : env.OPENROUTER_API_KEY ? "openrouter" : env.WARDEN_API_KEY ? "openai" : undefined;
  const mainProvider = env.WARDEN_PROVIDER || file.warden?.provider || impliedProvider;
  const providerName = explicit || mainProvider;
  if (providerName === undefined) {
    throw new EndpointConfigError(
      `the ${role} model '${model}' has no provider — set "provider" in the "${role}" section (or ${PREFIX}_PROVIDER), or give the warden one to borrow`,
    );
  }
  if (!Object.hasOwn(PROVIDERS, providerName)) {
    throw new EndpointConfigError(
      `unknown ${role} provider '${providerName}' — expected one of: ${Object.keys(PROVIDERS).join(", ")}`,
    );
  }
  if (!model) {
    throw new EndpointConfigError(
      `no ${role} model set — add "model" to the "${role}" section of ${userConfigPath(env) ?? "the config file"} or set ${PREFIX}_MODEL`,
    );
  }
  const provider = providerName as ProviderName;
  const preset = PROVIDERS[provider];

  // The warden's base URL and key belong to the warden's provider; a section
  // borrows them only while it uses that same provider.
  const warden = file.warden ?? {};
  const sharesProvider = provider === mainProvider;
  const baseUrl = env[`${PREFIX}_API_BASE`] ?? section?.baseUrl ?? (sharesProvider ? (env.WARDEN_API_BASE ?? warden.baseUrl) : undefined) ?? preset.baseUrl;
  const wardenKey =
    (warden.apiKeyEnv ? env[warden.apiKeyEnv] : undefined) ??
    (mainProvider && Object.hasOwn(PROVIDERS, mainProvider) ? env[PROVIDERS[mainProvider as ProviderName].keyEnv] : undefined);
  const apiKey =
    (section?.apiKeyEnv ? env[section.apiKeyEnv] : undefined) ??
    env[`${PREFIX}_API_KEY`] ??
    env.WARDEN_API_KEY ??
    (sharesProvider ? wardenKey : undefined) ??
    env[preset.keyEnv] ??
    "";

  const timeout = env[`${PREFIX}_TIMEOUT_MS`]
    ? Number(env[`${PREFIX}_TIMEOUT_MS`])
    : section?.timeoutMs !== undefined
      ? Number(section.timeoutMs)
      : DEFAULT_ENDPOINT_TIMEOUT_MS[role];
  return { baseUrl, apiKey, model, timeoutMs: Number.isFinite(timeout) ? timeout : undefined };
}
