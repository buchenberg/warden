/**
 * Game events: the pipeline's publisher. Emits domain events on the
 * session's bus — turn lifecycle, tool results — so frontends (REPL, TUI,
 * future transports) can render without the engine knowing they exist.
 * A no-op when no bus is attached (tests, scripts).
 */
import type { TurnMiddleware } from "../pipeline.js";

export function gameEvents(): TurnMiddleware {
  return {
    name: "game-events",
    assemble(ctx) {
      ctx.events?.emit("turn:started", { turn: ctx.state.turn, input: ctx.input });
    },
    afterToolCall(ctx, call) {
      ctx.events?.emit("tool:result", {
        name: call.name,
        args: call.args,
        result: call.result,
        by: call.by ?? "warden",
      });
    },
    finalize(ctx) {
      if (!ctx.events) return;
      if (ctx.turnNumber === undefined) {
        throw new Error("game-events: no recorded turn — the transcript recorder must run first (pipeline order bug)");
      }
      // narration first (frontends render it), then the commit signal after
      // the recorder and persister have run (they sit earlier in the
      // pipeline, so their finalize hooks have already fired).
      ctx.events.emit("narration", { turn: ctx.turnNumber, text: ctx.narration });
      ctx.events.emit("turn:committed", {
        turn: ctx.turnNumber,
        narration: ctx.narration,
        toolCalls: ctx.toolLog.length,
      });
    },
  };
}
