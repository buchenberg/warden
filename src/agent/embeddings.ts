/**
 * Embeddings for fact recall: a second, small model whose only job is to say
 * how close two pieces of text are. It is configured apart from the Warden's
 * own model — a 379 MB local model can serve a hosted Warden — and it is
 * always optional: with none configured, or when the endpoint fails, recall
 * falls back to the keyword rule and the turn proceeds.
 */
import { loadUserConfig, PROVIDERS, userConfigPath, type ProviderName } from "../config.js";

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number | undefined;
}

/** The config names an embedding setup that cannot be used; the message says what to add. */
export class EmbeddingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingConfigError";
  }
}

function isProviderName(name: string): name is ProviderName {
  return Object.hasOwn(PROVIDERS, name);
}

/**
 * Where embeddings come from: `embeddingProvider` + `embeddingModel` in the
 * config file, or WARDEN_EMBEDDING_PROVIDER / WARDEN_EMBEDDING_MODEL. A model
 * with no provider named uses the Warden's own provider and base URL. Keys
 * come from the environment only: WARDEN_EMBEDDING_API_KEY, WARDEN_API_KEY,
 * or the provider's own variable. null means semantic recall is off.
 */
export function resolveEmbeddingConfig(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig | null {
  const file = loadUserConfig(env);
  const model = env.WARDEN_EMBEDDING_MODEL || file.embeddingModel;
  const mainProvider = env.WARDEN_PROVIDER || file.provider;
  const explicit = env.WARDEN_EMBEDDING_PROVIDER || file.embeddingProvider;
  if (!model && !explicit) return null;

  const providerName = explicit || mainProvider;
  if (providerName === undefined) {
    throw new EmbeddingConfigError(
      `embedding model '${model}' has no provider — set embeddingProvider (or WARDEN_EMBEDDING_PROVIDER) alongside it`,
    );
  }
  if (!isProviderName(providerName)) {
    throw new EmbeddingConfigError(
      `unknown embedding provider '${providerName}' — expected one of: ${Object.keys(PROVIDERS).join(", ")}`,
    );
  }
  if (!model) {
    const file = userConfigPath(env);
    throw new EmbeddingConfigError(
      `no embedding model set — add "embeddingModel" to ${file ?? "the config file"} or set WARDEN_EMBEDDING_MODEL`,
    );
  }
  const preset = PROVIDERS[providerName];
  // The file's baseUrl belongs to the Warden's provider; it only applies when the embedder shares it.
  const baseUrl =
    env.WARDEN_EMBEDDING_API_BASE ?? (providerName === mainProvider ? file.baseUrl : undefined) ?? preset.baseUrl;
  const apiKey = env.WARDEN_EMBEDDING_API_KEY ?? env.WARDEN_API_KEY ?? env[preset.keyEnv] ?? "";
  return { baseUrl, apiKey, model, timeoutMs: env.WARDEN_EMBEDDING_TIMEOUT_MS ? Number(env.WARDEN_EMBEDDING_TIMEOUT_MS) : undefined };
}

/** Anything that can turn text into vectors. Throws on failure; the caller falls back. */
export interface Embedder {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** An OpenAI-compatible /embeddings endpoint (LM Studio, OpenAI, OpenRouter, …). */
export class HttpEmbedder implements Embedder {
  constructor(private readonly cfg: EmbeddingConfig) {}

  get model(): string {
    return this.cfg.model;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.cfg.baseUrl.replace(/\/+$/, "")}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.cfg.model, input: texts }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`embeddings request failed (${res.status}): ${(await res.text()).slice(0, 160)}`);
      }
      const body = (await res.json()) as { model?: unknown; data?: { embedding?: unknown }[] };
      // LM Studio embeds with whichever embedding model it has loaded and
      // ignores the requested id. The response names what actually answered;
      // mixing models would corrupt every stored vector, so disagree → refuse.
      const served = typeof body.model === "string" ? body.model : undefined;
      if (served && !sameModel(served, this.cfg.model)) {
        throw new Error(
          `the endpoint embedded with '${served}', not '${this.cfg.model}' — LM Studio serves whichever embedding model is loaded; load the configured one`,
        );
      }
      const vectors = body.data?.map((d) => d.embedding) ?? [];
      if (
        vectors.length !== texts.length ||
        vectors.some((v) => !Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "number" && Number.isFinite(x)))
      ) {
        throw new Error(`embeddings response malformed: expected ${texts.length} vectors, got ${vectors.length}`);
      }
      return vectors as number[][];
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The configured embedder, or null to keep keyword recall. Throws EmbeddingConfigError on a broken setup. */
export function resolveEmbedder(env: NodeJS.ProcessEnv = process.env): Embedder | null {
  const cfg = resolveEmbeddingConfig(env);
  return cfg ? new HttpEmbedder(cfg) : null;
}

/** The served id may carry a snapshot suffix (`model:abc123`); a different name is a different model. */
function sameModel(served: string, configured: string): boolean {
  return served === configured || served.startsWith(`${configured}:`) || configured.startsWith(`${served}:`);
}

/** Cosine similarity of two equal-length vectors; 0 for anything unusable. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/** Five decimals: precise enough to rank, small enough to live in a save file. */
export function roundVector(v: readonly number[]): number[] {
  return v.map((x) => Math.round(x * 1e5) / 1e5);
}
