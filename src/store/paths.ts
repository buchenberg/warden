/**
 * Save locations: the one place that resolves where campaign files live.
 * WARDEN_SAVES_DIR overrides the default (repo root /saves) — tests and
 * scripted runs always set it so they can never touch a player's saves.
 */
import path from "node:path";

const SAVE_DIR = "saves";

export function saveDir(): string {
  return process.env.WARDEN_SAVES_DIR ?? path.join(process.cwd(), SAVE_DIR);
}
