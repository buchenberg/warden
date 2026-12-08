import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Integration: drive the real CLI (main.ts composition root + REPL) with
 * piped stdin, a mock LLM script, and an isolated saves dir. This is the
 * closest check to "a player actually plays" that CI can run without a TTY.
 */

const TSX = path.resolve("node_modules/.bin/tsx");

function runCli(args: string[], lines: string[], savesDir: string): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, ["src/main.ts", ...args], {
      env: { ...process.env, WARDEN_SAVES_DIR: savesDir },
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
