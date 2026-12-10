import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { startWebServer, UNAUTHORIZED_CLOSE_CODE, type RunningWebServer } from "../src/server/gateway.js";
import { SqliteStore } from "../src/store/sqlite-store.js";

/**
 * Token auth: WARDEN_ACCESS_TOKEN gates the websocket before the app goes
 * anywhere public. Static files stay open (they drive nothing alone); a
 * socket without the right token dies with close code 4401.
 */

const ONE_REPLY = JSON.stringify([{ content: "The reeds whisper of goblins.", toolCalls: [] }]);
const TOKEN = "a-table-token";

let server: RunningWebServer | null = null;

async function start(accessToken?: string): Promise<RunningWebServer> {
  const dir = await mkdtemp(path.join(tmpdir(), "warden-auth-"));
  process.env.WARDEN_SAVES_DIR = dir;
  server = await startWebServer(0, "127.0.0.1", {
    store: new SqliteStore(),
    // The client source doubles as the served dir in tests: no build needed.
    publicDir: path.resolve(fileURLToPath(new URL("../web", import.meta.url))),
    session: { mockScript: ONE_REPLY },
    ...(accessToken !== undefined ? { accessToken } : {}),
  });
  return server;
}

afterEach(async () => {
  delete process.env.WARDEN_SAVES_DIR;
  await server?.close();
  server = null;
});

/** How the socket's life went: a hello message, or the close code instead. */
function probe(port: number, token?: string): Promise<{ kind: "closed"; code: number } | { kind: "hello" }> {
  return new Promise((resolve, reject) => {
    const url = token === undefined ? `ws://127.0.0.1:${port}/` : `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`;
    const socket = new WebSocket(url);
    socket.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "hello") resolve({ kind: "hello" });
    });
    socket.on("close", (code) => resolve({ kind: "closed", code }));
    socket.once("error", reject);
  });
}

describe("web gateway token auth", () => {
  it("rejects sockets without the token, in the URL or at all", async () => {
    const srv = await start(TOKEN);
    expect(await probe(srv.port)).toEqual({ kind: "closed", code: UNAUTHORIZED_CLOSE_CODE });
    expect(await probe(srv.port, "wrong-token")).toEqual({ kind: "closed", code: UNAUTHORIZED_CLOSE_CODE });
  });

  it("admits sockets carrying the right token", async () => {
    const srv = await start(TOKEN);
    expect(await probe(srv.port, TOKEN)).toEqual({ kind: "hello" });
  });

  it("stays open when no token is configured", async () => {
    const srv = await start();
    expect(await probe(srv.port)).toEqual({ kind: "hello" });
  });

  it("keeps static files public — the page alone drives nothing", async () => {
    const srv = await start(TOKEN);
    const res = await fetch(`http://127.0.0.1:${srv.port}/`);
    expect(res.status).toBe(200);
  });
});
