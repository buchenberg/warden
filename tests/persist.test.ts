import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newState, recordTurn } from "../src/store/state.js";
import { loadCampaign, saveCampaign } from "../src/store/persist.js";

describe("campaign persistence", () => {
  it("round-trips a campaign with turns", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-"));
    process.env.WARDEN_SAVES_DIR = dir;
    try {
      const state = newState("test-campaign");
      recordTurn(state, "I enter the tomb.", "Dust settles...", [
        { name: "roll_dice", args: '{"expression":"1d20"}', result: '{"total":11}' },
      ]);
      const file = await saveCampaign(state);
      const loaded = await loadCampaign("test-campaign");
      expect(loaded.turn).toBe(2);
      expect(loaded.transcript[0]?.warden).toBe("Dust settles...");
      const onDisk = JSON.parse(await readFile(file, "utf8"));
      expect(onDisk.version).toBe(1);
    } finally {
      delete process.env.WARDEN_SAVES_DIR;
    }
  });
});
