import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetUserConfigCache } from "../src/config.js";
import { DEFAULT_ENDPOINT_TIMEOUT_MS, resolveEndpoint } from "../src/agent/endpoint.js";
import { resolveEmbedder } from "../src/agent/embeddings.js";

const dir = mkdtempSync(path.join(tmpdir(), "warden-endpoint-"));
const file = path.join(dir, "config.json");
/** An environment that reads only the test's config file — never the user's. */
const env = (extra: Record<string, string> = {}) => ({ WARDEN_CONFIG: file, ...extra });
const write = (cfg: unknown) => {
  writeFileSync(file, JSON.stringify(cfg));
  resetUserConfigCache();
};
const warden = { baseUrl: "https://api.test/v1", model: "m", apiKey: "sk-main" };

afterEach(() => resetUserConfigCache());

describe("resolveEndpoint — a section is complete or the role is off", () => {
  it("no section means the role is off", () => {
    write({ warden });
    expect(resolveEndpoint("bookkeeper", env())).toBeNull();
    expect(resolveEndpoint("embedder", env())).toBeNull();
  });

  it("a section resolves exactly what it says, with the role's default timeout", () => {
    write({
      warden,
      bookkeeper: { baseUrl: "https://elsewhere.test/v1", model: "cheap-model", apiKey: "${BK_KEY}" },
      embedder: { baseUrl: "http://localhost:1234/v1", model: "local-emb", apiKey: "" },
    });
    expect(resolveEndpoint("bookkeeper", env({ BK_KEY: "sk" }))).toEqual({
      baseUrl: "https://elsewhere.test/v1",
      apiKey: "sk",
      model: "cheap-model",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.bookkeeper,
    });
    expect(resolveEndpoint("embedder", env())).toEqual({
      baseUrl: "http://localhost:1234/v1",
      apiKey: "",
      model: "local-emb",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.embedder,
    });
  });

  it("nothing is borrowed from the warden: a section without baseUrl is a config error", () => {
    write({ warden, bookkeeper: { model: "cheap" } });
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/missing baseUrl, apiKey/);
  });

  it("nothing comes from the environment: BOOKKEEPER_* variables are not consulted", () => {
    write({ warden });
    expect(resolveEndpoint("bookkeeper", env({ BOOKKEEPER_MODEL: "m", BOOKKEEPER_API_BASE: "https://env.test/v1" }))).toBeNull();
    write({ warden, bookkeeper: { baseUrl: "https://file.test/v1", model: "file-model", apiKey: "file-key" } });
    expect(
      resolveEndpoint("bookkeeper", env({ BOOKKEEPER_MODEL: "env-model", BOOKKEEPER_API_BASE: "https://env.test/v1", BOOKKEEPER_API_KEY: "env-key" })),
    ).toEqual({ baseUrl: "https://file.test/v1", apiKey: "file-key", model: "file-model", timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.bookkeeper });
  });

  it("a section that is present but incomplete fails when the file loads", () => {
    write({ warden, embedder: { baseUrl: "http://localhost:1234/v1", model: "e" } });
    expect(() => resolveEndpoint("embedder", env())).toThrow(/missing apiKey/);
  });

  it("${VAR} works in a secondary section too — one convention everywhere", () => {
    write({ warden, embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "${EMB_KEY}" } });
    expect(resolveEndpoint("embedder", env({ EMB_KEY: "sk" }))!.apiKey).toBe("sk");
    resetUserConfigCache();
    expect(() => resolveEndpoint("embedder", env())).toThrow(/EMB_KEY/);
  });

  it("the default timeout differs by role — the bookkeeper must not hold the commit open", () => {
    write({
      warden,
      bookkeeper: { baseUrl: "https://bk.test/v1", model: "m", apiKey: "" },
      embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" },
    });
    expect(resolveEndpoint("bookkeeper", env())!.timeoutMs).toBe(30_000);
    expect(resolveEndpoint("embedder", env())!.timeoutMs).toBe(20_000);
  });

  it("a misspelled section is an unknown config key, not a silent default", () => {
    write({ warden, embeddings: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" } });
    expect(() => resolveEndpoint("embedder", env())).toThrow(/unknown config key 'embeddings'/);
  });
});

describe("resolveEmbedder — the embedder section reaches the client", () => {
  it("builds an HttpEmbedder from the embedder section", () => {
    write({
      warden,
      embedder: { baseUrl: "http://localhost:1234/v1", model: "local-emb", apiKey: "" },
    });
    const embedder = resolveEmbedder(env());
    expect(embedder?.model).toBe("local-emb");
  });

  it("is null with no embedder section — keyword recall stays", () => {
    write({ warden });
    expect(resolveEmbedder(env())).toBeNull();
  });
});
