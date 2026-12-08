/**
 * Campaign save/load: one JSON document per campaign under saves/.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CampaignState } from "./state.js";
import { migrate } from "./state.js";

const SAVE_DIR = "saves";

function saveDir(): string {
  return process.env.WARDEN_SAVES_DIR ?? path.join(process.cwd(), SAVE_DIR);
}

export async function saveCampaign(state: CampaignState): Promise<string> {
  const dir = saveDir();
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${state.campaignName}.json`);
  await writeFile(file, JSON.stringify(state, null, 2) + "\n");
  return file;
}

export async function loadCampaign(name: string): Promise<CampaignState> {
  const file = path.join(saveDir(), `${name}.json`);
  const raw = JSON.parse(await readFile(file, "utf8")) as CampaignState;
  if (raw.version !== 1) throw new Error(`unsupported campaign version: ${raw.version}`);
  return migrate(raw);
}
