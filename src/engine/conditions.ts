/**
 * Conditions as mechanics. The canonical ids are the fourteen in
 * `content/srd/conditions.json`; this module is the one place that says what
 * each one *does* to a roll, so the tools stay thin and the matrix stays
 * small enough to read and unit-test.
 *
 * What is enforced:
 *   - attack rolls (its own, and rolls made against it, at melee or range)
 *   - ability checks (poisoned, frightened)
 *   - saving throws (restrained: DEX disadvantage; paralyzed, stunned,
 *     petrified, unconscious: STR/DEX fail automatically)
 *   - whether it may act at all (incapacitated, paralyzed, stunned, petrified,
 *     unconscious)
 *   - automatic critical hits from melee (paralyzed, petrified, unconscious)
 *
 * What is NOT enforced, deliberately (each entry carries a `note`):
 *   - charmed: cannot attack the charmer, social-check advantage (needs the
 *     charmer's identity in the roll)
 *   - deafened: checks that require hearing
 *   - grappled: speed 0 (no movement model)
 *   - frightened: the "while the source of fear is in sight" qualifier — the
 *     disadvantage applies whenever the condition is set
 *   - petrified: damage resistance
 *   - poisoned / frightened on saving throws: the SRD wording gives them
 *     attack rolls and ability checks only, and that is all that is enforced.
 */
import type { AbilityKey } from "./skills.js";
import { ABILITY_KEYS } from "./character.js";

export type RollMode = "normal" | "advantage" | "disadvantage";

/** What one condition does. Absent fields do nothing. */
export interface ConditionEffects {
  /** Its own attack rolls. */
  attack?: RollMode;
  /** Its own ability checks. */
  check?: RollMode;
  /** Attack rolls made against it, at any range. */
  defense?: RollMode;
  /** Attack rolls made against it at melee range (prone: only melee has advantage). */
  meleeDefense?: RollMode;
  /** Attack rolls made against it at range (prone: ranged attacks have disadvantage). */
  rangedDefense?: RollMode;
  /** It cannot take actions or reactions. */
  cannotAct?: boolean;
  /** A melee attack that hits it is a critical hit. */
  meleeAutoCrit?: boolean;
  /** Saving throws of these abilities are made with disadvantage. */
  saveDisadvantage?: readonly AbilityKey[];
  /** Saving throws of these abilities fail automatically. */
  saveAutoFail?: readonly AbilityKey[];
  /** What this entry models, in a phrase — used by docs and tool notes. */
  note?: string;
}

/**
 * The matrix. Keys are the SRD pack's condition ids.
 */
export const CONDITION_EFFECTS: Readonly<Record<string, ConditionEffects>> = {
  blinded: { attack: "disadvantage", defense: "advantage" },
  charmed: { note: "cannot attack the charmer and social-check advantage are not modeled" },
  deafened: { note: "checks that require hearing are not modeled" },
  frightened: {
    attack: "disadvantage",
    check: "disadvantage",
    note: "the source-in-sight qualifier is not tracked — disadvantage applies while frightened",
  },
  grappled: { note: "speed 0 is not modeled (there is no movement model)" },
  incapacitated: { cannotAct: true },
  invisible: { attack: "advantage", defense: "disadvantage" },
  paralyzed: {
    cannotAct: true,
    defense: "advantage",
    meleeAutoCrit: true,
    saveAutoFail: ["str", "dex"],
  },
  petrified: {
    cannotAct: true,
    defense: "advantage",
    meleeAutoCrit: true,
    saveAutoFail: ["str", "dex"],
    note: "damage resistance is not modeled",
  },
  poisoned: { attack: "disadvantage", check: "disadvantage" },
  prone: { attack: "disadvantage", meleeDefense: "advantage", rangedDefense: "disadvantage" },
  restrained: { attack: "disadvantage", defense: "advantage", saveDisadvantage: ["dex"] },
  stunned: { cannotAct: true, defense: "advantage", saveAutoFail: ["str", "dex"] },
  unconscious: {
    cannotAct: true,
    defense: "advantage",
    meleeAutoCrit: true,
    saveAutoFail: ["str", "dex"],
  },
};

/** Every canonical condition id, for validation errors. */
export function conditionIds(): string[] {
  return Object.keys(CONDITION_EFFECTS);
}

/** The canonical id of what the model sent ("Blinded" → "blinded"), or undefined. */
export function canonicalConditionId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const id = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return Object.hasOwn(CONDITION_EFFECTS, id) ? id : undefined;
}

export function isConditionId(raw: unknown): boolean {
  return canonicalConditionId(raw) !== undefined;
}

/**
 * SRD mode arithmetic: any number of advantages and a single disadvantage
 * cancel to a normal roll.
 */
export function combineModes(...modes: readonly (RollMode | undefined)[]): RollMode {
  let advantage = false;
  let disadvantage = false;
  for (const mode of modes) {
    if (mode === "advantage") advantage = true;
    else if (mode === "disadvantage") disadvantage = true;
  }
  if (advantage && disadvantage) return "normal";
  return advantage ? "advantage" : disadvantage ? "disadvantage" : "normal";
}

/** The merged effect of every condition in force (unknown ids are ignored). */
export function conditionEffects(ids: readonly string[] | undefined): ConditionEffects {
  const merged: {
    attack?: RollMode;
    check?: RollMode;
    defense?: RollMode;
    meleeDefense?: RollMode;
    rangedDefense?: RollMode;
    cannotAct?: boolean;
    meleeAutoCrit?: boolean;
    saveDisadvantage: AbilityKey[];
    saveAutoFail: AbilityKey[];
  } = { saveDisadvantage: [], saveAutoFail: [] };
  for (const raw of ids ?? []) {
    const id = canonicalConditionId(raw);
    const e = id ? CONDITION_EFFECTS[id] : undefined;
    if (!e) continue;
    merged.attack = combineModes(merged.attack, e.attack);
    merged.check = combineModes(merged.check, e.check);
    merged.defense = combineModes(merged.defense, e.defense);
    merged.meleeDefense = combineModes(merged.meleeDefense, e.meleeDefense);
    merged.rangedDefense = combineModes(merged.rangedDefense, e.rangedDefense);
    if (e.cannotAct) merged.cannotAct = true;
    if (e.meleeAutoCrit) merged.meleeAutoCrit = true;
    for (const a of e.saveDisadvantage ?? []) if (!merged.saveDisadvantage.includes(a)) merged.saveDisadvantage.push(a);
    for (const a of e.saveAutoFail ?? []) if (!merged.saveAutoFail.includes(a)) merged.saveAutoFail.push(a);
  }
  return {
    ...(merged.attack ? { attack: merged.attack } : {}),
    ...(merged.check ? { check: merged.check } : {}),
    ...(merged.defense ? { defense: merged.defense } : {}),
    ...(merged.meleeDefense ? { meleeDefense: merged.meleeDefense } : {}),
    ...(merged.rangedDefense ? { rangedDefense: merged.rangedDefense } : {}),
    ...(merged.cannotAct ? { cannotAct: true } : {}),
    ...(merged.meleeAutoCrit ? { meleeAutoCrit: true } : {}),
    ...(merged.saveDisadvantage.length ? { saveDisadvantage: merged.saveDisadvantage } : {}),
    ...(merged.saveAutoFail.length ? { saveAutoFail: merged.saveAutoFail } : {}),
  };
}

/** The conditions in `ids` whose `pick` slot is a mode, with a reason each. */
function modeReasons(
  ids: readonly string[] | undefined,
  pick: (e: ConditionEffects) => RollMode | undefined,
  because: string,
): string[] {
  const out: string[] = [];
  for (const raw of ids ?? []) {
    const id = canonicalConditionId(raw);
    const mode = id ? pick(CONDITION_EFFECTS[id]!) : undefined;
    if (mode === "advantage" || mode === "disadvantage") out.push(`${id}: ${because} ${mode}`);
  }
  return out;
}

export interface AttackModeInfo {
  mode: RollMode;
  reasons: string[];
}

/**
 * The mode for an attack roll: the attacker's own conditions and the target's
 * defensive ones, combined the SRD way (advantage and disadvantage cancel).
 */
export function attackRollMode(
  attacker: readonly string[] | undefined,
  target: readonly string[] | undefined,
  opts: { melee: boolean },
): AttackModeInfo {
  const atk = conditionEffects(attacker);
  const def = conditionEffects(target);
  const ranged = opts.melee ? def.meleeDefense : def.rangedDefense;
  const reasons = [
    ...modeReasons(attacker, (e) => e.attack, "its attack rolls have"),
    ...modeReasons(target, (e) => e.defense, "attacks against it have"),
    ...modeReasons(
      target,
      (e) => (opts.melee ? e.meleeDefense : e.rangedDefense),
      `attacks against it at ${opts.melee ? "melee" : "range"} have`,
    ),
  ];
  return { mode: combineModes(atk.attack, def.defense, ranged), reasons };
}

/** The mode for an ability check made by a creature with these conditions. */
export function checkRollMode(ids: readonly string[] | undefined): AttackModeInfo {
  return {
    mode: conditionEffects(ids).check ?? "normal",
    reasons: modeReasons(ids, (e) => e.check, "ability checks have"),
  };
}

export interface SaveModeInfo {
  mode: RollMode;
  /** The save fails without a roll. */
  autoFail: boolean;
  reasons: string[];
}

/** The mode (and automatic failure) for a saving throw of one ability. */
export function saveRollMode(ids: readonly string[] | undefined, ability: AbilityKey): SaveModeInfo {
  const eff = conditionEffects(ids);
  const autoFail = (eff.saveAutoFail ?? []).includes(ability);
  const disadvantage = (eff.saveDisadvantage ?? []).includes(ability);
  const reasons = new Set<string>([
    ...modeReasons(ids, (e) => ((e.saveDisadvantage ?? []).includes(ability) ? "disadvantage" : undefined), "saving throws have"),
  ]);
  for (const raw of ids ?? []) {
    const id = canonicalConditionId(raw);
    if (id && (CONDITION_EFFECTS[id]!.saveAutoFail ?? []).includes(ability)) {
      reasons.add(`${id}: ${ability.toUpperCase()} saving throws fail automatically`);
    }
  }
  return {
    mode: disadvantage ? "disadvantage" : "normal",
    autoFail,
    reasons: [...reasons],
  };
}

/** Why this creature cannot act, or undefined when it can. */
export function cannotActReason(ids: readonly string[] | undefined): string | undefined {
  for (const raw of ids ?? []) {
    const id = canonicalConditionId(raw);
    if (id && CONDITION_EFFECTS[id]!.cannotAct) {
      return `${id}: it cannot take actions or reactions`;
    }
  }
  return undefined;
}

/** Why a melee hit on this creature is an automatic critical hit, or undefined. */
export function autoCritReason(ids: readonly string[] | undefined, melee: boolean): string | undefined {
  if (!melee) return undefined;
  for (const raw of ids ?? []) {
    const id = canonicalConditionId(raw);
    if (id && CONDITION_EFFECTS[id]!.meleeAutoCrit) {
      return `${id}: a melee attack that hits it is an automatic critical hit`;
    }
  }
  return undefined;
}

/** Validate a list of ids, throwing the canonical list when one is unknown. */
export function normalizeConditionIds(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of raw ?? []) {
    const id = canonicalConditionId(entry);
    if (!id) {
      throw new Error(`unknown condition '${String(entry)}'; conditions: ${conditionIds().join(", ")}`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** True when `ability` is one of the six canonical keys. */
export function isAbilityKey(raw: unknown): raw is AbilityKey {
  return typeof raw === "string" && (ABILITY_KEYS as readonly string[]).includes(raw);
}
