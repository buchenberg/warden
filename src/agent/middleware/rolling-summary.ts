/**
 * Rolling summary: after the turn is recorded, regenerate the story-so-far
 * summary when enough turns have fallen out of the verbatim transcript
 * window. Runs after the transcript recorder — it reads the transcript the
 * recorder just extended.
 */
import type { TurnMiddleware } from "../pipeline.js";
import { maybeSummarize } from "../memory.js";
import type { Llm } from "../llm.js";

/** Factory: the summarizer needs the same LLM the cycle uses. */
export function rollingSummary(llm: Llm): TurnMiddleware {
  return {
    name: "rolling-summary",
    async finalize(ctx) {
      const updated = await maybeSummarize(llm, ctx.state);
      if (updated) ctx.events?.emit("summary:updated", { summary: ctx.state.summary });
    },
  };
}
