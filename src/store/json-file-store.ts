/**
 * The original store: one JSON document per campaign under saves/. Kept as
 * the reference implementation of CampaignStore; commitTurn rewrites the
 * whole document (atomic enough at campaign scale — the file is small).
 */
import type { CampaignState } from "./state.js";
import type { CampaignStore } from "./campaign-store.js";
import { loadCampaign, saveCampaign } from "./persist.js";

export class JsonFileStore implements CampaignStore {
  load(name: string): Promise<CampaignState> {
    return loadCampaign(name);
  }

  save(state: CampaignState): Promise<string> {
    return saveCampaign(state);
  }

  async commitTurn(state: CampaignState): Promise<void> {
    await saveCampaign(state);
  }
}
