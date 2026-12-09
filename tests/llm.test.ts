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

/** A complete config: every role section is required, so fixtures start from one. */
const ROLES = {
  warden: { baseUrl: "https://api.test/v1", model: "m", apiKey: "" },
  bookkeeper: { baseUrl: "https://api.test/v1", model: "bk", apiKey: "" },
  embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" },
};
const full = (over: Record<string, unknown> = {}) => JSON.stringify({ ...ROLES, ...over });

describe("resolveConfig — the warden section is the whole config", () => {
  const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "warden-llmcfg-"));
    file = path.join(dir, "config.json");
    resetUserConfigCache();
  });

  afterEach(() => resetUserConfigCache());

  it("uses the section verbatim — all three fields, no defaults", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", apiKey: "sk-literal" } }));
    expect(resolveConfig(env({ WARDEN_CONFIG: file }))).toEqual({
      apiKey: "sk-literal",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
    });
  });

  it("${VAR} reads the key from the environment, and an unset variable is an error", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", model: "m", apiKey: "${WARDEN_TEST_KEY}" } }));
    expect(resolveConfig(env({ WARDEN_CONFIG: file, WARDEN_TEST_KEY: "sk" })).apiKey).toBe("sk");
    resetUserConfigCache();
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file }))).toThrow(/WARDEN_TEST_KEY/);
  });

  it("an empty apiKey is a deliberate no-key endpoint", async () => {
    await writeFile(file, full({ warden: { baseUrl: "http://localhost:1234/v1", model: "liquid/lfm2.5-1.2b", apiKey: "" } }));
    expect(resolveConfig(env({ WARDEN_CONFIG: file })).apiKey).toBe("");
  });

  it("the environment does not override or fill the section", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://file.test/v1", model: "file-model", apiKey: "file-key" } }));
    const cfg = resolveConfig(
      env({ WARDEN_CONFIG: file, WARDEN_API_BASE: "https://env.test/v1", WARDEN_MODEL: "env-model", WARDEN_API_KEY: "env-key" }),
    );
    expect(cfg).toEqual({ baseUrl: "https://file.test/v1", model: "file-model", apiKey: "file-key" });
  });

  it("no config file is an error that says what to add", () => {
    expect(() => resolveConfig(env({ WARDEN_CONFIG: path.join(dir, "missing.json") }))).toThrow(/No warden configured.*baseUrl/);
  });

  it("a file without every role section is rejected when it loads", async () => {
    await writeFile(file, JSON.stringify({ savesDir: "~/saves" }));
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file }))).toThrow(/no fallback and no role is optional/);
  });

  it("an incomplete section names the missing field", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", apiKey: "" } }));
    expect(() => resolveConfig(env({ WARDEN_CONFIG: file }))).toThrow(/missing model/);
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
