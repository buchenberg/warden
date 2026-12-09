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
const bookkeeper = { baseUrl: "https://bk.test/v1", model: "bk-model", apiKey: "" };
const embedder = { baseUrl: "http://localhost:1234/v1", model: "emb-model", apiKey: "" };

afterEach(() => resetUserConfigCache());

describe("resolveEndpoint — a section is complete, there is no substitute", () => {
  it("resolves the section exactly as written, with the role's built-in timeout", () => {
    write({ warden, bookkeeper: { ...bookkeeper, apiKey: "${BK_KEY}" }, embedder });
    expect(resolveEndpoint("bookkeeper", env({ BK_KEY: "sk" }))).toEqual({
      baseUrl: "https://bk.test/v1",
      apiKey: "sk",
      model: "bk-model",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.bookkeeper,
    });
    expect(resolveEndpoint("embedder", env())).toEqual({
      baseUrl: "http://localhost:1234/v1",
      apiKey: "",
      model: "emb-model",
      timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.embedder,
    });
  });

  it("no config file at all is an error naming the missing role — never a fallback", () => {
    const missing = path.join(dir, "missing.json");
    expect(() => resolveEndpoint("bookkeeper", env({ WARDEN_CONFIG: missing }))).toThrow(/no "bookkeeper" section/);
  });

  it("a role missing from the file fails when the file loads", () => {
    write({ warden, embedder });
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/"bookkeeper"/);
  });

  it("nothing is inherited: a section without baseUrl is a config error, not a borrow", () => {
    write({ warden, bookkeeper: { model: "cheap" }, embedder });
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/missing baseUrl, apiKey/);
  });

  it("nothing comes from the environment: BOOKKEEPER_* variables are not consulted", () => {
    write({ warden, bookkeeper: { baseUrl: "https://file.test/v1", model: "file-model", apiKey: "file-key" }, embedder });
    expect(
      resolveEndpoint("bookkeeper", env({ BOOKKEEPER_MODEL: "env-model", BOOKKEEPER_API_BASE: "https://env.test/v1", BOOKKEEPER_API_KEY: "env-key" })),
    ).toEqual({ baseUrl: "https://file.test/v1", apiKey: "file-key", model: "file-model", timeoutMs: DEFAULT_ENDPOINT_TIMEOUT_MS.bookkeeper });
  });

  it("${VAR} works in every section — one convention everywhere", () => {
    write({ warden, bookkeeper: { ...bookkeeper, apiKey: "${BK_KEY}" }, embedder });
    expect(resolveEndpoint("bookkeeper", env({ BK_KEY: "sk" }))!.apiKey).toBe("sk");
    resetUserConfigCache();
    expect(() => resolveEndpoint("bookkeeper", env())).toThrow(/BK_KEY/);
  });

  it("the default timeout differs by role — the bookkeeper must not hold the commit open", () => {
    write({ warden, bookkeeper, embedder });
    expect(resolveEndpoint("bookkeeper", env())!.timeoutMs).toBe(30_000);
    expect(resolveEndpoint("embedder", env())!.timeoutMs).toBe(20_000);
  });

  it("a misspelled section is an unknown config key, not a silent default", () => {
    write({ warden, bookkeeper, embeddings: embedder });
    expect(() => resolveEndpoint("embedder", env())).toThrow(/unknown config key 'embeddings'/);
  });
});

describe("resolveEmbedder — the embedder section reaches the client", () => {
  it("builds an HttpEmbedder from the required embedder section", () => {
    write({ warden, bookkeeper, embedder });
    expect(resolveEmbedder(env())?.model).toBe("emb-model");
  });

  it("a missing external section is not quietly replaced by keyword-only recall", () => {
    const missing = path.join(dir, "missing.json");
    expect(() => resolveEmbedder(env({ WARDEN_CONFIG: missing }))).toThrow(/no "embedder" section/);
  });
});
