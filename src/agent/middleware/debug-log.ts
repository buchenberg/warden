/**
 * Debug logging: opt-in tracing of the turn cycle to stderr. Enabled by
 * WARDEN_DEBUG=1 or the config file's "debug": true — never on by default,
 * so live play stays clean.
 */
import type { TurnMiddleware, TurnContext, ToolCallRecord } from "../pipeline.js";
import { loadUserConfig } from "../../config.js";

function enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  // An explicit WARDEN_DEBUG wins; otherwise the config file's debug flag.
  if (env.WARDEN_DEBUG) return env.WARDEN_DEBUG === "1" || env.WARDEN_DEBUG === "true";
  return loadUserConfig(env).debug ?? false;
}

function line(ctx: TurnContext, msg: string): void {
  process.stderr.write(`[warden:${ctx.state.turn}] ${msg}\n`);
}

function preview(text: string, n = 80): string {
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

export function debugLog(env: NodeJS.ProcessEnv = process.env): TurnMiddleware {
  if (!enabled(env)) {
    return { name: "debug-log" };
  }
  return {
    name: "debug-log",
    assemble(ctx) {
      line(ctx, `assemble: ${ctx.messages.length} messages for input ${JSON.stringify(preview(ctx.input, 40))}`);
    },
    beforeRound(ctx, round) {
      line(ctx, `round ${round}: ${ctx.messages.length} messages in context`);
    },
    afterToolCall(ctx, call: ToolCallRecord) {
      line(ctx, `tool ${call.name}(${preview(call.args)}) -> ${preview(call.result)}`);
    },
    finalize(ctx) {
      line(ctx, `finalize: narration ${ctx.narration.length} chars, ${ctx.toolLog.length} tool calls, ${ctx.rounds} rounds`);
    },
  };
}
