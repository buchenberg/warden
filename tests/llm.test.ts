import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(cfg.model).toBe("deepseek-chat");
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
