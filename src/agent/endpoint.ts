/**
 * A secondary model endpoint — the bookkeeper or the embedder — resolved from
 * its section of the config file. The section has exactly the same shape as
 * the Warden's own (baseUrl, model, apiKey), every field required: nothing is
 * borrowed from the Warden's). The file must have the section — parseConfig
 * requires all three roles, so a missing section here means there is no
 * config file at all, which is an error rather than a silent fallback.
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

export function resolveEndpoint(role: EndpointRole, env: NodeJS.ProcessEnv = process.env): EndpointConfig {
  const file = loadUserConfig(env);
  const section = file[role];
  // parseConfig requires every role; absent here means there was no config
  // file at all, which the caller must not paper over with a substitute.
  if (section === undefined) {
    throw new Error(`no "${role}" section — every role needs {baseUrl, model, apiKey} in ~/.warden/config.json`);
  }
  return {
    baseUrl: section.baseUrl,
    apiKey: section.apiKey,
    model: section.model,
    timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS[role],
  };
}
