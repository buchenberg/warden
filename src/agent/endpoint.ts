/**
 * A secondary model endpoint — the bookkeeper or the embedder — resolved from
 * its section of the config file and its environment variables. The section
 * has exactly the same shape as the Warden's own (baseUrl, model, apiKey,
 * timeoutMs), and one convenience: a field the section leaves out is
 * borrowed from the Warden's, so naming just a `model` points the role at
 * the Warden's server with the Warden's key. null means the role is off.
 *
 * Environment, per role: BOOKKEEPER_* or EMBEDDER_* for API_BASE, MODEL,
 * API_KEY and TIMEOUT_MS, each beating the file's section. A section's
 * empty apiKey means "no key" and stops the borrow chain there.
 */
import { loadUserConfig, userConfigPath, type EndpointSection } from "../config.js";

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
  const where = userConfigPath(env) ?? "the config file";

  // A model is what turns a role on; nothing is called without one.
  const model = (env[`${PREFIX}_MODEL`] || undefined) ?? section?.model;
  if (model === undefined) {
    const configured = section !== undefined && Object.keys(section).length > 0;
    if (configured) {
      throw new EndpointConfigError(
        `the "${role}" section in ${where} has no model — set "model" there or ${PREFIX}_MODEL (or remove the section to keep the role off)`,
      );
    }
    return null;
  }

  const warden = file.warden ?? {};
  const baseUrl =
    (env[`${PREFIX}_API_BASE`] || undefined) ?? section?.baseUrl ?? (env.WARDEN_API_BASE || undefined) ?? warden.baseUrl;
  if (baseUrl === undefined) {
    throw new EndpointConfigError(
      `no ${role} baseUrl — set "baseUrl" in the "${role}" section of ${where}, or ${PREFIX}_API_BASE (it borrows the warden's when it has one)`,
    );
  }

  // Same three sources as the warden's own key: the role's variable, then the
  // section, then the Warden's. A section's "" is a deliberate "no key".
  const envKey = env[`${PREFIX}_API_KEY`] || undefined;
  const apiKey = envKey ?? (section?.apiKey !== undefined ? section.apiKey : (env.WARDEN_API_KEY || warden.apiKey) ?? "");

  const timeoutEnv = env[`${PREFIX}_TIMEOUT_MS`];
  const timeout = timeoutEnv
    ? Number(timeoutEnv)
    : section?.timeoutMs !== undefined
      ? section.timeoutMs
      : DEFAULT_ENDPOINT_TIMEOUT_MS[role];
  return { baseUrl, apiKey, model, timeoutMs: Number.isFinite(timeout) ? timeout : undefined };
}
