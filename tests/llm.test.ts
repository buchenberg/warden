import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetUserConfigCache } from "../src/config.js";
import { HttpLlm, resolveConfig, type ChatMessage } from "../src/agent/llm.js";

const ok = (content: string, finishReason: string) =>
  new Response(
    JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }] }),
    { status: 200 },
  );

describe("HttpLlm output truncation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stitches a length-cut reply back together via a continuation request", async () => {
    const calls: { messages: ChatMessage[] }[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      calls.push({ messages: JSON.parse(String(init.body)).messages });
      return calls.length === 1
        ? ok("Somewhere back in the ald", "length")
        : ok("er thicket, drums.", "stop");
    });
    vi.stubGlobal("fetch", fetchMock);

    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m" });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);

    expect(reply.content).toBe("Somewhere back in the alder thicket, drums.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // the continuation must carry the partial text and a resume instruction
    const cont = calls[1]!.messages;
    expect(cont[cont.length - 2]).toMatchObject({ role: "assistant", content: "Somewhere back in the ald" });
    expect(cont[cont.length - 1]!.content).toContain("cut off");
  });

  it("chains two consecutive length-cuts", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ok(++n === 1 ? "The goblin " : n === 2 ? "raises its " : "sling.", n < 3 ? "length" : "stop")),
    );
    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m" });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(reply.content).toBe("The goblin raises its sling.");
  });

  it("stops continuing after the retry cap and returns the partial text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok("partial", "length")));
    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m" });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(reply.content).toBe("partialpartialpartial");
  });

  it("does not continue a length-cut reply that carried tool calls", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "length",
              message: {
                content: null,
                tool_calls: [{ id: "c1", function: { name: "roll_dice", arguments: '{"expression":"1d20"' } }],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m" });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reply.toolCalls).toHaveLength(1);
  });
});

describe("resolveConfig — provider/model/baseUrl must agree", () => {
  const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

  it("WARDEN_API_KEY defaults to OpenAI base with an OpenAI model (not an OpenRouter slug)", () => {
    const cfg = resolveConfig(env({ WARDEN_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://api.openai.com/v1");
    expect(cfg.model).toBe("gpt-4o-mini");
  });

  it("DEEPSEEK_API_KEY defaults to DeepSeek base and model", () => {
    const cfg = resolveConfig(env({ DEEPSEEK_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(cfg.model).toBe("deepseek-flash");
  });

  it("OPENROUTER_API_KEY defaults to OpenRouter base and model", () => {
    const cfg = resolveConfig(env({ OPENROUTER_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(cfg.model).toBe("mistralai/mistral-small-3.2-24b-instruct");
  });

  it("WARDEN_MODEL and WARDEN_API_BASE win over the defaults", () => {
    const cfg = resolveConfig(env({ WARDEN_API_KEY: "sk", WARDEN_MODEL: "custom-model", WARDEN_API_BASE: "https://myhost/v1" }));
    expect(cfg.model).toBe("custom-model");
    expect(cfg.baseUrl).toBe("https://myhost/v1");
  });

  it("a custom base with no model gets a generic OpenAI-compatible default", () => {
    const cfg = resolveConfig(env({ WARDEN_API_KEY: "sk", WARDEN_API_BASE: "https://llama.local/v1" }));
    expect(cfg.model).toBe("gpt-4o-mini");
  });

  it("honors WARDEN_TIMEOUT_MS and fails fast without any key", () => {
    const cfg = resolveConfig(env({ DEEPSEEK_API_KEY: "sk", WARDEN_TIMEOUT_MS: "5000" }));
    expect(cfg.timeoutMs).toBe(5000);
    expect(() => resolveConfig(env({}))).toThrow(/No API key/);
  });

  it("prototype-chain names are not providers — WARDEN_PROVIDER: constructor throws", () => {
    expect(() => resolveConfig(env({ WARDEN_PROVIDER: "constructor" }))).toThrow(/unknown provider 'constructor'/);
  });

  it("a bracketed IPv6 loopback and any 127.x address need no key when a model is set", () => {
    const v6 = resolveConfig(env({ WARDEN_API_BASE: "http://[::1]:1234/v1", WARDEN_MODEL: "liquid/lfm2.5-1.2b" }));
    expect(v6.apiKey).toBe("");
    expect(v6.baseUrl).toBe("http://[::1]:1234/v1");
    const v4 = resolveConfig(env({ WARDEN_API_BASE: "http://127.0.0.1:8080/v1", WARDEN_MODEL: "liquid/lfm2.5-1.2b" }));
    expect(v4.apiKey).toBe("");
    const alias = resolveConfig(env({ WARDEN_API_BASE: "http://127.99.1.2:8080/v1", WARDEN_MODEL: "liquid/lfm2.5-1.2b" }));
    expect(alias.apiKey).toBe("");
  });

  it("a loopback base URL never takes a named provider's cloud default model", () => {
    expect(() =>
      resolveConfig(env({ WARDEN_PROVIDER: "openai", WARDEN_API_BASE: "http://localhost:1234/v1", WARDEN_API_KEY: "sk" })),
    ).toThrow(/No model set/);
  });

  it("an empty WARDEN_API_KEY counts as unset — the DeepSeek key and base URL apply", () => {
    const cfg = resolveConfig(env({ WARDEN_API_KEY: "", DEEPSEEK_API_KEY: "ds-sk" }));
    expect(cfg.apiKey).toBe("ds-sk");
    expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(cfg.model).toBe("deepseek-flash");
  });
});

describe("resolveConfig — the config file", () => {
  const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "warden-llmcfg-"));
    file = path.join(dir, "config.json");
    resetUserConfigCache();
  });

  afterEach(() => resetUserConfigCache());

  it("a file provider sets its default base URL, model, and key variable", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "openrouter" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, OPENROUTER_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(cfg.model).toBe("mistralai/mistral-small-3.2-24b-instruct");
    expect(cfg.apiKey).toBe("sk");
  });

  it("file baseUrl and model apply when the environment is silent", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "deepseek", baseUrl: "https://file.test/v1", model: "file-model" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, DEEPSEEK_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://file.test/v1");
    expect(cfg.model).toBe("file-model");
  });

  it("WARDEN_MODEL and WARDEN_API_BASE beat the file", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "deepseek", baseUrl: "https://file.test/v1", model: "file-model" } }));
    const cfg = resolveConfig(
      env({ WARDEN_CONFIG: file, DEEPSEEK_API_KEY: "sk", WARDEN_API_BASE: "https://env.test/v1", WARDEN_MODEL: "env-model" }),
    );
    expect(cfg.baseUrl).toBe("https://env.test/v1");
    expect(cfg.model).toBe("env-model");
  });

  it("WARDEN_PROVIDER beats the file's provider", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "openai" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(cfg.model).toBe("deepseek-flash");
  });

  it("a provider switched from the environment does not inherit the file's model", async () => {
    // A file tuned for LM Studio, switched to DeepSeek without naming a model.
    await writeFile(file, JSON.stringify({ warden: { provider: "lmstudio", model: "liquid/lfm2.5-1.2b" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(cfg.model).toBe("deepseek-flash");
    // Naming the model still carries it, deliberately.
    const kept = resolveConfig(
      env({ WARDEN_CONFIG: file, WARDEN_PROVIDER: "openrouter", OPENROUTER_API_KEY: "sk", WARDEN_MODEL: "deepseek/deepseek-flash" }),
    );
    expect(kept.model).toBe("deepseek/deepseek-flash");
  });

  it("the file's model still applies when the environment names the same provider", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "deepseek", model: "deepseek-v4-pro" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "sk" }));
    expect(cfg.model).toBe("deepseek-v4-pro");
  });

  it("apiKeyEnv wins over WARDEN_API_KEY and the provider's variable", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "openai", apiKeyEnv: "WARDEN_TEST_KEY" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_TEST_KEY: "mk", WARDEN_API_KEY: "wk", OPENAI_API_KEY: "ok" }));
    expect(cfg.apiKey).toBe("mk");
  });

  it("WARDEN_API_KEY wins over the provider's own variable", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "openai" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_API_KEY: "wk", OPENAI_API_KEY: "ok" }));
    expect(cfg.apiKey).toBe("wk");
  });

  it("a keyless provider run names the provider's variable in the error", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "openrouter" } }));
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file }))).toThrow(/No API key.*OPENROUTER_API_KEY/);
  });

  it("the key error names apiKeyEnv when one is configured", async () => {
    await writeFile(file, JSON.stringify({ warden: { apiKeyEnv: "WARDEN_TEST_KEY" } }));
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file }))).toThrow(/WARDEN_TEST_KEY/);
  });

  it("an unknown provider throws from the file and from the environment", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "groq" } }));
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_API_KEY: "sk" }))).toThrow(/groq/);
    expect(() => resolveConfig(env({ WARDEN_PROVIDER: "groq", WARDEN_API_KEY: "sk" }))).toThrow(/groq/);
  });

  it("timeoutMs comes from the file and WARDEN_TIMEOUT_MS beats it", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "openai", timeoutMs: 1234 } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, OPENAI_API_KEY: "sk" }));
    expect(cfg.timeoutMs).toBe(1234);
    const overridden = resolveConfig(env({ WARDEN_CONFIG: file, OPENAI_API_KEY: "sk", WARDEN_TIMEOUT_MS: "250" }));
    expect(overridden.timeoutMs).toBe(250);
  });

  it("lmstudio with no key anywhere resolves an empty key and the local base URL", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "lmstudio", model: "liquid/lfm2.5-1.2b" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file }));
    expect(cfg.apiKey).toBe("");
    expect(cfg.baseUrl).toBe("http://localhost:1234/v1");
    expect(cfg.model).toBe("liquid/lfm2.5-1.2b");
  });

  it("lmstudio without a model throws, pointing at where to set one", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "lmstudio" } }));
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file }))).toThrow(/model/);
  });

  it("LMSTUDIO_API_KEY is used when it is the only key set", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "lmstudio", model: "liquid/lfm2.5-1.2b" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, LMSTUDIO_API_KEY: "sk" }));
    expect(cfg.apiKey).toBe("sk");
    expect(cfg.baseUrl).toBe("http://localhost:1234/v1");
  });

  it("a loopback baseUrl needs no key but does need an explicit model", () => {
    const cfg = resolveConfig(env({ WARDEN_API_BASE: "http://localhost:1234/v1", WARDEN_MODEL: "liquid/lfm2.5-1.2b" }));
    expect(cfg.apiKey).toBe("");
    expect(cfg.model).toBe("liquid/lfm2.5-1.2b");
    expect(() => resolveConfig(env({ WARDEN_API_BASE: "http://localhost:1234/v1" }))).toThrow(/model/);
  });

  it("a remote custom baseUrl with no key still fails with the key error", () => {
    expect(() => resolveConfig(env({ WARDEN_API_BASE: "https://llama.far.example/v1" }))).toThrow(/No API key found/);
  });

  it("an empty WARDEN_PROVIDER counts as unset", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "deepseek" } }));
    const cfg = resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_PROVIDER: "", DEEPSEEK_API_KEY: "sk" }));
    expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(cfg.model).toBe("deepseek-flash");
  });
});

describe("HttpLlm transport robustness", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("retries 429s with exponential backoff and succeeds", async () => {
    const fetchMock = vi.fn(async () => new Response("rate limited", { status: 429 }));
    let calls = 0;
    const okFetch = vi.fn(async () => {
      calls += 1;
      return calls < 3
        ? new Response("rate limited", { status: 429 })
        : ok("The goblin waits.", "stop");
    });
    vi.stubGlobal("fetch", okFetch);
    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m", backoffMs: 1 });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(reply.content).toBe("The goblin waits.");
    expect(okFetch).toHaveBeenCalledTimes(3);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives up after the retry cap when the provider keeps rate-limiting", async () => {
    const fetchMock = vi.fn(async () => new Response("rate limited", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m", backoffMs: 1 });
    await expect(llm.chat([{ role: "user", content: "go" }], [])).rejects.toThrow(/429/);
    expect(fetchMock).toHaveBeenCalledTimes(4); // initial + 3 retries
  });

  it("sends an AbortSignal timeout on every request", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return ok("fine", "stop");
    });
    vi.stubGlobal("fetch", fetchMock);
    const llm = new HttpLlm({ apiKey: "k", baseUrl: "https://x.test/v1", model: "m", timeoutMs: 250 });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(reply.content).toBe("fine");
  });
});

describe("HttpLlm — keyless local servers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends no authorization header when the key is empty", async () => {
    let authorization: string | undefined = undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        authorization = new Headers(init.headers).get("authorization") ?? undefined;
        return ok("hi", "stop");
      }),
    );
    const llm = new HttpLlm({ apiKey: "", baseUrl: "http://localhost:1234/v1", model: "liquid/lfm2.5-1.2b" });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(reply.content).toBe("hi");
    expect(authorization).toBeUndefined();
  });

  it("sends a Bearer authorization header when a key is set", async () => {
    let authorization: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        authorization = new Headers(init.headers).get("authorization");
        return ok("hi", "stop");
      }),
    );
    const llm = new HttpLlm({ apiKey: "sk", baseUrl: "https://x.test/v1", model: "m" });
    const reply = await llm.chat([{ role: "user", content: "go" }], []);
    expect(reply.content).toBe("hi");
    expect(authorization).toBe("Bearer sk");
  });
});
