import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConfigError, loadUserConfig, resetUserConfigCache } from "../src/config.js";
import {
  cosine,
  EmbeddingConfigError,
  HttpEmbedder,
  resolveEmbeddingConfig,
  resolveEmbedder,
  roundVector,
} from "../src/agent/embeddings.js";

const dir = mkdtempSync(path.join(tmpdir(), "warden-embeddings-"));
const file = path.join(dir, "config.json");
/** An environment that reads only the test's config file — never the user's. */
const env = (extra: Record<string, string> = {}) => ({ WARDEN_CONFIG: file, ...extra });
const write = (cfg: Record<string, unknown>) => writeFileSync(file, JSON.stringify(cfg));

afterEach(() => {
  resetUserConfigCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveEmbeddingConfig", () => {
  it("is off when nothing names an embedding model", () => {
    write({ provider: "deepseek", model: "deepseek-flash" });
    expect(resolveEmbeddingConfig(env({ DEEPSEEK_API_KEY: "sk" }))).toBeNull();
  });

  it("an embedding model alone uses the Warden's own provider, base URL and key", () => {
    write({ provider: "deepseek", baseUrl: "https://file.test/v1", model: "deepseek-flash", embeddingModel: "emb-1" });
    expect(resolveEmbeddingConfig(env({ DEEPSEEK_API_KEY: "sk" }))).toEqual({
      baseUrl: "https://file.test/v1",
      apiKey: "sk",
      model: "emb-1",
      timeoutMs: undefined,
    });
  });

  it("a separate embedding provider uses its own base URL, and the environment wins", () => {
    write({ provider: "deepseek", baseUrl: "https://file.test/v1", embeddingProvider: "lmstudio", embeddingModel: "local-emb" });
    expect(resolveEmbeddingConfig(env({ DEEPSEEK_API_KEY: "sk" }))).toMatchObject({
      baseUrl: "http://localhost:1234/v1",
      apiKey: "",
      model: "local-emb",
    });
    expect(resolveEmbeddingConfig(env({ WARDEN_EMBEDDING_MODEL: "other-emb", WARDEN_EMBEDDING_API_BASE: "http://x.test/v1" }))).toMatchObject({
      baseUrl: "http://x.test/v1",
      model: "other-emb",
    });
  });

  it("the key comes from the environment only: WARDEN_EMBEDDING_API_KEY, then WARDEN_API_KEY, then the provider's variable", () => {
    write({ provider: "openai", embeddingModel: "emb" });
    expect(resolveEmbeddingConfig(env({ OPENAI_API_KEY: "own" }))!.apiKey).toBe("own");
    expect(resolveEmbeddingConfig(env({ OPENAI_API_KEY: "own", WARDEN_API_KEY: "shared" }))!.apiKey).toBe("shared");
    expect(resolveEmbeddingConfig(env({ OPENAI_API_KEY: "own", WARDEN_API_KEY: "shared", WARDEN_EMBEDDING_API_KEY: "embed" }))!.apiKey).toBe("embed");
  });

  it("names what is missing: a provider without a model, a model without a provider, an unknown provider", () => {
    write({ embeddingProvider: "lmstudio" });
    expect(() => resolveEmbeddingConfig(env())).toThrow(EmbeddingConfigError);
    expect(() => resolveEmbeddingConfig(env())).toThrow(/no embedding model set/);
    resetUserConfigCache(); // the file is cached per path: a rewrite must be re-read
    write({ embeddingModel: "emb" });
    expect(() => resolveEmbeddingConfig(env())).toThrow(/has no provider/);
    resetUserConfigCache();
    // In the file, a bad provider is rejected by the config parser itself.
    write({ embeddingProvider: "bogus", embeddingModel: "emb" });
    expect(() => resolveEmbeddingConfig(env())).toThrow(/unknown embeddingProvider 'bogus'/);
    resetUserConfigCache();
    write({});
    // From the environment, nothing validates it first — the resolver has to.
    expect(() => resolveEmbeddingConfig(env({ WARDEN_EMBEDDING_PROVIDER: "bogus", WARDEN_EMBEDDING_MODEL: "emb" }))).toThrow(
      /unknown embedding provider 'bogus'/,
    );
  });

  it("resolveEmbedder builds the client or stays null", () => {
    write({ provider: "lmstudio", embeddingModel: "local-emb" });
    expect(resolveEmbedder(env())?.model).toBe("local-emb");
    resetUserConfigCache();
    write({});
    expect(resolveEmbedder(env())).toBeNull();
  });

  it("the config file validates the new keys like the others", () => {
    write({ embeddingProvider: "bogus" });
    expect(() => loadUserConfig(env())).toThrow(ConfigError);
    resetUserConfigCache();
    write({ embeddingModel: 5 });
    expect(() => loadUserConfig(env())).toThrow(/embeddingModel/);
    resetUserConfigCache();
    write({ embeddingModel: "emb", embeddingProvider: "openai" });
    expect(loadUserConfig(env())).toMatchObject({ embeddingModel: "emb", embeddingProvider: "openai" });
  });
});

describe("HttpEmbedder", () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  it("posts to <base>/embeddings with the key, and returns the vectors in input order", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const embedder = new HttpEmbedder({ baseUrl: "https://api.test/v1/", apiKey: "sk", model: "emb", timeoutMs: undefined });
    expect(await embedder.embed(["a", "b"])).toEqual([[1, 0], [0, 1]]);
    expect(calls[0]!.url).toBe("https://api.test/v1/embeddings");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ model: "emb", input: ["a", "b"] });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer sk");
  });

  it("sends no Authorization without a key (LM Studio), and throws on a failed or malformed endpoint", async () => {
    let reply = { status: 200, body: JSON.stringify({ data: [{ embedding: [1] }] }) };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => new Response(reply.body, { status: reply.status })) as unknown as typeof fetch;
    const embedder = new HttpEmbedder({ baseUrl: "http://localhost:1234/v1", apiKey: "", model: "emb", timeoutMs: undefined });
    expect(await embedder.embed(["one"])).toEqual([[1]]);
    reply = { status: 503, body: JSON.stringify({ error: "No models loaded" }) };
    await expect(embedder.embed(["one"])).rejects.toThrow(/failed \(503\).*No models loaded/);
    reply = { status: 200, body: JSON.stringify({ data: [] }) };
    await expect(embedder.embed(["one", "two"])).rejects.toThrow(/malformed/);
  });
});

describe("HttpEmbedder — model identity", () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });
  const serve = (model: string | undefined) => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ...(model ? { model } : {}), data: [{ embedding: [1] }] }), { status: 200 })) as unknown as typeof fetch;
  };
  const embedder = new HttpEmbedder({ baseUrl: "http://localhost:1234/v1", apiKey: "", model: "text-embedding-nomic-embed-text-v2-moe", timeoutMs: undefined });

  it("accepts the configured model, a dated snapshot of it, or a response that names none", async () => {
    serve("text-embedding-nomic-embed-text-v2-moe");
    expect(await embedder.embed(["x"])).toEqual([[1]]);
    serve("text-embedding-nomic-embed-text-v2-moe:abc123");
    expect(await embedder.embed(["x"])).toEqual([[1]]);
    serve(undefined);
    expect(await embedder.embed(["x"])).toEqual([[1]]);
  });

  it("refuses a different model — LM Studio serves whichever embedding model is loaded", async () => {
    serve("lfm2.5-embedding-350m");
    await expect(embedder.embed(["x"])).rejects.toThrow(/embedded with 'lfm2\.5-embedding-350m', not 'text-embedding-nomic/);
  });
});

describe("vector helpers", () => {
  it("cosine is 1 for the same direction, 0 for orthogonal or mismatched vectors", () => {
    expect(cosine([2, 0], [3, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([1, 0], [1])).toBe(0);
    expect(roundVector([0.123456789, -1])).toEqual([0.12346, -1]);
  });
});
