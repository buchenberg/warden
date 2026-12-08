/**
 * Campaign save/load: one JSON document per campaign under saves/.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CampaignState } from "./state.js";
import { migrate } from "./state.js";
import { CampaignCorruptError, CampaignNotFoundError, CampaignVersionError } from "./errors.js";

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
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new CampaignNotFoundError(name);
    throw new CampaignCorruptError(name, (err as Error).message);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new CampaignCorruptError(name, `invalid JSON (${(err as Error).message})`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new CampaignCorruptError(name, "save is not a campaign document");
  }
  const state = raw as CampaignState;
  if (state.version !== 1) throw new CampaignVersionError(name, state.version);
  return migrate(state);
}
