import { describe, expect, it, afterEach } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
