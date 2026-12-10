import { describe, expect, it, afterEach } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { startWebServer, type RunningWebServer } from "../src/server/gateway.js";
import { SqliteStore } from "../src/store/sqlite-store.js";
import type { ServerMessage } from "../src/server/protocol.js";

/**
 * Integration: the real gateway over a real websocket — the same check a
 * browser does. The LLM is a mock script; the store is an isolated tmp dir.
 */

const ONE_REPLY = JSON.stringify([{ content: "The reeds whisper of goblins.", toolCalls: [] }]);

let server: RunningWebServer | null = null;

/** The scenarios hello offers: a controlled one, so the test is deterministic. */
const SCENARIO_YAML = `id: test-bounty
title: A Test Bounty
premise: Someone burned a barn.
acts:
  - title: The Search
    goal: Find the arsonist.
`;

async function start(opts: { mockScript?: string; scenario?: boolean }): Promise<RunningWebServer> {
  const dir = await mkdtemp(path.join(tmpdir(), "warden-gateway-"));
  const store = new SqliteStore();
  process.env.WARDEN_SAVES_DIR = dir;
  const scenariosDir = path.join(dir, "scenarios");
  if (opts.scenario) {
    await mkdir(scenariosDir);
    await writeFile(path.join(scenariosDir, "test-bounty.yaml"), SCENARIO_YAML);
    process.env.WARDEN_SCENARIOS_DIR = scenariosDir;
  } else {
    process.env.WARDEN_SCENARIOS_DIR = path.join(dir, "none"); // does not exist
  }
  server = await startWebServer(0, "127.0.0.1", {
    store,
    // The client source doubles as the served dir in tests: no build needed,
    // and the page it serves is the same one vite emits to public/.
    publicDir: path.resolve(fileURLToPath(new URL("../web", import.meta.url))),
    session: { mockScript: opts.mockScript ?? ONE_REPLY },
  });
  return server;
}

afterEach(async () => {
  delete process.env.WARDEN_SAVES_DIR;
  delete process.env.WARDEN_SCENARIOS_DIR;
  await server?.close();
  server = null;
});

function connect(port: number): Promise<{ send: (m: unknown) => void; next: () => Promise<ServerMessage>; close: () => Promise<void> }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
  const waiting: ServerMessage[] = [];
  const listeners: ((m: ServerMessage) => void)[] = [];
  socket.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as ServerMessage;
    const l = listeners.shift();
    if (l) l(msg);
    else waiting.push(msg);
  });
  return new Promise((resolve, reject) => {
    socket.once("open", () =>
      resolve({
        send: (m) => socket.send(JSON.stringify(m)),
        next: () =>
          new Promise<ServerMessage>((res) => {
            const m = waiting.shift();
            if (m) res(m);
            else listeners.push(res);
          }),
        close: () =>
          new Promise<void>((res) => {
            socket.once("close", () => res());
            socket.close();
          }),
      }),
    );
    socket.once("error", reject);
  });
}

describe("web gateway", () => {
  it("greets with the campaign list, serves the client, and runs a turn over ws", async () => {
    const srv = await start({});
    const client = await connect(srv.port);

    const hello = await client.next();
    expect(hello).toEqual({ type: "hello", campaigns: [], scenarios: [], hint: undefined });

    client.send({ type: "open" });
    const session = await client.next();
    expect(session.type).toBe("session");
    if (session.type !== "session") throw new Error("unreachable");
    expect(session.campaign).toBe("campaign");
    expect(session.turn).toBe(1);
    expect(session.notices).toContain("new campaign 'campaign'");

    client.send({ type: "input", text: "hello warden" });
    // Events stream in engine order: turn starts, maybe dice/tools, then
    // narration, then a fresh session snapshot once the turn is durable.
    let started = false;
    let warden = "";
    let after: Extract<ServerMessage, { type: "session" }> | null = null;
    for (;;) {
      const msg = await client.next();
      if (msg.type === "event" && msg.event === "turn:started") started = true;
      if (msg.type === "event" && msg.event === "narration") warden = msg.data.text;
      if (msg.type === "session") {
        after = msg;
        break;
      }
    }
    expect(started).toBe(true);
    expect(warden).toBe("The reeds whisper of goblins.");
    expect(after?.turn).toBe(2);

    client.send({ type: "input", text: "/save" });
    const saved = await client.next();
    expect(saved.type).toBe("saved");

    client.send({ type: "input", text: "/facts" });
    const facts = await client.next();
    expect(facts.type).toBe("info");

    await client.close();
  });

  it("delivers a question only after the narration — the dialog ends the turn", async () => {
    const srv = await start({
      mockScript: JSON.stringify([
        {
          content: null,
          toolCalls: [
            {
              id: "c1",
              name: "ask_player",
              args: '{"question":"The toll-keeper blocks the way. What do you do?","choices":["fight","talk"]}',
            },
          ],
        },
        { content: "The toll-keeper plants his staff in the mud.", toolCalls: [] },
      ]),
    });
    const client = await connect(srv.port);
    await client.next(); // hello
    client.send({ type: "open" });
    await client.next(); // session snapshot

    client.send({ type: "input", text: "approach the gate" });
    // The browser renders as events arrive: whatever the wire order is, the
    // dialog must come after the narration has already landed.
    const order: string[] = [];
    let warden = "";
    for (;;) {
      const msg = await client.next();
      if (msg.type === "event") {
        order.push(msg.event);
        if (msg.event === "narration") warden = (msg.data as { text: string }).text;
      }
      if (msg.type === "session") break;
    }
    expect(warden).toBe("The toll-keeper plants his staff in the mud.");
    expect(order.indexOf("question:posed")).toBeGreaterThan(order.indexOf("narration"));
    expect(order.indexOf("question:posed")).toBeGreaterThan(order.indexOf("turn:committed"));
    expect(order.indexOf("question:posed")).toBe(order.length - 1); // the dialog is the turn's last event
    await client.close();
  });

  it("lists saved campaigns in hello and resumes one by name", async () => {
    const srv = await start({});
    // Save one campaign through the store the gateway uses.
    const { newState } = await import("../src/store/state.js");
    const store = new SqliteStore();
    const state = newState("marsh-run");
    state.turn = 4;
    await store.save(state);

    const client = await connect(srv.port);
    const hello = await client.next();
    expect(hello.type).toBe("hello");
    if (hello.type !== "hello") throw new Error("unreachable");
    expect(hello.campaigns).toContain("marsh-run");

    client.send({ type: "open", name: "marsh-run" });
    const session = await client.next();
    expect(session.type).toBe("session");
    if (session.type !== "session") throw new Error("unreachable");
    expect(session.campaign).toBe("marsh-run");
    expect(session.turn).toBe(4);
    // A named load is silent by design (the snapshot carries campaign+turn);
    // only fresh starts and scenario changes produce notices.
    expect(session.notices).toEqual([]);

    await client.close();
  });

  it("replays the transcript when a campaign is resumed, as if the player never left", async () => {
    const srv = await start({});
    // A campaign with one played turn on record: dice, a tool call, narration.
    const { newState, recordTurn } = await import("../src/store/state.js");
    const store = new SqliteStore();
    const state = newState("marsh-run");
    recordTurn(
      state,
      "I scan the reeds",
      "The reeds whisper of goblins.",
      [
        { name: "roll_dice", args: '{"expression":"1d20+2","reason":"perception"}', result: '{"total":11}' },
        {
          name: "update_entity",
          args: '{"name":"X"}',
          result: '{"error":"no tracked entity \'X\'","code":"not_found"}',
        },
        {
          name: "update_entity",
          args: '{"name":"Torrance","hp_delta":-2}',
          result: '{"name":"Torrance","changes":["hp 9/11"]}',
          by: "bookkeeper",
        },
      ],
    );
    state.diceLog.push({
      turn: 1,
      expression: "1d20+2",
      reason: "perception (Torrance)",
      total: 11,
      rolls: [9],
    });
    await store.save(state);

    const client = await connect(srv.port);
    await client.next(); // hello
    client.send({ type: "open", name: "marsh-run" });
    const session = await client.next();
    expect(session.type).toBe("session");
    const history = await client.next();
    expect(history).toEqual({
      type: "history",
      turns: [
        {
          number: 1,
          player: "I scan the reeds",
          dice: [{ expression: "1d20+2", reason: "perception (Torrance)", total: 11 }],
          toolCalls: [
            { name: "roll_dice", args: '{"expression":"1d20+2","reason":"perception"}', ok: true, by: "warden" },
            { name: "update_entity", args: '{"name":"X"}', ok: false, by: "warden", error: "no tracked entity 'X'" },
            { name: "update_entity", args: '{"name":"Torrance","hp_delta":-2}', ok: true, by: "bookkeeper" },
          ],
          warden: "The reeds whisper of goblins.",
        },
      ],
    });

    await client.close();
  });

  it("reports harness health on demand: failures by tool, memories, bookkeeper", async () => {
    const srv = await start({});
    const { newState, recordTurn } = await import("../src/store/state.js");
    const store = new SqliteStore();
    const state = newState("sick-run");
    recordTurn(
      state,
      "I try things",
      "It does not go well.",
      [
        {
          name: "update_entity",
          args: '{"name":"X"}',
          result: '{"error":"no tracked entity \'X\'","code":"not_found"}',
          by: "bookkeeper",
        },
        { name: "roll_dice", args: '{"expression":"1d20"}', result: '{"total":11}' },
      ],
    );
    state.memories.push({ id: "fact-1", fact: "The padlock is goblin work.", importance: 3, turn: 1 });
    await store.save(state);

    const client = await connect(srv.port);
    await client.next(); // hello
    client.send({ type: "open", name: "sick-run" });
    await client.next(); // session
    await client.next(); // history
    client.send({ type: "input", text: "/health" });
    const report = await client.next();
    expect(report.type).toBe("info");
    if (report.type !== "info") throw new Error("unreachable");
    const text = report.lines.join("\n");
    expect(text).toContain("harness report — 'sick-run', 1 turns recorded");
    expect(text).toContain("bookkeeper:");
    expect(text).toContain("memories: 1 (latest recorded on turn 1)");
    expect(text).toContain("tool calls: 2, failures: 1 (bookkeeper 1)");
    expect(text).toContain("update_entity [bookkeeper]: 1");
    expect(text).toContain("turn 1 — update_entity [bookkeeper]: no tracked entity 'X'");

    await client.close();
  });

  it("carries the tabletop pane on the session snapshot: scenario, character, co-located NPCs", async () => {
    const srv = await start({ scenario: true });
    const { newState } = await import("../src/store/state.js");
    const store = new SqliteStore();
    const state = newState("pane-run");
    state.scenarioId = "test-bounty";
    state.act = 1;
    // No keyed location in the scenario: the pane falls back to the scene text.
    state.scene = { location: "Ford's Crossing", description: "", timeOfDay: "dusk", presentNpcs: [] };
    state.locations = { current: "fords-crossing", revealed: {}, notes: {} };
    state.character = {
      name: "Torrance",
      class: "ranger",
      level: 1,
      abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
      hp: { current: 9, max: 11 },
      ac: 13,
      proficiencyBonus: 2,
      inventory: [
        { name: "torch", qty: 3 },
        { name: "rope", qty: 1, description: "hemp, 50 feet" },
      ],
      gold: 15,
      conditions: ["frightened"],
      skills: [],
      saves: [],
      xp: 0,
      spells: [],
      slots: { max: {}, used: {} },
      concentration: null,
      hitDice: { used: 0, total: 1 },
    };
    state.entities["maud"] = {
      id: "maud",
      name: "Maud",
      kind: "npc",
      description: "Keeps the bar.",
      hp: { current: 11, max: 11 },
      ac: 10,
      locationId: "fords-crossing",
      notes: {},
    };
    state.entities["goblin"] = {
      id: "goblin",
      name: "Goblin",
      kind: "creature",
      description: "Lurks in the pit.",
      locationId: "the-pit",
      notes: {},
    };
    await store.save(state);

    const client = await connect(srv.port);
    await client.next(); // hello
    client.send({ type: "open", name: "pane-run" });
    const session = await client.next();
    expect(session.type).toBe("session");
    if (session.type !== "session") throw new Error("unreachable");
    expect(session.table.scenario).toEqual({ title: "A Test Bounty", act: 1, acts: 1, actTitle: "The Search" });
    expect(session.table.location).toBe("Ford's Crossing");
    expect(session.table.character).toEqual({
      name: "Torrance",
      class: "ranger",
      level: 1,
      hp: { current: 9, max: 11 },
      ac: 13,
      abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
      conditions: ["frightened"],
      inventory: [{ name: "torch", qty: 3 }, { name: "rope", qty: 1 }],
      gold: 15,
    });
    // Only what shares the current location: Maud here, the goblin elsewhere.
    expect(session.table.npcs).toEqual([
      { name: "Maud", hp: { current: 11, max: 11 }, ac: 10, conditions: [], description: "Keeps the bar." },
    ]);

    await client.close();
  });

  it("offers scenarios in hello and attaches one to a new campaign", async () => {
    const srv = await start({ scenario: true });
    const client = await connect(srv.port);
    const hello = await client.next();
    expect(hello.type).toBe("hello");
    if (hello.type !== "hello") throw new Error("unreachable");
    expect(hello.scenarios).toEqual([{ id: "test-bounty", title: "A Test Bounty" }]);

    // A new campaign opened with the scenario: the session snapshot carries
    // it as a notice, the scenario is part of the saved state.
    client.send({ type: "open", scenario: "test-bounty" });
    const session = await client.next();
    expect(session.type).toBe("session");
    if (session.type !== "session") throw new Error("unreachable");
    expect(session.notices.join("\n")).toContain("A Test Bounty");
    await client.next(); // history: empty for a brand-new campaign

    client.send({ type: "input", text: "/save" });
    const saved = await client.next();
    expect(saved.type).toBe("saved");
    const { SqliteStore: Store } = await import("../src/store/sqlite-store.js");
    const state = await new Store().load(session.campaign);
    expect(state.scenarioId).toBe("test-bounty");

    await client.close();
  });

  it("rejects unknown messages and turns before open without crashing", async () => {
    const srv = await start({});
    const client = await connect(srv.port);
    await client.next(); // hello

    client.send({ type: "input", text: "too early" });
    const err = await client.next();
    expect(err).toEqual({ type: "error", message: "open a campaign first" });

    client.send({ type: "nonsense" });
    const err2 = await client.next();
    expect(err2).toEqual({ type: "error", message: "unknown message type" });

    // The connection survives both; a turn still works afterwards.
    client.send({ type: "open" });
    const session = await client.next();
    expect(session.type).toBe("session");
    await client.close();
  });

  it("serves the static browser client", async () => {
    const srv = await start({});
    const index = await fetch(`http://127.0.0.1:${srv.port}/`);
    expect(index.status).toBe(200);
    const body = await index.text();
    expect(body).toContain("The Warden");
    const missing = await fetch(`http://127.0.0.1:${srv.port}/nope`);
    expect(missing.status).toBe(404);
  });

  it("reports health honestly: 200 with a usable saves dir, 503 without one", async () => {
    const srv = await start({});
    const ok = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { ok: boolean };
    expect(body.ok).toBe(true);

    // A saves dir that cannot be written is exactly what the probe exists to
    // catch (bad volume mount) — the server stays up and says so.
    process.env.WARDEN_SAVES_DIR = "/proc/definitely-not-writable";
    const bad = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    expect(bad.status).toBe(503);
    const badBody = (await bad.json()) as { ok: boolean };
    expect(badBody.ok).toBe(false);
  });
});
