/**
 * Skills: the eighteen SRD 5.1 skills and the ability each draws on, plus
 * the names a check may be called by. Code-owned reference data — the
 * content pack carries monsters, spells, weapons and conditions but no
 * skill table, and the rules themselves should not depend on an ingest.
 */

export type AbilityKey = "str" | "dex" | "con" | "int" | "wis" | "cha";

/** Skill (canonical lowercase) → the ability its check rolls against. */
export const SKILLS: Readonly<Record<string, AbilityKey>> = {
  acrobatics: "dex",
  "animal handling": "wis",
  arcana: "int",
  athletics: "str",
  deception: "cha",
  history: "int",
  insight: "wis",
  intimidation: "cha",
  investigation: "int",
  medicine: "wis",
  nature: "int",
  perception: "wis",
  performance: "cha",
  persuasion: "cha",
  religion: "int",
  "sleight of hand": "dex",
  stealth: "dex",
  survival: "wis",
};

const ABILITIES: Readonly<Record<string, AbilityKey>> = {
  str: "str", strength: "str",
  dex: "dex", dexterity: "dex",
  con: "con", constitution: "con",
  int: "int", intelligence: "int",
  wis: "wis", wisdom: "wis",
  cha: "cha", charisma: "cha",
};

export interface ResolvedCheck {
  kind: "skill" | "ability";
  /** Canonical lowercase name: "perception", "animal handling", "strength". */
  name: string;
  ability: AbilityKey;
}

/**
 * What a model or a player may call a check: "Perception", "animal_handling",
 * "Sleight of Hand", "WIS", "Dexterity". Undefined when it is neither.
 */
export function resolveCheckName(input: string): ResolvedCheck | undefined {
  const key = input.trim().toLowerCase().replace(/[_/]+/g, " ").replace(/\s+/g, " ");
  const skill = SKILLS[key];
  if (skill) return { kind: "skill", name: key, ability: skill };
  const ability = ABILITIES[key];
  if (ability) return { kind: "ability", name: key, ability };
  return undefined;
}

/** The canonical skill names, for error messages and validation. */
export function skillNames(): string[] {
  return Object.keys(SKILLS);
}
