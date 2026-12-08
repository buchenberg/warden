/**
 * Real-time persistence: commits the finished turn to the campaign store
 * immediately — the transcript is durable the moment the Warden finishes
 * speaking, not when the player saves or quits. Runs after the transcript
 * recorder (it commits what the recorder wrote) and before the rolling
 * summary (durability first).
 */
import type { TurnMiddleware } from "../pipeline.js";
import type { CampaignStore } from "../../store/campaign-store.js";

export function turnPersister(store: CampaignStore): TurnMiddleware {
  return {
    name: "turn-persister",
    finalize(ctx) {
      return store.commitTurn(ctx.state);
    },
  };
}
