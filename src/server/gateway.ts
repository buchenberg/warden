/**
 * The web gateway: a third surface over the same engine, beside the REPL and
 * the TUI. node:http serves the static browser client; `ws` carries a small
 * JSON protocol (protocol.ts) in both directions. The engine is untouched —
 * the gateway bootstraps a session like any other frontend and forwards
 * bus events to the sockets watching that campaign.
 *
 * Multi-session: one process hosts many campaigns. Each live campaign owns
 * its bootstrapped state, its event bus subscriptions, its sockets, and its
 * input queue — turns within a campaign serialize, campaigns run
 * concurrently. An idle session is evicted (memory back, subscriptions
 * dropped); every turn is already durable, so reopening reloads from the
 * store and play continues. The engine never knows any of this.
 */
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { DeferredQuestionBus, type EventBus } from "../events/bus.js";
import { bootstrapSession, type BootstrappedSession, type SessionOptions } from "../cli/session.js";
import { buildTools } from "../tools/entities.js";
import { BOOKKEEPER_TOOLS } from "../tools/exposure.js";
import { resolveStore, type CampaignStore } from "../store/campaign-store.js";
import { listScenarios, loadScenario, currentAct } from "../content/scenario.js";
import { runTurn } from "../agent/loop.js";
import { defaultPipeline } from "../agent/middleware/index.js";
import { statusLine } from "../cli/status.js";
import type { ClientMessage, ServerMessage } from "./protocol.js";

/** Static files the server will hand out — an allowlist, not a file server.
 * public/ is the vite build output (web/ is the source); the names are pinned
 * in vite.config.ts's rollupOptions so this list stays stable. */
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/client.js": { file: "client.js", type: "text/javascript; charset=utf-8" },
  "/index.css": { file: "index.css", type: "text/css; charset=utf-8" },
};

/** Custom close code for a bad or missing access token. */
export const UNAUTHORIZED_CLOSE_CODE = 4401;

const HELP = [
  "commands:",
  "  /save          save the campaign",
  "  /facts         list durable memories",
  "  /summary       show the rolling summary",
  "  /health        harness report: tool failures, memories, bookkeeper",
  "anything else is said to the Warden.",
];

/** A harness report for the player's eyes: where the Warden fought the tools
 * and lost, and whether anything is actually being remembered. Failures are
 * read from the transcript — the same {error, code} contract the dispatcher
 * returns live — so the report is durable across resumes. */
function healthReport(boot: BootstrappedSession): string[] {
  const { state, bookkeeperModel } = boot;
  const lines = [
    `harness report — '${state.campaignName}', ${state.transcript.length} turns recorded`,
    `bookkeeper: ${bookkeeperModel ? `active (${bookkeeperModel})` : "unified — one model narrates and keeps the ledger"}`,
  ];
  if (state.memories.length) {
    const latest = state.memories.reduce((a, b) => (b.turn > a.turn ? b : a));
    lines.push(`memories: ${state.memories.length} (latest recorded on turn ${latest.turn})`);
  } else {
    lines.push("memories: none recorded — durable facts only persist via add_memory");
  }
  const failures: { turn: number; name: string; error: string; by: string }[] = [];
  let calls = 0;
  for (const t of state.transcript) {
    for (const c of t.toolCalls) {
      calls++;
      try {
        const parsed = JSON.parse(c.result) as { error?: unknown };
        if (typeof parsed.error === "string")
          failures.push({ turn: t.number, name: c.name, error: parsed.error, by: actorOf(c, boot) });
      } catch {
        // A non-JSON result is a success the tool formatted itself.
      }
    }
  }
  const byActor = failures.reduce((m, f) => m.set(f.by, (m.get(f.by) ?? 0) + 1), new Map<string, number>());
  lines.push(`tool calls: ${calls}, failures: ${failures.length}${[...byActor].map(([a, n]) => ` (${a} ${n})`).join("")}`);
  if (failures.length) {
    const byTool = new Map<string, number>();
    for (const f of failures) byTool.set(`${f.name} [${f.by}]`, (byTool.get(`${f.name} [${f.by}]`) ?? 0) + 1);
    lines.push("failures by tool:");
    for (const [name, count] of [...byTool].sort((a, b) => b[1] - a[1])) lines.push(`  ${name}: ${count}`);
    lines.push("most recent:");
    for (const f of failures.slice(-5)) lines.push(`  turn ${f.turn} — ${f.name} [${f.by}]: ${f.error}`);
  }
  return lines;
}

/** Who made this call. The record says so when it can; older records predate
 * attribution, but in a split campaign the bookkeeper's tools were never
 * dispatchable by the Warden — an unattributed one is the bookkeeper's. */
function actorOf(
  call: { name: string; by?: "warden" | "bookkeeper" },
  boot: BootstrappedSession,
): "warden" | "bookkeeper" {
  if (call.by) return call.by;
  if (boot.bookkeeper && (BOOKKEEPER_TOOLS as readonly string[]).includes(call.name)) return "bookkeeper";
  return "warden";
}

/** How long a session lives without activity before it is evicted. */
const DEFAULT_IDLE_SESSION_MS = 30 * 60_000;

export interface WebServerOptions {
  /** Defaults from the CLI (--campaign/--scenario/--mock) merged into open. */
  session?: SessionOptions | undefined;
  store?: CampaignStore | undefined;
  publicDir?: string | undefined;
  /** Idle eviction timeout; tests inject a short one. */
  idleSessionMs?: number | undefined;
  /**
   * Gate for the websocket: clients must send it as ?token= in the URL.
   * Undefined means open access (local play). Static files stay public
   * either way — without a socket they drive nothing.
   */
  accessToken?: string | undefined;
}

/** One live campaign: the bootstrap result plus everything watching it. */
interface LiveSession {
  name: string;
  boot: BootstrappedSession;
  bus: EventBus;
  unsubscribe: () => void;
  sockets: Set<WebSocket>;
  /** Inputs within a campaign serialize behind this chain. */
  queue: Promise<void>;
  idle: NodeJS.Timeout;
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
  const idleMs = opts.idleSessionMs ?? DEFAULT_IDLE_SESSION_MS;

  const sessions = new Map<string, LiveSession>();
  /** Which session each socket is watching; every socket watches at most one. */
  const watchedBy = new Map<WebSocket, LiveSession>();
  /** Every connected client — shutdown must close them all, watched or not. */
  const clients = new Set<WebSocket>();

  const server = http.createServer(async (req, res) => {
    // The container probes this: the store's own probe() decides what healthy
    // means — a writable saves dir for SQLite, a reachable server for
    // Postgres. Bounded — a pathological backend must answer 503, not hang
    // the probe.
    if (req.method === "GET" && req.url?.split("?")[0] === "/healthz") {
      const outcome = await Promise.race([
        store.probe().catch((err: Error) => ({ ok: false as const, error: err.message })),
        new Promise<{ ok: false; error: string }>((res) => setTimeout(() => res({ ok: false, error: "store probe timed out" }), 2000)),
      ]);
      const status = outcome.ok ? 200 : 503;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(outcome.ok ? { ok: true, store: outcome.detail } : outcome));
      return;
    }
    const entry = req.url ? STATIC_FILES[req.url.split("?")[0]!] : undefined;
    if (!entry || req.method !== "GET") {
      res.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(path.join(publicDir, entry.file));
      // The client files ship inside the image, so every deploy changes them
      // with the same URL. no-cache makes the browser revalidate each load —
      // a stale heuristically-cached client outliving its server is how
      // "the picker is empty" happens.
      res.writeHead(200, { "content-type": entry.type, "cache-control": "no-cache" }).end(body);
    } catch {
      res.writeHead(500).end("client files missing");
    }
  });

  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket, request) => {
    if (opts.accessToken !== undefined && !tokenOk(request.url)) {
      // Not a negotiation — the socket is simply not welcome. A custom close
      // code (not a message) is how the client tells "locked" from "died".
      socket.close(UNAUTHORIZED_CLOSE_CODE, "wrong or missing table token");
      return;
    }
    clients.add(socket);
    socket.on("close", () => {
      clients.delete(socket);
      detachSocket(socket);
    });
    socket.on("message", (raw) => void onMessage(socket, raw.toString()));
    // Greet with the save list and the scenarios a new campaign may attach;
    // the client picks and opens. Neither listing may hang the handshake.
    void Promise.all([store.list(), listScenarios()])
      .then(([campaigns, scenarios]) => {
        const hint = opts.session?.campaign;
        send(socket, { type: "hello", campaigns, scenarios, ...(hint ? { hint } : {}) });
      })
      .catch((err) => send(socket, { type: "error", message: `could not list saves: ${(err as Error).message}` }));
  });

  /** Constant-time token check against the ?token= query parameter. */
  function tokenOk(url: string | undefined): boolean {
    const given = new URL(url ?? "/", "http://localhost").searchParams.get("token") ?? "";
    const expected = opts.accessToken ?? "";
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /** Campaign creation is serialized so two simultaneous opens cannot
   * bootstrap the same save twice and fork its in-memory state. */
  let creation: Promise<void> = Promise.resolve();

  async function onMessage(socket: WebSocket, raw: string): Promise<void> {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      send(socket, { type: "error", message: "messages must be JSON" });
      return;
    }
    if (msg.type === "open") {
      creation = creation.then(async () => {
        try {
          await attachOrOpen(socket, msg.name, msg.scenario);
        } catch (err) {
          send(socket, { type: "error", message: `could not open campaign: ${(err as Error).message}` });
        }
      });
      return;
    }
    if (msg.type === "input") {
      const session = watchedBy.get(socket);
      if (!session) {
        send(socket, { type: "error", message: "open a campaign first" });
        return;
      }
      // Turns serialize per campaign; different campaigns run concurrently.
      session.queue = session.queue.then(async () => {
        try {
          await handleInput(socket, session, msg.text);
        } catch (err) {
          send(socket, { type: "error", message: (err as Error).message });
        }
      });
      return;
    }
    send(socket, { type: "error", message: `unknown message type` });
  }

  /** Join an existing live session, or bootstrap the campaign into one. */
  async function attachOrOpen(socket: WebSocket, name?: string, scenario?: string): Promise<void> {
    const requested = name ?? opts.session?.campaign;
    let session = requested === undefined ? undefined : sessions.get(requested);
    let notices: string[] = [];
    if (!session) {
      // Not live: bootstrap (load-or-fresh, like every other surface). The
      // scenario rides along like --scenario on the CLI; a resumed campaign
      // keeps the scenario it saved with, so clients send it only for new ones.
      const defaults = scenario === undefined ? opts.session ?? {} : { ...opts.session, scenario };
      const boot = await bootstrapSession(
        requested === undefined ? defaults : { ...defaults, campaign: requested },
        store,
      );
      const actual = boot.state.campaignName;
      session = sessions.get(actual); // lost a race with another open? join it
      if (!session) {
        session = createSession(actual, boot);
        sessions.set(actual, session);
        notices = boot.notices;
      }
    }
    attachSocket(socket, session);
    send(socket, await sessionSnapshot(session, notices));
    send(socket, historySnapshot(session));
  }

  function createSession(name: string, boot: BootstrappedSession): LiveSession {
    // The deferred variant holds mid-turn questions until the turn commits,
    // so the browser always renders the narration before the dialog flies up.
    const bus: EventBus = new DeferredQuestionBus();
    const session: LiveSession = {
      name,
      boot,
      bus,
      unsubscribe: bus.onAny((event, data) => {
        // Events go only to the sockets watching this campaign.
        const envelope = { type: "event", event, data } as ServerMessage;
        for (const s of session.sockets) send(s, envelope);
      }),
      sockets: new Set(),
      queue: Promise.resolve(),
      idle: setTimeout(() => evict(session), idleMs),
    };
    return session;
  }

  function attachSocket(socket: WebSocket, session: LiveSession): void {
    detachSocket(socket);
    watchedBy.set(socket, session);
    session.sockets.add(socket);
    touch(session);
  }

  function detachSocket(socket: WebSocket): void {
    const session = watchedBy.get(socket);
    if (!session) return;
    watchedBy.delete(socket);
    session.sockets.delete(socket);
    touch(session);
  }

  /** A session's idle clock restarts on any activity, then it is evicted. */
  function touch(session: LiveSession): void {
    clearTimeout(session.idle);
    session.idle = setTimeout(() => evict(session), idleMs);
  }

  function evict(session: LiveSession): void {
    sessions.delete(session.name);
    session.unsubscribe();
    clearTimeout(session.idle);
    for (const s of session.sockets) {
      watchedBy.delete(s);
      send(s, { type: "closed", reason: `session '${session.name}' closed after inactivity` });
    }
    session.sockets.clear();
  }

  /** Session snapshot, now carrying the tabletop pane: everything the
   * player's eye lingers on between turns, derived from the save alone. */
  async function sessionSnapshot(session: LiveSession, notices: string[]): Promise<Extract<ServerMessage, { type: "session" }>> {
    const state = session.boot.state;
    // loadScenario caches, so this is cheap after the first turn.
    const scenario = state.scenarioId ? await loadScenario(state.scenarioId).catch(() => null) : null;
    const current = state.locations.current;
    const keyed = scenario?.locations?.find((l) => l.id === current)?.name;
    const location = keyed ?? (state.scene.location !== "unset" ? state.scene.location : null);
    const c = state.character;
    return {
      type: "session",
      campaign: state.campaignName,
      turn: state.turn,
      status: statusLine(state),
      notices,
      table: {
        scenario: scenario
          ? {
              title: scenario.title,
              act: state.act,
              acts: scenario.acts.length,
              actTitle: currentAct(scenario, state.act).title,
            }
          : null,
        location,
        character: c
          ? {
              name: c.name,
              class: c.class,
              level: c.level,
              hp: { ...c.hp },
              ac: c.ac,
              abilities: { ...c.abilities },
              conditions: [...c.conditions],
              inventory: c.inventory.map((i) => ({ name: i.name, qty: i.qty })),
              gold: c.gold,
            }
          : null,
        npcs: Object.values(state.entities)
          .filter((e) => current !== null && e.locationId === current)
          .map((e) => ({
            name: e.name,
            hp: e.hp ? { ...e.hp } : null,
            ac: e.ac ?? null,
            conditions: [...(e.conditions ?? [])],
            description: e.description,
          })),
      },
    };
  }

  /** The transcript tail a returning player should see again: every turn
   * with the dice rolled inside it, in the order the client renders them. */
  function historySnapshot(session: LiveSession): Extract<ServerMessage, { type: "history" }> {
    const { transcript, diceLog } = session.boot.state;
    const diceByTurn = new Map<number, { expression: string; reason: string; total: number }[]>();
    for (const d of diceLog) {
      const list = diceByTurn.get(d.turn) ?? [];
      list.push({ expression: d.expression, reason: d.reason, total: d.total });
      diceByTurn.set(d.turn, list);
    }
    return {
      type: "history",
      turns: transcript.map((t) => ({
        number: t.number,
        player: t.player,
        dice: diceByTurn.get(t.number) ?? [],
        toolCalls: t.toolCalls.map((c) => {
          // The dispatcher's contract: failures come back as {error, code}.
          let error: string | undefined;
          try {
            const parsed = JSON.parse(c.result) as { error?: unknown };
            if (typeof parsed.error === "string") error = parsed.error;
          } catch {
            // A non-JSON result is a success the tool formatted itself.
          }
          return {
            name: c.name,
            args: c.args,
            ok: error === undefined,
            by: actorOf(c, session.boot),
            ...(error ? { error } : {}),
          };
        }),
        warden: t.warden,
      })),
    };
  }

  async function handleInput(socket: WebSocket, session: LiveSession, text: string): Promise<void> {
    touch(session);
    const input = text.trim();
    if (!input) return;
    const { state } = session.boot;
    if (input === "/help") {
      send(socket, { type: "info", lines: HELP });
      return;
    }
    if (input === "/save") {
      const file = await store.save(state);
      send(socket, { type: "saved", path: file });
      return;
    }
    if (input === "/facts") {
      send(socket, { type: "info", lines: state.memories.map((m) => `[${m.importance}] ${m.fact}`) });
      return;
    }
    if (input === "/summary") {
      send(socket, { type: "info", lines: [state.summary || "(no summary yet — too few turns)"] });
      return;
    }
    if (input === "/health") {
      send(socket, { type: "info", lines: healthReport(session.boot) });
      return;
    }

    // A player turn: same loop, same pipeline wiring as the REPL — bookkeeper
    // split and semantic recall included. This surface only differs in where
    // input comes from and where events go.
    const tools = buildTools();
    const { llm, embedder, bookkeeper } = session.boot;
    await runTurn(
      llm,
      tools,
      { state, events: session.bus, splitBookkeeping: !!bookkeeper },
      input,
      defaultPipeline(llm, {
        store,
        embedder,
        ...(bookkeeper ? { bookkeeper: { llm: bookkeeper, tools } } : {}),
      }),
    );
    send(socket, await sessionSnapshot(session, []));
  }

  function send(socket: WebSocket, msg: ServerMessage): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address ? address.port : port,
        close: () =>
          new Promise<void>((res, rej) => {
            for (const session of sessions.values()) {
              session.unsubscribe();
              clearTimeout(session.idle);
              for (const s of session.sockets) send(s, { type: "closed", reason: "server shutting down" });
            }
            sessions.clear();
            // Terminate, don't just close: a slow client would otherwise
            // hold shutdown open waiting for its close handshake.
            for (const s of clients) s.terminate();
            wss.close();
            server.close(() => res());
            server.once("error", rej);
          }),
      });
    });
  });
}
