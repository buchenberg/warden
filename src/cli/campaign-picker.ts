/**
 * Campaign selection for startup: a numbered picker for --resume, and a
 * collision-free name generator for new campaigns so a fresh session can
 * never overwrite an existing save.
 */
import readline from "node:readline";
import type { CampaignStore } from "../store/campaign-store.js";

/**
 * Ask the player which campaign to resume. Returns the chosen name, or
 * null when there is nothing to resume or the player cancels.
 */
export async function pickCampaign(
  store: CampaignStore,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<string | null> {
  const names = await store.list();
  if (names.length === 0) {
    output.write("no saved campaigns — starting a new one\n");
    return null;
  }
  output.write("resume a campaign:\n");
  names.forEach((name, i) => output.write(`  ${i + 1}. ${name}\n`));
  output.write("  0. start a new campaign\n");
  output.write("number> ");

  const choice = await new Promise<string | null>((resolve) => {
    const rl = readline.createInterface({ input });
    rl.once("line", (line) => {
      resolve(line.trim()); // resolve before close — 'close' also resolves (null)
      rl.close();
    });
    rl.once("close", () => resolve(null));
  });
  const n = Number(choice);
  if (Number.isInteger(n) && n >= 1 && n <= names.length) return names[n - 1]!;
  output.write("starting a new campaign\n");
  return null;
}

/** A campaign name that no existing save uses: campaign, campaign-2, … */
export async function nextCampaignName(store: CampaignStore, base = "campaign"): Promise<string> {
  const existing = new Set(await store.list());
  if (!existing.has(base)) return base;
  for (let i = 2; ; i++) {
    const name = `${base}-${i}`;
    if (!existing.has(name)) return name;
  }
}
