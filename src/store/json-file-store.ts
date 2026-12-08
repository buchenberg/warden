/**
 * The original store: one JSON document per campaign under saves/. Kept as
 * the reference implementation of CampaignStore; commitTurn rewrites the
 * whole document (atomic enough at campaign scale — the file is small).
 */
import type { CampaignState } from "./state.js";
import type { CampaignStore } from "./campaign-store.js";
import { loadCampaign, saveCampaign } from "./persist.js";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { stat } from "node:fs/promises";

export class JsonFileStore implements CampaignStore {
  load(name: string): Promise<CampaignState> {
    return loadCampaign(name);
  }

  /** JSON saves, most recently modified first. */
  async list(): Promise<string[]> {
    try {
      const dir = process.env.WARDEN_SAVES_DIR ?? path.join(process.cwd(), "saves");
      const entries = await Promise.all(
        (await readdir(dir))
          .filter((f) => f.endsWith(".json"))
          .map(async (f) => ({ f, mtime: (await stat(path.join(dir, f))).mtimeMs })),
      );
      return entries.sort((a, b) => b.mtime - a.mtime).map((e) => e.f.replace(/\.json$/, ""));
    } catch {
      return []; // no saves dir yet
    }
  }

  save(state: CampaignState): Promise<string> {
    return saveCampaign(state);
  }

  async commitTurn(state: CampaignState, _turnNumber: number): Promise<void> {
    await saveCampaign(state);
  }
}
