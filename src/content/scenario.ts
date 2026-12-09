/**
 * Scenario format: a scripted one-shot's spine — acts with goals and stakes,
 * NPC motivations, and endings. The harness injects the current act into the
 * Warden's context so the story has a shape even across long sessions.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import { userPref } from "../config.js";

export interface ScenarioAct {
  title: string;
  goal: string;
  stakes: string;
}

export interface ScenarioNpc {
  name: string;
  motivation: string;
  statblock?: string; // SRD monster id to use in combat (e.g. "bandit")
}

export interface ScenarioEnding {
  title: string;
  condition: string;
}

export interface Scenario {
  id: string;
  title: string;
  premise: string;
  opening: string;
  acts: ScenarioAct[];
  npcs: ScenarioNpc[];
  endings: ScenarioEnding[];
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function scenariosDir(): string {
  // userPref owns the precedence (environment, then the config file, with an
  // empty variable counting as unset); the in-repo default is the last resort.
  return userPref("scenariosDir", "WARDEN_SCENARIOS_DIR") ?? path.join(ROOT, "content", "scenarios");
}

const cache = new Map<string, Scenario>();

/** Enough for a picker: which scenarios exist and what they are called. */
export interface ScenarioSummary {
  id: string;
  title: string;
}

/** Every scenario in the scenarios dir, title-sorted; an unreadable dir is no scenarios. */
export async function listScenarios(): Promise<ScenarioSummary[]> {
  let files: string[];
  try {
    files = await readdir(scenariosDir());
  } catch {
    return [];
  }
  const scenarios: ScenarioSummary[] = [];
  for (const file of files.filter((f) => f.endsWith(".yaml")).sort()) {
    try {
      const { id, title } = await loadScenario(file.slice(0, -".yaml".length));
      scenarios.push({ id, title });
    } catch {
      // A malformed scenario must not take the picker down with it.
    }
  }
  return scenarios.sort((a, b) => a.title.localeCompare(b.title));
}

/** Load a scenario by id (file content/scenarios/<id>.yaml). */
export async function loadScenario(id: string): Promise<Scenario> {
  const cached = cache.get(id);
  if (cached) return cached;
  const file = path.join(scenariosDir(), `${id}.yaml`);
  const raw = await readFile(file, "utf8");
  const scenario = loadYaml(raw) as Scenario;
  if (!scenario?.id || !scenario?.title || !Array.isArray(scenario.acts) || scenario.acts.length === 0) {
    throw new Error(`malformed scenario '${id}': needs id, title, and at least one act`);
  }
  for (const act of scenario.acts) {
    if (!act.title || !act.goal) throw new Error(`malformed scenario '${id}': every act needs title and goal`);
  }
  scenario.npcs ??= [];
  scenario.endings ??= [];
  scenario.acts.forEach((act) => {
    act.stakes ??= "";
  });
  cache.set(id, scenario);
  return scenario;
}

/** Current act for a campaign (1-based act number, clamped to the scenario). */
export function currentAct(scenario: Scenario, act: number): ScenarioAct {
  return scenario.acts[Math.min(Math.max(1, act), scenario.acts.length) - 1]!;
}

/**
 * Context block describing where the story is and where it must go. Injected
 * into the Warden's context every turn.
 */
export function scenarioBlock(scenario: Scenario, act: number): string {
  const a = currentAct(scenario, act);
  const lines = [
    `- Scenario: ${scenario.title} — ${scenario.premise}`,
    `- Act ${act} of ${scenario.acts.length}: ${a.title}. Goal: ${a.goal}`,
  ];
  if (a.stakes) lines.push(`- Stakes: ${a.stakes}`);
  if (act < scenario.acts.length) {
    lines.push(`- Next act when the goal is met: ${scenario.acts[act]!.title} (${scenario.acts[act]!.goal})`);
  } else if (scenario.endings.length) {
    lines.push(`- This is the final act. Endings: ${scenario.endings.map((e) => `${e.title} — ${e.condition}`).join("; ")}`);
  }
  if (scenario.npcs.length) {
    lines.push(
      `- Key figures: ${scenario.npcs
        .map((n) => `${n.name} (${n.motivation}${n.statblock ? `; statblock: ${n.statblock}` : ""})`)
        .join("; ")}`,
    );
  }
  return lines.join("\n");
}
