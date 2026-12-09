/**
 * The web gateway: a third surface over the same engine, beside the REPL and
 * the TUI. node:http serves the static browser client; `ws` carries a small
 * JSON protocol (protocol.ts) in both directions. The engine is untouched —
 * the gateway bootstraps a session like any other frontend and forwards
 * bus events to the socket.
 *
 * Phase 1 is single-player by design: one session per process, all sockets
 * observe the same campaign. Multi-session/multiplayer is a later change to
 * this file only, which is the point of the surface/Engine split.
 */
import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { EventBus, type GameEventMap, type GameEventType } from "../events/bus.js";
import { bootstrapSession, type SessionOptions } from "../cli/session.js";
import { buildTools } from "../tools/entities.js";
import { resolveStore, type CampaignStore } from "../store/campaign-store.js";
import { runTurn } from "../agent/loop.js";
import { defaultPipeline } from "../agent/middleware/index.js";
import { statusLine } from "../cli/status.js";
import type { ClientMessage, ServerMessage } from "./protocol.js";

/** Static files the server will hand out — an allowlist, not a file server. */
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/client.js": { file: "client.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const HELP = [
  "commands:",
  "  /save          save the campaign",
  "  /facts         list durable memories",
  "  /summary       show the rolling summary",
  "anything else is said to the Warden.",
];

export interface WebServerOptions {
  /** Defaults from the CLI (--campaign/--scenario/--mock) merged into open. */
  session?: SessionOptions | undefined;
  store?: CampaignStore | undefined;
  publicDir?: string | undefined;
}

interface LiveSession {
  bus: EventBus;
  unsubscribe: () => void;
}

export interface RunningWebServer {
  port: number;
  close(): Promise<void>;
}

export async function startWebServer(
  port: number,
  host: string,
  opts: WebServerOptions = {},
): Promise<RunningWebServer> {
  const store = opts.store ?? resolveStore();
  const publicDir = opts.publicDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

  // One session per process (phase 1); null until a client opens a campaign.
  let session: LiveSession | null = null;
  const sockets = new Set<WebSocket>();

  const server = http.createServer(async (req, res) => {
    const entry = req.url ? STATIC_FILES[req.url.split("?")[0]!] : undefined;
    if (!entry || req.method !== "GET") {
      res.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(path.join(publicDir, entry.file));
      res.writeHead(200, { "content-type": entry.type }).end(body);
    } catch {
      res.writeHead(500).end("client files missing");
    }
  });

  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => void onMessage(socket, raw.toString()));
    // Greet with the save list; the client picks a campaign and opens it.
    void store
      .list()
      .then((campaigns) => {
        const hint = opts.session?.campaign;
        send(socket, { type: "hello", campaigns, ...(hint ? { hint } : {}) });
      })
      .catch((err) => send(socket, { type: "error", message: `could not list saves: ${(err as Error).message}` }));
  });

  /** Inputs must not run turns concurrently; serialize them behind one chain. */
  let queue: Promise<void> = Promise.resolve();

  async function onMessage(socket: WebSocket, raw: string): Promise<void> {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      send(socket, { type: "error", message: "messages must be JSON" });
      return;
    }
    if (msg.type === "open") {
      queue = queue.then(async () => {
        try {
          await openSession(socket, msg.name);
        } catch (err) {
          send(socket, { type: "error", message: `could not open campaign: ${(err as Error).message}` });
        }
      });
      return;
    }
    if (msg.type === "input") {
      queue = queue.then(async () => {
        try {
          await handleInput(socket, msg.text);
        } catch (err) {
          send(socket, { type: "error", message: (err as Error).message });
        }
      });
      return;
    }
    send(socket, { type: "error", message: `unknown message type` });
  }

  /** Bootstrapped session state held by the closure after open. */
  let boot: Awaited<ReturnType<typeof bootstrapSession>> | null = null;
  /** One tool catalog for the session: the loop dispatches it and, when the
   * split is active, the bookkeeper middleware emits against it too. */
  const tools = buildTools();
  /** Startup notices from the last open, consumed by the next snapshot. */
  let pendingNotices: string[] = [];

  async function openSession(socket: WebSocket, name?: string): Promise<void> {
    const merged: SessionOptions = { ...opts.session, campaign: name ?? opts.session?.campaign };
    boot = await bootstrapSession(merged, store);
    session?.unsubscribe();
    const bus = new EventBus();
    session = { bus, unsubscribe: bus.onAny((event, data) => broadcastEvent(event, data)) };
    pendingNotices = boot.notices;
    send(socket, sessionSnapshot());
  }

  function sessionSnapshot(): Extract<ServerMessage, { type: "session" }> {
    const state = boot?.state;
    const notices = pendingNotices;
    pendingNotices = [];
    return {
      type: "session",
      campaign: state?.campaignName ?? "",
      turn: state?.turn ?? 0,
      status: state ? statusLine(state) : null,
      notices,
    };
  }

  function broadcastEvent<K extends GameEventType>(event: K, data: GameEventMap[K]): void {
    // The correlated pair (event, data) is exactly one envelope member; TS
    // cannot prove that for the generic pair, so assert it here, once.
    broadcast({ type: "event", event, data } as ServerMessage);
  }

  async function handleInput(socket: WebSocket, text: string): Promise<void> {
    const input = text.trim();
    if (!input) return;
    if (!boot || !session) {
      send(socket, { type: "error", message: "open a campaign first" });
      return;
    }
    if (input === "/help") {
      send(socket, { type: "info", lines: HELP });
      return;
    }
    if (input === "/save") {
      const file = await store.save(boot.state);
      send(socket, { type: "saved", path: file });
      return;
    }
    if (input === "/facts") {
      send(socket, { type: "info", lines: boot.state.memories.map((m) => `[${m.importance}] ${m.fact}`) });
      return;
    }
    if (input === "/summary") {
      send(socket, { type: "info", lines: [boot.state.summary || "(no summary yet — too few turns)"] });
      return;
    }

    // A player turn: same loop, same pipeline as the REPL — this surface
    // only differs in where input comes from and where events go.
    await runTurn(
      boot.llm,
      tools,
      { state: boot.state, events: session.bus, splitBookkeeping: !!boot.bookkeeper },
      input,
      defaultPipeline(boot.llm, {
        store,
        embedder: boot.embedder,
        ...(boot.bookkeeper ? { bookkeeper: { llm: boot.bookkeeper, tools } } : {}),
      }),
    );
    send(socket, sessionSnapshot());
  }

  function send(socket: WebSocket, msg: ServerMessage): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
  }

  function broadcast(msg: ServerMessage): void {
    for (const s of sockets) send(s, msg);
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address ? address.port : port,
        close: () =>
          new Promise<void>((res, rej) => {
            for (const s of sockets) s.close();
            wss.close();
            server.close(() => res());
            server.once("error", rej);
          }),
      });
    });
  });
}
