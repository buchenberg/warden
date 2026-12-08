/**
 * Real-time persistence: commits the finished turn to the campaign store
 * immediately — the transcript is durable the moment the Warden finishes
 * speaking, not when the player saves or quits. Runs after the transcript
 * recorder (it commits the turn the recorder recorded) and before the rolling
 * summary (durability first).
 */
import type { TurnMiddleware } from "../pipeline.js";
import type { CampaignStore } from "../../store/campaign-store.js";

export function turnPersister(store: CampaignStore): TurnMiddleware {
  return {
    name: "turn-persister",
    finalize(ctx) {
      // The recorder owns turn bookkeeping; re-deriving it here would
      // silently skip the commit when the recorder has not run.
      if (ctx.turnNumber === undefined) {
        throw new Error("turn-persister: no recorded turn — the transcript recorder must run first (pipeline order bug)");
      }
      return store.commitTurn(ctx.state, ctx.turnNumber);
    },
  };
}
