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
  /**
   * Default spawn: the location id this NPC calls home. Placed there
   * automatically when the party first enters that location, unless the
   * story has already moved them.
   */
  home?: string | undefined;
}

export interface ScenarioEnding {
  title: string;
  condition: string;
}

/**
 * One keyed place on the scenario's map grid. `read` and `details` are the
 * fog-of-war payload: the Warden sees neither until enter_location reveals
 * the location — only exit names (geography) are visible up front.
 */
export interface ScenarioLocation {
  id: string;
  name: string;
  /** Grid coordinate [x, y] — where this place sits on the map. */
  grid?: [number, number] | undefined;
  /** Read-aloud description, revealed on first entry. */
  read: string;
  /** Deeper keyed content — secrets, treasure, danger — revealed with it. */
  details?: string | undefined;
  /** Adjacency: direction -> destination location id. */
  exits?: Record<string, string> | undefined;
}

export interface Scenario {
  id: string;
  title: string;
  premise: string;
  opening: string;
  acts: ScenarioAct[];
  npcs: ScenarioNpc[];
  endings: ScenarioEnding[];
  /** Keyed map content; a scenario without locations plays act-to-act. */
  locations?: ScenarioLocation[] | undefined;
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
  validateLocations(scenario);
  cache.set(id, scenario);
  return scenario;
}

/** Location ids must be unique and every exit must lead somewhere known. */
function validateLocations(scenario: Scenario): void {
  const byId = new Map<string, ScenarioLocation>();
  for (const loc of scenario.locations ?? []) {
    if (!loc.id || !loc.name || typeof loc.read !== "string") {
      throw new Error(`malformed scenario '${scenario.id}': every location needs id, name and read`);
    }
    if (loc.grid && (!Array.isArray(loc.grid) || loc.grid.length !== 2 || loc.grid.some((n) => !Number.isFinite(n)))) {
      throw new Error(`malformed scenario '${scenario.id}': location '${loc.id}' needs a two-number grid coordinate`);
    }
    if (byId.has(loc.id)) throw new Error(`malformed scenario '${scenario.id}': duplicate location id '${loc.id}'`);
    byId.set(loc.id, loc);
  }
  for (const loc of byId.values()) {
    for (const [dir, to] of Object.entries(loc.exits ?? {})) {
      if (!byId.has(to)) {
        throw new Error(`malformed scenario '${scenario.id}': exit '${dir}' of '${loc.id}' leads to unknown location '${to}'`);
      }
    }
  }
  // An NPC's home must be a real place on the same map.
  for (const npc of scenario.npcs) {
    if (npc.home && !byId.has(npc.home)) {
      throw new Error(`malformed scenario '${scenario.id}': npc '${npc.name}' has an unknown home location '${npc.home}'`);
    }
  }
}

/** Find a location by id or (case-insensitive) name. */
export function findLocation(scenario: Scenario, query: string): ScenarioLocation | undefined {
  const q = query.trim().toLowerCase();
  return (scenario.locations ?? []).find(
    (l) => l.id === q || l.name.toLowerCase() === q,
  );
}

/**
 * The fog-of-war map block for the Warden's context: the current location,
 * its exits, its mutations, and who stands there — plus the names of places
 * already revealed. Unrevealed locations' content never appears here, and
 * departed places contribute nothing but their names.
 */
export function mapBlock(
  scenario: Scenario,
  log: { current: string | null; revealed: Record<string, number>; notes?: Record<string, Record<string, string>> },
  entities: { id: string; name: string; kind: string; locationId?: string | undefined }[] = [],
): string {
  const locations = scenario.locations ?? [];
  if (!locations.length) return "";
  const byId = new Map(locations.map((l) => [l.id, l]));
  const lines: string[] = [
    "- Map (fog of war): unvisited locations hide their contents; enter_location reveals them, update_location records what changes them, move_entity tracks who goes where.",
  ];
  const current = log.current ? byId.get(log.current) : undefined;
  if (current) {
    lines.push(`- Current location: ${current.name}${current.grid ? ` (grid ${current.grid[0]},${current.grid[1]})` : ""}`);
    const exits = Object.entries(current.exits ?? {});
    if (exits.length) {
      lines.push(`- Exits: ${exits.map(([dir, to]) => `${dir} → ${byId.get(to)?.name ?? to}`).join("; ")}`);
    }
    const mutations = Object.entries(log.notes?.[current.id] ?? {});
    if (mutations.length) {
      lines.push(`- Changes here: ${mutations.map(([k, v]) => `${k}: ${v}`).join("; ")}`);
    }
    const present = entities.filter((e) => e.locationId === current.id);
    if (present.length) {
      lines.push(`- Present here: ${present.map((e) => `${e.name} (${e.kind})`).join(", ")}`);
    }
  } else {
    lines.push("- Current location: nowhere yet — the party has not entered the map.");
  }
  const revealed = locations.filter((l) => l.id in log.revealed && l.id !== log.current);
  if (revealed.length) {
    lines.push(`- Already explored: ${revealed.map((l) => l.name).join(", ")}`);
  }
  return lines.join("\n");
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
