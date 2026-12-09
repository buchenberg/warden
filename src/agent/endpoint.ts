/**
 * A secondary model endpoint — the bookkeeper or the embedder — resolved from
 * its section of the config file. The section has exactly the same shape as
 * the Warden's own (baseUrl, model, apiKey), every field required: nothing is
 * borrowed from the Warden and nothing comes from the environment. A role is
 * off when its section is absent, and a section that names a server but no
 * model is a config error rather than a silently disabled role.
 */
import { loadUserConfig } from "../config.js";

export type EndpointRole = "bookkeeper" | "embedder";

/** What a secondary model needs to be called: the same fields as the Warden's `LlmConfig`. */
export interface EndpointConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number | undefined;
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
  const file = loadUserConfig(env);
  const section = file[role];
  // Absent means off; present means complete — parseConfig guarantees every
  // field, so there is nothing to borrow and nothing to default but the timeout.
  if (section === undefined) return null;
  return {
    baseUrl: section.baseUrl,
    apiKey: section.apiKey,
    model: section.model,
    timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS[role],
  };
}
