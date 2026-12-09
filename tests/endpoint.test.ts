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
const write = (cfg: unknown) => {
  writeFileSync(file, JSON.stringify(cfg));
  resetUserConfigCache();
};

afterEach(() => resetUserConfigCache());

describe("resolveEndpoint — the bookkeeper and the embedder share one shape", () => {
  it("no section and no environment variable means the role is off", () => {
    write({});
    expect(resolveEndpoint("bookkeeper", env())).toBeNull();
  });

  it("a full section resolves exactly what it says", () => {
    write({ bookkeeper: { baseUrl: "https://elsewhere.test/v1", model: "cheap-model", apiKey: "${BK_KEY}", timeoutMs: 2500 } });
    expect(resolveEndpoint("bookkeeper", env({ BK_KEY: "sk" }))).toEqual({
      baseUrl: "https://elsewhere.test/v1",
      apiKey: "sk",
      model: "cheap-model",
      timeoutMs: 2500,
    });
  });

  it("a model alone borrows the warden's baseUrl and key", () => {
    write({ warden: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", apiKey: "sk-main" }, bookkeeper: { model: "qwen/flash" } });
    expect(resolveEndpoint("bookkeeper", env())).toEqual({
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-main",
      model: "qwen/flash",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.bookkeeper,
    });
  });

  it("a section's empty apiKey means none — it does not fall through to the warden's", () => {
    write({ warden: { baseUrl: "http://localhost:1234/v1", model: "m", apiKey: "sk-main" }, embedder: { model: "e", apiKey: "" } });
    expect(resolveEndpoint("embedder", env())!.apiKey).toBe("");
  });

  it("a section's baseUrl is used even when the warden has one — different servers, one file", () => {
    write({
      warden: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash" },
      embedder: { baseUrl: "http://localhost:1234/v1", model: "text-embedding-nomic", apiKey: "" },
    });
    expect(resolveEndpoint("embedder", env())!.baseUrl).toBe("http://localhost:1234/v1");
  });

  it("the environment overrides the section field by field", () => {
    write({ warden: { baseUrl: "https://file.test/v1", model: "m" }, bookkeeper: { baseUrl: "https://bk.test/v1", model: "from-file" } });
    expect(
      resolveEndpoint(
        "bookkeeper",
        env({ BOOKKEEPER_MODEL: "from-env", BOOKKEEPER_API_BASE: "https://env.test/v1", BOOKKEEPER_API_KEY: "sk", BOOKKEEPER_TIMEOUT_MS: "1500" }),
      ),
    ).toEqual({ baseUrl: "https://env.test/v1", apiKey: "sk", model: "from-env", timeoutMs: 1500 });
  });

  it("the environment alone switches a role on", () => {
    write({});
    expect(resolveEndpoint("embedder", env({ EMBEDDER_MODEL: "e", EMBEDDER_API_BASE: "http://localhost:1234/v1" }))).toEqual({
      baseUrl: "http://localhost:1234/v1",
      apiKey: "",
      model: "e",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.embedder,
    });
  });

  it("${VAR} works in a secondary section too — one convention everywhere", () => {
    write({ bookkeeper: { baseUrl: "https://bk.test/v1", model: "m", apiKey: "${BK_KEY}" } });
    expect(resolveEndpoint("bookkeeper", env({ BK_KEY: "sk" }))!.apiKey).toBe("sk");
    resetUserConfigCache(); // the parse (where ${VAR} resolves) is cached
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/BK_KEY/);
  });

  it("names what is missing: a model, then a baseUrl", () => {
    write({ bookkeeper: { baseUrl: "https://bk.test/v1" } });
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(EndpointConfigError);
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/no model/);
    write({});
    resetUserConfigCache();
    expect(() => resolveEndpoint("bookkeeper", env({ BOOKKEEPER_MODEL: "m" }))).toThrow(/no bookkeeper baseUrl/);
  });

  it("the default timeout differs by role — the bookkeeper must not hold the commit open", () => {
    write({ bookkeeper: { baseUrl: "https://bk.test/v1", model: "m" }, embedder: { baseUrl: "http://localhost:1234/v1", model: "e" } });
    expect(resolveEndpoint("bookkeeper", env())!.timeoutMs).toBe(30_000);
    expect(resolveEndpoint("embedder", env())!.timeoutMs).toBe(20_000);
  });

  it("an embedder misspelled as an unknown section is an unknown config key, not a silent default", () => {
    write({ warden: { baseUrl: "https://x.test/v1", model: "m" }, embeddings: { model: "e" } });
    expect(() => resolveEndpoint("embedder", env())).toThrow(/unknown config key 'embeddings'/);
  });
});

describe("resolveEmbedder — the embedder section reaches the client", () => {
  it("builds an HttpEmbedder from the embedder section", () => {
    write({
      warden: { baseUrl: "https://x.test/v1", model: "m" },
      embedder: { baseUrl: "http://localhost:1234/v1", model: "local-emb", apiKey: "" },
    });
    const embedder = resolveEmbedder(env());
    expect(embedder?.model).toBe("local-emb");
  });

  it("is null with no embedder model — keyword recall stays", () => {
    write({});
    expect(resolveEmbedder(env())).toBeNull();
  });
});
