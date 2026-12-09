import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetUserConfigCache } from "../src/config.js";
import { DEFAULT_ENDPOINT_TIMEOUT_MS, EndpointConfigError, resolveEndpoint } from "../src/agent/endpoint.js";
import { resolveEmbedder } from "../src/agent/embeddings.js";

const dir = mkdtempSync(path.join(tmpdir(), "warden-endpoint-"));
const file = path.join(dir, "config.json");
/** An environment that reads only the test's config file — never the user's. */
const env = (extra: Record<string, string> = {}) => ({ WARDEN_CONFIG: file, ...extra });
const write = (cfg: Record<string, unknown>) => writeFileSync(file, JSON.stringify(cfg));

afterEach(() => resetUserConfigCache());

describe("resolveEndpoint — the bookkeeper and the embedder share one shape", () => {
  it("is off when nothing names a model for the role", () => {
    write({ warden: { provider: "deepseek", model: "deepseek-flash" } });
    expect(resolveEndpoint("embedder", env({ DEEPSEEK_API_KEY: "sk" }))).toBeNull();
    expect(resolveEndpoint("bookkeeper", env({ DEEPSEEK_API_KEY: "sk" }))).toBeNull();
  });

  it("the environment alone can switch a role on — and a key picks the provider, as it does for the warden", () => {
    write({});
    expect(resolveEndpoint("bookkeeper", env({ WARDEN_API_KEY: "sk" }))).toBeNull();
    expect(resolveEndpoint("bookkeeper", env({ WARDEN_API_KEY: "sk", BOOKKEEPER_MODEL: "qwen/flash" }))).toEqual({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk",
      model: "qwen/flash",
      timeoutMs: 30_000,
    });
  });

  it("a model alone borrows the warden's provider, base URL and key", () => {
    write({ warden: { provider: "deepseek", baseUrl: "https://file.test/v1", model: "deepseek-flash" }, embedder: { model: "emb-1" } });
    expect(resolveEndpoint("embedder", env({ DEEPSEEK_API_KEY: "sk" }))).toEqual({
      baseUrl: "https://file.test/v1",
      apiKey: "sk",
      model: "emb-1",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.embedder,
    });
  });

  it("the bookkeeper does the same, with its own default timeout", () => {
    write({ warden: { provider: "lmstudio", model: "liquid/lfm2.5-1.2b" }, bookkeeper: { model: "liquid/lfm2.5-1.2b" } });
    expect(resolveEndpoint("bookkeeper", env())).toMatchObject({
      baseUrl: "http://localhost:1234/v1",
      apiKey: "",
      model: "liquid/lfm2.5-1.2b",
      timeoutMs: 30_000,
    });
  });

  it("a section with its own provider uses that provider's base URL, not the warden's", () => {
    write({ warden: { provider: "deepseek", baseUrl: "https://file.test/v1", model: "deepseek-flash" }, embedder: { provider: "lmstudio", model: "local-emb" } });
    expect(resolveEndpoint("embedder", env({ DEEPSEEK_API_KEY: "sk" }))).toMatchObject({
      baseUrl: "http://localhost:1234/v1",
      apiKey: "",
      model: "local-emb",
    });
  });

  it("the environment beats the section, field by field", () => {
    write({ warden: { provider: "deepseek", model: "deepseek-flash" }, bookkeeper: { model: "from-file", timeoutMs: 5000 } });
    expect(
      resolveEndpoint(
        "bookkeeper",
        env({ WARDEN_API_KEY: "sk", BOOKKEEPER_MODEL: "from-env", BOOKKEEPER_TIMEOUT_MS: "1500", BOOKKEEPER_API_BASE: "https://env.test/v1" }),
      ),
    ).toMatchObject({ model: "from-env", timeoutMs: 1500, baseUrl: "https://env.test/v1", apiKey: "sk" });
  });

  it("the key comes from the environment only: apiKeyEnv, then the role's variable, then WARDEN_API_KEY, then the provider's", () => {
    write({ warden: { provider: "openai", model: "gpt-4o-mini" }, embedder: { model: "emb" } });
    expect(resolveEndpoint("embedder", env({ OPENAI_API_KEY: "own" }))!.apiKey).toBe("own");
    expect(resolveEndpoint("embedder", env({ OPENAI_API_KEY: "own", WARDEN_API_KEY: "shared" }))!.apiKey).toBe("shared");
    expect(resolveEndpoint("embedder", env({ OPENAI_API_KEY: "own", WARDEN_API_KEY: "shared", EMBEDDER_API_KEY: "role" }))!.apiKey).toBe("role");
    resetUserConfigCache();
    write({
      warden: { provider: "deepseek", model: "deepseek-flash" },
      bookkeeper: { model: "qwen3.7-flash", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "BAILIAN_KEY", timeoutMs: 5000 },
    });
    expect(resolveEndpoint("bookkeeper", env({ DEEPSEEK_API_KEY: "main-key", WARDEN_API_KEY: "shared", BAILIAN_KEY: "bk-key" }))).toMatchObject({
      apiKey: "bk-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen3.7-flash",
      timeoutMs: 5000,
    });
  });

  it("a key is never borrowed across providers", () => {
    write({ warden: { provider: "deepseek", model: "deepseek-flash" }, embedder: { provider: "openai", model: "emb" } });
    expect(resolveEndpoint("embedder", env({ DEEPSEEK_API_KEY: "deepseek-key" }))!.apiKey).toBe("");
    expect(resolveEndpoint("embedder", env({ DEEPSEEK_API_KEY: "deepseek-key", WARDEN_API_KEY: "shared" }))!.apiKey).toBe("shared");
  });

  it("names what is missing: a provider without a model, a model without a provider, an unknown provider", () => {
    write({ bookkeeper: { provider: "lmstudio" } });
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(EndpointConfigError);
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/no bookkeeper model set/);
    resetUserConfigCache();
    write({ embedder: { model: "emb" } });
    expect(() => resolveEndpoint("embedder", env())).toThrow(/has no provider/);
    expect(() => resolveEndpoint("embedder", env({ EMBEDDER_PROVIDER: "bogus", EMBEDDER_MODEL: "emb" }))).toThrow(
      /unknown embedder provider 'bogus'/,
    );
  });

  it("credentials smuggled into a section are refused by the config parser", () => {
    write({ bookkeeper: { model: "m", apiKey: "nope" } });
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/bookkeeper\.apiKey/);
  });

  it("the embedder wiring builds the client or stays null", () => {
    write({ warden: { provider: "lmstudio", model: "x" }, embedder: { model: "local-emb" } });
    expect(resolveEmbedder(env())?.model).toBe("local-emb");
    resetUserConfigCache();
    write({});
    expect(resolveEmbedder(env())).toBeNull();
  });
});
