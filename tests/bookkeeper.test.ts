/**
 * The bookkeeper split: a second, cheap structured model owns state
 * bookkeeping after each turn. These tests cover the split's own pieces —
 * tool gating, the extraction contract, damage authorization, config
 * resolution, the split persona, and session wiring — while the unified
 * mode's behavior stays covered by the pre-existing suites.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm, resolveBookkeeperConfig } from "../src/agent/llm.js";
import { bookkeeper, filterCalls, parseExtraction, rolledTotals } from "../src/agent/middleware/bookkeeper.js";
import { contextAssembly } from "../src/agent/middleware/context-assembly.js";
import { transcriptRecorder } from "../src/agent/middleware/transcript-recorder.js";
import { SYSTEM_PROMPT, SYSTEM_PROMPT_SPLIT } from "../src/agent/prompt.js";
import { buildTools } from "../src/tools/entities.js";
import { dispatchTool } from "../src/tools/index.js";
import { BOOKKEEPER_TOOLS, unavailableReason, visibleTools } from "../src/tools/exposure.js";
import { EventBus } from "../src/events/bus.js";
import { newState, type CampaignState } from "../src/store/state.js";
import { resetUserConfigCache } from "../src/config.js";
import { bootstrapSession } from "../src/cli/session.js";
import { SqliteStore } from "../src/store/sqlite-store.js";
import { setCharacterDirect, registerEntityDirect } from "./helpers.js";

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "warden-bookkeeper-"));
  process.env.WARDEN_SAVES_DIR = dir;
});
afterEach(() => {
  delete process.env.WARDEN_SAVES_DIR;
  resetUserConfigCache();
});

function splitReadyState(): CampaignState {
  const state = newState("test");
  setCharacterDirect(state, { name: "Kael", class: "fighter" });
  registerEntityDirect(state, {
    id: "old-marn",
    name: "Old Marn",
    kind: "npc",
    description: "the miller",
    notes: {},
  });
  return state;
}

const bkReply = (content: string) => new MockLlm([{ content, toolCalls: [] }]);
const pipeline = (bkLlm: MockLlm, tools = buildTools()) => [
  contextAssembly(),
  bookkeeper(bkLlm, tools),
  transcriptRecorder(),
];

describe("split tool gating", () => {
  it("unified mode shows the ledger tools and no register_entity", () => {
    const names = [...visibleTools(buildTools(), newState("t")).keys()];
    expect(names).toContain("update_entity");
    expect(names).toContain("add_memory");
    expect(names).not.toContain("register_entity");
  });

  it("split mode hides the ledger tool and loads register_entity instead; memory stays with the DM", () => {
    const names = [...visibleTools(buildTools(), newState("t"), { splitBookkeeping: true }).keys()];
    expect(names).not.toContain("update_entity");
    expect(names).toContain("add_memory"); // durable facts are narrative judgment — the DM's
    expect(names).toContain("register_entity");
    expect(BOOKKEEPER_TOOLS).toEqual(["update_entity"]);
  });

  it("explains the split in the refusal reason", () => {
    const state = newState("t");
    expect(unavailableReason(state, "update_entity", true)).toMatch(/bookkeeper/);
    expect(unavailableReason(state, "add_memory", true)).toBeNull(); // the DM keeps it
    expect(unavailableReason(state, "update_entity", false)).toBeNull();
    expect(unavailableReason(state, "register_entity", false)).toMatch(/bookkeeper/);
    expect(unavailableReason(state, "register_entity", true)).toBeNull();
  });

  it("the loop refuses a DM call to a ledger tool in split mode with the reason", async () => {
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [{ id: "c1", name: "update_entity", args: '{"name":"Kael","gold_delta":5}' }],
      },
      { content: "The miller nods.", toolCalls: [] },
    ]);
    const outcome = await runTurn(llm, buildTools(), { state: splitReadyState(), splitBookkeeping: true }, "beg");
    expect(JSON.parse(outcome.toolCalls[0]!.result)).toMatchObject({
      code: "unavailable",
      error: expect.stringContaining("bookkeeper"),
    });
  });
});

describe("register_entity (the split-mode DM's create-only tool)", () => {
  const reg = {
    name: "Snagrat",
    create: { kind: "creature", description: "a goblin scout", statblock: "goblin" },
  };

  it("registers a new entity, deriving stats from the statblock", async () => {
    const state = splitReadyState();
    const res = await dispatchTool(buildTools(), { name: "register_entity", args: JSON.stringify(reg) }, { state });
    expect(res.ok).toBe(true);
    const entity = state.entities["snagrat"];
    expect(entity?.name).toBe("Snagrat");
    expect(entity?.statblock).toBe("goblin");
    expect(entity?.hp?.max).toBeGreaterThan(0);
  });

  it("refuses a name that is already registered", async () => {
    const state = splitReadyState();
    const res = await dispatchTool(
      buildTools(),
      { name: "register_entity", args: JSON.stringify({ name: "Old Marn", create: { kind: "npc", description: "x" } }) },
      { state },
    );
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.json)).toMatch(/already registered/);
  });

  it("drops fields outside its allowlist instead of applying them", async () => {
    const state = splitReadyState();
    const before = state.character!.hp.current;
    const res = await dispatchTool(
      buildTools(),
      {
        name: "register_entity",
        args: JSON.stringify({ ...reg, hp_delta: -99, gold_delta: 100 }),
      },
      { state },
    );
    expect(res.ok).toBe(true);
    expect(state.character!.hp.current).toBe(before);
    expect(state.character!.gold).toBe(0);
  });

  it("the store refuses a create with no name — no empty-keyed entities", async () => {
    // A real bookkeeper run sent create without a name and registered an
    // entity keyed "" (twice — the second matched the first). The guard is
    // in update_entity, so both the DM and the bookkeeper are covered.
    const state = splitReadyState();
    const res = await dispatchTool(
      buildTools(),
      {
        name: "update_entity",
        args: JSON.stringify({ create: { kind: "place", description: "somewhere" } }),
      },
      { state },
    );
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.json)).toMatch(/a name is required/);
    expect(Object.keys(state.entities)).not.toContain("");
  });
});

describe("extraction contract", () => {
  it("parses calls and scene, stripping code fences", () => {
    const x = parseExtraction('```json\n{"calls":[{"tool":"update_entity","args":{"name":"Old Marn","set_notes":{"mood":"wary"}}}],"scene":{"location":"the Old Mill"}}\n```');
    expect(x.calls).toEqual([{ tool: "update_entity", args: { name: "Old Marn", set_notes: { mood: "wary" } } }]);
    expect(x.scene.location).toBe("the Old Mill");
  });

  it("rejects non-JSON and non-object shapes with a quotable error", () => {
    expect(() => parseExtraction("I would rather narrate")).toThrow(/not valid JSON/);
    expect(() => parseExtraction("[1,2]")).toThrow(/top level/);
    expect(() => parseExtraction('{"calls":"nope"}')).toThrow(/calls.*array/);
    expect(() => parseExtraction('{"calls":[{"tool":"x"}]}')).toThrow(/args/);
  });

  it("ignores empty or 'unset' scene strings, and de-snake-cases identifier style", () => {
    expect(parseExtraction('{"scene":{"location":"  ","timeOfDay":"unset"}}').scene).toEqual({});
    expect(parseExtraction('{"scene":{"location":"the_old_mill","timeOfDay":"daylight_through_the_hatch"}}').scene).toEqual({
      location: "the old mill",
      timeOfDay: "daylight through the hatch",
    });
  });
});

describe("damage authorization — the only numbers that may change HP", () => {
  const roll = (total: number) => ({ name: "roll_dice", args: "{}", result: JSON.stringify({ total }) });

  it("collects totals from the turn's roll_dice records only", () => {
    const log = [
      roll(7),
      { name: "attack", args: "{}", result: JSON.stringify({ damage: 9 }) }, // applied by the attack tool already
      { name: "roll_dice", args: "{}", result: "not json" },
    ];
    expect(rolledTotals(log)).toEqual([7]);
  });

  it("allows damage matching a rolled total and drops everything else", async () => {
    const log = [roll(7)];
    const calls = [
      { tool: "update_entity", args: { name: "Kael", hp_delta: -7 } }, // authorized
      { tool: "update_entity", args: { name: "Kael", hp_delta: -5 } }, // invented — dropped
      { tool: "update_entity", args: { name: "Kael", hp_delta: 4 } }, // healing — allowed
      { tool: "roll_dice", args: { expression: "1d20" } }, // not the bookkeeper's tool — dropped
      { tool: "add_memory", args: { fact: "Marn is the miller", importance: 2 } }, // the DM's tool now — dropped
      { tool: "update_entity", args: { name: "Kael", hp_delta: -5, gold_delta: 5 } }, // mixed: only the unauthorized damage is dropped
    ];
    expect(await filterCalls(calls, log)).toEqual([
      { tool: "update_entity", args: { name: "Kael", hp_delta: -7 } },
      { tool: "update_entity", args: { name: "Kael", hp_delta: 4 } },
      { tool: "update_entity", args: { name: "Kael", gold_delta: 5 } },
    ]);
  });

  it("atomizes bundled calls so one invalid field cannot sink authorized damage", async () => {
    const log = [roll(6)];
    const calls = [
      {
        tool: "update_entity",
        // a real run bundled exactly this: valid damage + invalid notes on
        // the character — all-or-nothing rolled the damage back with it
        args: { name: "Kael", hp_delta: -6, add_items: [{ name: "Lantern" }], set_notes: { mood: "shaken" } },
      },
      { tool: "update_entity", args: { name: "Kael", hp_delta: -2 } }, // unauthorized — dropped alone now
    ];
    expect(await filterCalls(calls, log)).toEqual([
      { tool: "update_entity", args: { name: "Kael", hp_delta: -6 } },
      { tool: "update_entity", args: { name: "Kael", add_items: [{ name: "Lantern" }] } },
      { tool: "update_entity", args: { name: "Kael", set_notes: { mood: "shaken" } } }, // dispatched; the store rejects it alone
    ]);
  });

  it("drops a bundled call with no name, and caps the total call count", async () => {
    const log = [roll(6)];
    expect(await filterCalls([{ tool: "update_entity", args: { create: { kind: "place", description: "x" } } }], log)).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => ({
      tool: "update_entity",
      args: { name: "Old Marn", set_notes: { ["k" + i]: "v" } },
    }));
    expect(await filterCalls(many, log)).toHaveLength(12);
  });

  it("allows only canonical SRD conditions — invented ones never enter the state", async () => {
    const log = [roll(6)];
    const calls = [
      { tool: "update_entity", args: { name: "Kael", add_conditions: ["Blinded", "bleeding", "incapacitated_by_injury"] } },
      { tool: "update_entity", args: { name: "Kael", add_conditions: ["dizzy"] } }, // non-canonical only — dropped
    ];
    expect(await filterCalls(calls, log)).toEqual([
      { tool: "update_entity", args: { name: "Kael", add_conditions: ["Blinded"] } },
    ]);
  });
});

describe("bookkeeper middleware over a full turn", () => {
  const rng = () => 0.999; // a d6 comes up 6

  it("applies extracted notes and records them in the turn's tool log, with events", async () => {
    const state = splitReadyState();
    const events = new EventBus();
    const seen: string[] = [];
    events.onAny((type) => seen.push(type));
    const dm = new MockLlm([{ content: "The miller eyes your sword and warms to you.", toolCalls: [] }]);
    const bk = bkReply('{"calls":[{"tool":"update_entity","args":{"name":"Old Marn","set_notes":{"mood":"warming"}}}]}');

    await runTurn(dm, buildTools(), { state, events, splitBookkeeping: true, rng }, "I greet the miller.", pipeline(bk));

    expect(state.entities["old-marn"]?.notes.mood).toBe("warming");
    const recorded = state.transcript[0]!.toolCalls;
    expect(recorded.some((c) => c.name === "update_entity" && c.result.includes("mood"))).toBe(true);
    expect(seen).toContain("tool:result");
  });

  it("applies damage only in the amount the Warden rolled, and healing freely", async () => {
    const state = splitReadyState();
    const max = state.character!.hp.max;
    const before = state.character!.hp.current;
    const dm = new MockLlm([
      { content: null, toolCalls: [{ id: "r", name: "roll_dice", args: '{"expression":"1d6","reason":"trap damage"}' }] },
      { content: "The spikes bite for six.", toolCalls: [] },
    ]);
    const bk = bkReply(
      '{"calls":[{"tool":"update_entity","args":{"name":"Kael","hp_delta":-6}},' +
        '{"tool":"update_entity","args":{"name":"Kael","hp_delta":-2}},' +
        '{"tool":"update_entity","args":{"name":"Kael","hp_delta":3}}]}',
    );

    await runTurn(dm, buildTools(), { state, splitBookkeeping: true, rng }, "I cross the hallway.", pipeline(bk));

    // -6 (rolled, applied) + -2 (invented, dropped) + 3 (healing, applied)
    expect(state.character!.hp.current).toBe(Math.min(max, before - 6 + 3));
  });

  it("applies a scene patch from the extraction", async () => {
    const state = splitReadyState();
    const dm = new MockLlm([{ content: "You reach the Old Mill at dusk.", toolCalls: [] }]);
    const bk = bkReply('{"scene":{"location":"the Old Mill","timeOfDay":"dusk"}}');
    await runTurn(dm, buildTools(), { state, splitBookkeeping: true }, "I travel to the mill.", pipeline(bk));
    expect(state.scene.location).toBe("the Old Mill");
    expect(state.scene.timeOfDay).toBe("dusk");
  });

  it("retries a bad reply once with the error quoted, then applies the valid one", async () => {
    const state = splitReadyState();
    const dm = new MockLlm([{ content: "She tells you where the wolves den.", toolCalls: [] }]);
    const bk = new MockLlm([
      { content: "Sure, I will update things!", toolCalls: [] }, // not JSON
      { content: '{"calls":[{"tool":"update_entity","args":{"name":"Old Marn","set_notes":{"mood":"grieving","denLocation":"the north ridge"}}}]}', toolCalls: [] },
    ]);
    await runTurn(dm, buildTools(), { state, splitBookkeeping: true }, "talk", pipeline(bk));
    expect(state.entities["old-marn"]!.notes).toMatchObject({ mood: "grieving", denLocation: "the north ridge" });
  });

  it("gives up after the retry without failing the turn — the state is merely stale", async () => {
    const state = splitReadyState();
    const dm = new MockLlm([{ content: "Nothing changes.", toolCalls: [] }]);
    const bk = new MockLlm([
      { content: "garbage", toolCalls: [] },
      { content: "still garbage", toolCalls: [] },
    ]);
    await runTurn(dm, buildTools(), { state, splitBookkeeping: true }, "idle", pipeline(bk));
    expect(state.entities["old-marn"]?.notes).toEqual({});
    expect(state.transcript).toHaveLength(1); // the turn still recorded and committed
    expect(state.turn).toBe(2);
  });

  it("does nothing when the split flag is off, even if a reply is scripted", async () => {
    const state = splitReadyState();
    const dm = new MockLlm([{ content: "The miller waves you off.", toolCalls: [] }]);
    const bk = bkReply('{"calls":[{"tool":"update_entity","args":{"name":"Old Marn","set_notes":{"mood":"angry"}}}]}');
    await runTurn(dm, buildTools(), { state }, "leave", pipeline(bk));
    expect(state.entities["old-marn"]?.notes).toEqual({});
  });
});

describe("bookkeeper config resolution", () => {
  it("is null — the split is off — when no model is configured", () => {
    expect(resolveBookkeeperConfig(env({ WARDEN_API_KEY: "sk" }))).toBeNull();
  });

  it("an env-var model inherits the main model's base URL and key, with a 30s default timeout", () => {
    const cfg = resolveBookkeeperConfig(env({ WARDEN_API_KEY: "sk", WARDEN_BOOKKEEPER_MODEL: "qwen/flash" }));
    expect(cfg).toMatchObject({ apiKey: "sk", baseUrl: "https://api.openai.com/v1", model: "qwen/flash" });
    expect(cfg!.timeoutMs).toBe(30_000);
  });

  it("the config-file section selects its own base URL, key variable, and timeout", async () => {
    const file = path.join(dir, "config.json");
    await writeFile(
      file,
      JSON.stringify({
        provider: "deepseek",
        bookkeeper: { model: "qwen3.7-flash", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "BAILIAN_KEY", timeoutMs: 5000 },
      }),
      "utf8",
    );
    const cfg = resolveBookkeeperConfig(
      env({ WARDEN_CONFIG: file, DEEPSEEK_API_KEY: "main-key", BAILIAN_KEY: "bk-key" }),
    );
    expect(cfg).toMatchObject({
      apiKey: "bk-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen3.7-flash",
      timeoutMs: 5000,
    });
  });

  it("env overrides beat the config-file section", async () => {
    const file = path.join(dir, "config.json");
    await writeFile(file, JSON.stringify({ bookkeeper: { model: "from-file" } }), "utf8");
    const cfg = resolveBookkeeperConfig(
      env({ WARDEN_CONFIG: file, WARDEN_API_KEY: "sk", WARDEN_BOOKKEEPER_MODEL: "from-env", WARDEN_BOOKKEEPER_TIMEOUT_MS: "1500" }),
    );
    expect(cfg).toMatchObject({ model: "from-env", timeoutMs: 1500 });
  });

  it("rejects credentials smuggled into the bookkeeper section", async () => {
    const file = path.join(dir, "config.json");
    await writeFile(file, JSON.stringify({ bookkeeper: { model: "m", apiKey: "nope" } }), "utf8");
    expect(() => resolveBookkeeperConfig(env({ WARDEN_CONFIG: file, WARDEN_API_KEY: "sk" }))).toThrow(/bookkeeper\.apiKey/);
  });
});

describe("the split persona", () => {
  it("the unified persona still instructs ledger tool use", () => {
    expect(SYSTEM_PROMPT).toContain("apply it with update_entity");
    expect(SYSTEM_PROMPT).toContain("call add_memory");
  });

  it("the split persona keeps memory with the DM and hands the ledger to the record", () => {
    expect(SYSTEM_PROMPT_SPLIT).not.toContain("update_entity");
    expect(SYSTEM_PROMPT_SPLIT).toContain("add_memory"); // durable facts stay the Warden's call
    expect(SYSTEM_PROMPT_SPLIT).toContain("register_entity");
    expect(SYSTEM_PROMPT_SPLIT).toContain("the record files them after the turn"); // the split's ledger instruction
    // The nudge against leaning on entity registration alone:
    expect(SYSTEM_PROMPT_SPLIT).toContain("the ledger does not do this for you");
  });
});

describe("session wiring", () => {
  it("mock runs stay unified unless a bookkeeper script is given", async () => {
    const unified = await bootstrapSession({ campaign: "u", mockScript: "[]" }, new SqliteStore());
    expect(unified.bookkeeper).toBeNull();
    const split = await bootstrapSession(
      { campaign: "s", mockScript: "[]", mockBookkeeperScript: "[]" },
      new SqliteStore(),
    );
    expect(split.bookkeeper).toBeInstanceOf(MockLlm);
    expect(split.notices.some((n) => n.includes("bookkeeper split"))).toBe(true);
  });
});
