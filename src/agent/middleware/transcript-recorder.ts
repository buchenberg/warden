/**
 * Transcript recording: commits the finished turn (player input, narration,
 * tool calls) to the campaign state. This is the loop's persistence
 * middleware — the "commit" step of the turn.
 */
import type { TurnMiddleware } from "../pipeline.js";
import { recordTurn } from "../../store/state.js";

export function transcriptRecorder(): TurnMiddleware {
  return {
    name: "transcript-recorder",
    finalize(ctx) {
      ctx.turnNumber = recordTurn(ctx.state, ctx.input, ctx.narration, ctx.toolLog);
    },
  };
}
