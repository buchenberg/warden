import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Integration: drive the real CLI (main.ts composition root + REPL) with
 * piped stdin, a mock LLM script, and an isolated saves dir. This is the
 * closest check to "a player actually plays" that CI can run without a TTY.
 */

const TSX = path.resolve("node_modules/.bin/tsx");

/**
 * The config file is required even for a scripted run (it loads before any
 * surface starts), so the test writes a complete dummy one and points
 * WARDEN_CONFIG at it — the --mock path never calls any endpoint.
 */
const cfgDir = mkdtempSync(path.join(tmpdir(), "warden-repl-cfg-"));
const cfgFile = path.join(cfgDir, "config.json");
writeFileSync(
  cfgFile,
  JSON.stringify({
    warden: { baseUrl: "https://api.test/v1", model: "m", apiKey: "" },
    bookkeeper: { baseUrl: "https://api.test/v1", model: "bk", apiKey: "" },
    embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" },
  }),
);

function runCli(args: string[], lines: string[], savesDir: string): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, ["src/main.ts", ...args], {
      env: { ...process.env, WARDEN_SAVES_DIR: savesDir, WARDEN_CONFIG: cfgFile },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ out, code }));
    // The REPL consumes stdin as a queue; send all lines up front.
    child.stdin.write(lines.join("\n") + "\n");
    child.stdin.end();
  });
}

const ONE_REPLY = JSON.stringify([{ content: "The reeds whisper of goblins.", toolCalls: [] }]);

describe("REPL integration (piped stdin, mock LLM)", () => {
  it("runs a turn and answers /help, /facts, /summary, /quit", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-repl-"));
    const { out, code } = await runCli(
      ["--campaign", "repl-test", "--mock", ONE_REPLY],
      ["hello warden", "/help", "/facts", "/summary", "/quit"],
      dir,
    );
    expect(code).toBe(0);
    expect(out).toContain("— The Warden — (repl-test, turn 1)");
    expect(out).toContain("warden> The reeds whisper of goblins.");
    expect(out).toContain("commands:");
    expect(out).toContain("(no summary yet — too few turns)");
    expect(out).toContain(`saved ${path.join(dir, "repl-test.db")}`);
  }, 30_000);

  it("/load of a missing campaign keeps the session alive", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-repl-"));
    const { out, code } = await runCli(
      ["--campaign", "repl-load", "--mock", ONE_REPLY],
      ["/load ghost", "/quit"],
      dir,
    );
    expect(code).toBe(0);
    expect(out).toContain("no save 'ghost'");
    // the session survived: it saved and exited normally
    expect(out).toContain(`saved ${path.join(dir, "repl-load.db")}`);
  }, 30_000);

  it("an ask_player wizard walks its steps and sends the composed answer as one input", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-repl-"));
    const script = JSON.stringify([
      {
        content: null,
        toolCalls: [
          {
            id: "c1",
            name: "ask_player",
            args: JSON.stringify({
              steps: [
                { question: "What is your name?" },
                { question: "Choose your class", choices: ["rogue", "fighter"] },
              ],
            }),
          },
        ],
      },
      { content: "First, the paper needs a name.", toolCalls: [] },
      { content: "Welcome. The trail begins.", toolCalls: [] },
    ]);
    const { out, code } = await runCli(
      ["--campaign", "repl-wizard", "--mock", script],
      ["hello", "Kestrel", "2", "/quit"],
      dir,
    );
    expect(code).toBe(0);
    // The steps print one at a time, in order, with numbered choices.
    expect(out).toContain("[question 1 of 2] What is your name?");
    expect(out).toContain("[question 2 of 2] Choose your class");
    expect(out).toContain("1) rogue");
    // The composed reply is echoed and reaches the Warden as one turn.
    expect(out).toContain("warden> Welcome. The trail begins.");
    const db = new DatabaseSync(path.join(dir, "repl-wizard.db"));
    const rows = db.prepare("select player from turns order by number").all() as { player: string }[];
    db.close();
    expect(rows.map((r) => r.player)).toEqual([
      "hello",
      "What is your name? — Kestrel\nChoose your class — fighter",
    ]);
  }, 30_000);

  it("--tui without a TTY falls back to the line REPL", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-repl-"));
    const { out, code } = await runCli(
      ["--tui", "--campaign", "repl-tui", "--mock", ONE_REPLY],
      ["/quit"],
      dir,
    );
    expect(code).toBe(0);
    expect(out).toContain("no interactive terminal — running the line REPL instead of the TUI");
  }, 30_000);
});
