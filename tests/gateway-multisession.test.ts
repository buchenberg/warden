import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { startWebServer, type RunningWebServer } from "../src/server/gateway.js";
import { SqliteStore } from "../src/store/sqlite-store.js";
import type { ServerMessage } from "../src/server/protocol.js";

/**
 * Multi-session gateway: many campaigns per process, sockets bound to the
 * campaign they opened, per-campaign turn serialization, idle eviction that
 * reloads from the store. All against the real server over real websockets
 * with the mock LLM.
 */

const ONE_REPLY = JSON.stringify([{ content: "The reeds whisper of goblins.", toolCalls: [] }]);

let server: RunningWebServer | null = null;

async function start(opts: { idleSessionMs?: number } = {}): Promise<RunningWebServer> {
  const dir = await mkdtemp(path.join(tmpdir(), "warden-multi-"));
  process.env.WARDEN_SAVES_DIR = dir;
  server = await startWebServer(0, "127.0.0.1", {
    store: new SqliteStore(),
    session: { mockScript: ONE_REPLY },
    ...(opts.idleSessionMs !== undefined ? { idleSessionMs: opts.idleSessionMs } : {}),
  });
  return server;
}

afterEach(async () => {
  delete process.env.WARDEN_SAVES_DIR;
  await server?.close();
  server = null;
});

interface Client {
  send(m: unknown): void;
  /** Next message, skipping the ones a filter discards. */
  next(filter?: (m: ServerMessage) => boolean): Promise<ServerMessage>;
  close(): Promise<void>;
}

function connect(port: number): Promise<Client> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
  // An inbox with wake-ups: every message is kept until some next() takes
  // it, and every waiter re-scans the inbox after each arrival.
  const inbox: ServerMessage[] = [];
  const wakeups: (() => void)[] = [];
  socket.on("message", (raw) => {
    inbox.push(JSON.parse(raw.toString()) as ServerMessage);
    while (wakeups.length) wakeups.shift()!();
  });
  const next = async (filter?: (m: ServerMessage) => boolean): Promise<ServerMessage> => {
    for (;;) {
      const i = inbox.findIndex((m) => (filter ? filter(m) : true));
      if (i >= 0) return inbox.splice(i, 1)[0]!;
      await new Promise<void>((res) => wakeups.push(res));
    }
  };
  return new Promise((resolve, reject) => {
    socket.once("open", () =>
      resolve({
        send: (m) => socket.send(JSON.stringify(m)),
        next,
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

function sessionMsg(m: ServerMessage): Extract<ServerMessage, { type: "session" }> {
  if (m.type !== "session") throw new Error(`expected session, got ${m.type}`);
  return m;
}

function closedMsg(m: ServerMessage): Extract<ServerMessage, { type: "closed" }> {
  if (m.type !== "closed") throw new Error(`expected closed, got ${m.type}`);
  return m;
}

describe("multi-session gateway", () => {
  it("runs two campaigns concurrently without event cross-talk", async () => {
    const srv = await start();
    const alice = await connect(srv.port);
    const bob = await connect(srv.port);
    await alice.next(); // hello
    await bob.next(); // hello

    alice.send({ type: "open", name: "alpha" });
    bob.send({ type: "open", name: "beta" });
    expect(sessionMsg(await alice.next((m) => m.type === "session")).campaign).toBe("alpha");
    expect(sessionMsg(await bob.next((m) => m.type === "session")).campaign).toBe("beta");

    // Both turns in flight at once; each socket must see only its own turn.
    alice.send({ type: "input", text: "alice strikes" });
    bob.send({ type: "input", text: "bob parries" });
    const seen: string[] = [];
    await Promise.all([
      (async () => {
        for (;;) {
          const m = await alice.next();
          if (m.type === "event" && m.event === "turn:started") seen.push(m.data.input);
          if (m.type === "session") break;
        }
      })(),
      (async () => {
        for (;;) {
          const m = await bob.next();
          if (m.type === "event" && m.event === "turn:started") seen.push(m.data.input);
          if (m.type === "session") break;
        }
      })(),
    ]);
    expect(seen).toEqual(["alice strikes", "bob parries"]);

    await alice.close();
    await bob.close();
  });

  it("two sockets watching the same campaign share one session", async () => {
    const srv = await start();
    const a = await connect(srv.port);
    const b = await connect(srv.port);
    await a.next();
    await b.next();

    a.send({ type: "open", name: "shared" });
    const first = sessionMsg(await a.next((m) => m.type === "session"));
    expect(first.campaign).toBe("shared");
    expect(first.turn).toBe(1);
    expect(first.notices).toContain("no save 'shared' — starting a fresh campaign");

    // B joins the live campaign first: same turn state, no fresh-start notices.
    b.send({ type: "open", name: "shared" });
    const joined = sessionMsg(await b.next((m) => m.type === "session"));
    expect(joined.campaign).toBe("shared");
    expect(joined.turn).toBe(1); // joined before any turn ran
    expect(joined.notices).toEqual([]);

    // A runs a turn; both sockets watch the shared session, so both see the
    // turn's events. Only A, who asked, gets the refreshed snapshot.
    a.send({ type: "input", text: "hello warden" });
    await a.next((m) => m.type === "event" && m.event === "narration");
    await b.next((m) => m.type === "event" && m.event === "narration");
    await b.next((m) => m.type === "event" && m.event === "turn:committed");
    const after = sessionMsg(await a.next((m) => m.type === "session"));
    expect(after.turn).toBe(2);

    await a.close();
    await b.close();
  });

  it("simultaneous opens of the same campaign bootstrap it exactly once", async () => {
    const srv = await start();
    const a = await connect(srv.port);
    const b = await connect(srv.port);
    await a.next();
    await b.next();

    // Both race to open the same missing save; creation is serialized so
    // one bootstraps and the other joins — no forked in-memory states.
    a.send({ type: "open", name: "race" });
    b.send({ type: "open", name: "race" });
    const [sa, sb] = await Promise.all([
      a.next((m) => m.type === "session").then(sessionMsg),
      b.next((m) => m.type === "session").then(sessionMsg),
    ]);
    const noticeCounts = [sa.notices, sb.notices]
      .map((n) => n.some((line) => line.startsWith("no save 'race'")))
      .filter(Boolean);
    expect(sa.campaign).toBe("race");
    expect(sb.campaign).toBe("race");
    expect(noticeCounts).toHaveLength(1);

    await a.close();
    await b.close();
  });

  it("evicts an idle session and reloads it from the store on reopen", async () => {
    const srv = await start({ idleSessionMs: 80 });
    const a = await connect(srv.port);
    await a.next();

    a.send({ type: "open", name: "dozy" });
    expect(sessionMsg(await a.next((m) => m.type === "session")).campaign).toBe("dozy");
    a.send({ type: "input", text: "one turn" });
    const afterTurn = sessionMsg(await a.next((m) => m.type === "session"));
    expect(afterTurn.turn).toBe(2); // committed and durable

    // Idleness evicts the live session; the socket is told and parked.
    const closed = closedMsg(await a.next((m) => m.type === "closed"));
    expect(closed.reason).toContain("dozy");

    // Reopening reloads from the store — the committed turn survived.
    a.send({ type: "open", name: "dozy" });
    const reopened = sessionMsg(await a.next((m) => m.type === "session"));
    expect(reopened.campaign).toBe("dozy");
    expect(reopened.turn).toBe(2);
    expect(reopened.notices).toEqual([]); // a named load is silent

    await a.close();
  });
});
