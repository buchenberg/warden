import { describe, expect, it } from "vitest";
import { assembleMessages, MAX_UNSUMMARIZED_TURNS, KEEP_RECENT_TURNS } from "../src/agent/llm.js";
import { SUMMARY_THRESHOLD, unsummarizedTurns } from "../src/agent/memory.js";
import { contextAssembly } from "../src/agent/middleware/context-assembly.js";
import { newState, type CampaignState } from "../src/store/state.js";
import { createSheet } from "../src/engine/character.js";
import { SYSTEM_PROMPT } from "../src/agent/prompt.js";

const turn = (n: number) => ({ number: n, player: `player ${n}`, warden: `warden ${n}`, toolCalls: [] });

describe("assembleMessages — stable first, dynamic last, for the provider's prefix cache", () => {
  it("puts the persona, scenario and summary ahead of the transcript, and the recalled facts and state after it", () => {
    const m = assembleMessages([{ player: "p1", warden: "w1" }], "the story", "HP 10/11", "ACT I", ["a fact"], "I go north.");
    expect(m.map((x) => x.role)).toEqual(["system", "system", "system", "user", "assistant", "system", "system", "user"]);
    expect(m[0]!.content).toBe(SYSTEM_PROMPT);
    expect(m[1]!.content).toContain("ACT I");
    expect(m[2]!.content).toContain("the story");
    expect(m[3]).toEqual({ role: "user", content: "p1" });
    expect(m[5]!.content).toContain("a fact");
    expect(m[6]!.content).toContain("HP 10/11");
    expect(m.at(-1)).toEqual({ role: "user", content: "I go north." });
  });

  it("changes nothing before the transcript when only the state, the recalled facts or the input change", () => {
    const history = [turn(5), turn(6)].map((t) => ({ player: t.player, warden: t.warden }));
    const a = assembleMessages(history, "summary", "HP 11/11", "ACT I", ["old fact"], "first input");
    const b = assembleMessages(history, "summary", "HP 4/11", "ACT I", ["new fact", "another"], "second input");
    const transcriptEnd = 3 + history.length * 2; // persona, scenario, summary, then the transcript pairs
    expect(b.slice(0, transcriptEnd)).toEqual(a.slice(0, transcriptEnd));
    expect(b[0]!.content).toBe(a[0]!.content);
  });

  it("caps the verbatim window at what the summarizer's cadence can produce", () => {
    // KEEP_RECENT_TURNS recent turns plus the SUMMARY_THRESHOLD older ones that
    // accumulate before the next regeneration: the cap is never reached while
    // the summarizer works, and bounds the context if it keeps failing.
    expect(MAX_UNSUMMARIZED_TURNS).toBe(KEEP_RECENT_TURNS + SUMMARY_THRESHOLD);
    const many = Array.from({ length: 30 }, (_, i) => ({ player: `p${i + 1}`, warden: `w${i + 1}` }));
    const m = assembleMessages(many, "", "", "", [], "input");
    const shown = m.filter((x) => x.role === "user").slice(0, -1);
    expect(shown).toHaveLength(MAX_UNSUMMARIZED_TURNS);
    expect(shown[0]!.content).toBe(`p${30 - MAX_UNSUMMARIZED_TURNS + 1}`);
  });
});

describe("unsummarizedTurns — the window is the summary's boundary, not a sliding count", () => {
  function stateWith(turns: number, summaryUpTo: number): CampaignState {
    const state = newState("t");
    for (let n = 1; n <= turns; n++) state.transcript.push(turn(n));
    state.summaryUpTo = summaryUpTo;
    return state;
  }

  it("shows exactly the turns the summary does not cover: no overlap, and no gap", () => {
    // The old sliding window showed the last 8 turns: with the summary covering
    // 1-4 at turn 15, turns 5-7 were in neither. Here everything after 4 is shown.
    expect(unsummarizedTurns(stateWith(15, 4)).map((t) => t.number)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(unsummarizedTurns(stateWith(6, 6))).toEqual([]);
  });

  it("is append-only between regenerations, so the cached prefix holds through it", () => {
    const before = unsummarizedTurns(stateWith(15, 4)).map((t) => t.number);
    const after = unsummarizedTurns(stateWith(16, 4)).map((t) => t.number);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.at(-1)).toBe(16);
  });
});

describe("context-assembly middleware", () => {
  it("emits the stable blocks, the unsummarized transcript, then the state — ending on the player's input", async () => {
    const state = newState("t");
    state.character = createSheet({ name: "Kael", class: "fighter" });
    for (let n = 1; n <= 12; n++) state.transcript.push(turn(n));
    state.summaryUpTo = 6;
    state.summary = "so far";
    const ctx = { state, input: "I listen at the door.", messages: [] } as unknown as Parameters<NonNullable<ReturnType<typeof contextAssembly>["assemble"]>>[0];
    await contextAssembly().assemble!(ctx);

    // persona, summary, turns 7-12 (six pairs), the state block, the input.
    // Turns 1-6 are the summary's and are not repeated.
    const expected = ["system", "system"];
    for (let i = 0; i < 6; i++) expected.push("user", "assistant");
    expected.push("system", "user");
    expect(ctx.messages.map((m) => m.role)).toEqual(expected);
    expect(ctx.messages[1]!.content).toContain("so far");
    expect(ctx.messages[2]).toEqual({ role: "user", content: "player 7" });
    expect(ctx.messages.at(-2)!.content).toContain("Current game state");
    expect(ctx.messages.at(-1)).toEqual({ role: "user", content: "I listen at the door." });
  });
});
