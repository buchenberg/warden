/**
 * Save locations: the one place that resolves where campaign files live.
 * WARDEN_SAVES_DIR overrides the default (repo root /saves) — tests and
 * scripted runs always set it so they can never touch a player's saves.
 * ~/.warden/config.json can set savesDir as a quieter default.
 */
import path from "node:path";
import { userPref } from "../config.js";

const SAVE_DIR = "saves";

export function saveDir(env: NodeJS.ProcessEnv = process.env): string {
  // userPref owns the precedence (environment, then the config file, with an
  // empty variable counting as unset); the repo default is the last resort.
  return userPref("savesDir", "WARDEN_SAVES_DIR", env) ?? path.join(process.cwd(), SAVE_DIR);
}
