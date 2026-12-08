import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpLlm, type ChatMessage } from "../src/agent/llm.js";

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
