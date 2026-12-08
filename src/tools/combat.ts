/**
 * Combat tools: rules-enforced. The engine resolves initiative, attacks,
 * crits, damage and death saves; the Warden narrates what the tools return.
 */
import type { CampaignState } from "../store/state.js";
import type { CharacterSheet, Entity } from "../store/state.js";
import {
  characterAttackProfile,
  monsterAttackProfile,
  resolveAttack,
  rollDeathSave,
  rollD20,
} from "../engine/combat.js";
import { abilityModifier } from "../engine/character.js";
import { findMonster, findWeapon, monsters, conditions, weapons, spells, magicItems } from "../content/srd.js";
import type { Tool } from "./index.js";

function combatantTarget(
  state: CampaignState,
  name: string,
): { sheet?: CharacterSheet; entity?: Entity; name: string } {
  const q = name.trim().toLowerCase();
  if (state.character && state.character.name.toLowerCase() === q) return { sheet: state.character, name: state.character.name };
  const id = slugify(name);
  if (state.entities[id]) return { entity: state.entities[id], name: state.entities[id]!.name };
  for (const e of Object.values(state.entities)) {
    if (e.name.toLowerCase() === q) return { entity: e, name: e.name };
  }
  throw new Error(`no combatant named '${name}'`);
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface ResolvedTarget {
  ac: number;
  hp: { current: number; max: number };
  isPlayer: boolean;
  label: string;
}

async function resolveTarget(state: CampaignState, name: string): Promise<ResolvedTarget & { sheet?: CharacterSheet; entity?: Entity }> {
  const t = combatantTarget(state, name);
  if (t.sheet) return { ac: t.sheet.ac, hp: t.sheet.hp, isPlayer: true, label: t.sheet.name, sheet: t.sheet };
  const e = t.entity!;
  let ac = e.ac;
  if (ac === undefined && e.statblock) {
    ac = (await findMonster(e.statblock))?.ac;
    if (ac !== undefined) e.ac = ac; // persist the derived value
  }
  if (!e.hp && e.statblock) {
    const monster = await findMonster(e.statblock);
    if (monster) {
      e.hp = { current: monster.hp.average, max: monster.hp.average };
    }
  }
  if (ac === undefined || !e.hp) {
    throw new Error(`entity '${e.name}' has no AC or HP; create it with ac, hpMax (or a statblock) before combat`);
  }
  return { ac, hp: e.hp, isPlayer: false, label: e.name, entity: e };
}

const beginCombat: Tool = {
  spec: {
    name: "begin_combat",
    description:
      "Start a structured encounter: call when a fight breaks out, listing EVERY participant " +
      "(the player character plus each enemy). The tool rolls initiative for everyone (1d20 + " +
      "dexterity modifier) and returns the turn order. Narrate order and whose turn it is, in-world.",
    parameters: {
      type: "object",
      properties: {
        participants: {
          type: "array",
          description: "every combatant by name (player and enemies)",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              dexterityScore: { type: "integer", description: "the combatant's DEX score if not the player character" },
            },
            required: ["name"],
          },
        },
      },
      required: ["participants"],
    },
  },
  async run(args, ctx) {
    const list = (args.participants as { name?: string; dexterityScore?: number }[] | undefined) ?? [];
    if (list.length < 2) return { ok: false, json: { error: "combat needs at least two participants" } };
    const state = ctx.state;

    const order = [];
    for (const p of list) {
      const name = String(p.name ?? "").trim();
      if (!name) return { ok: false, json: { error: "participant needs a name" } };
      let mod: number;
      if (state.character && state.character.name.toLowerCase() === name.toLowerCase()) {
        mod = abilityModifier(state.character.abilities.dex);
      } else {
        const score = p.dexterityScore;
        if (typeof score !== "number") {
          // Try the entity's statblock, else assume +0.
          const e = state.entities[
            name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
          ];
          const monster = e?.statblock ? await findMonster(e.statblock) : undefined;
          mod = monster ? abilityModifier(monster.abilities.dex) : 0;
        } else {
          mod = abilityModifier(score);
        }
      }
      const initiative = rollD20() + mod;
      const isPlayer = !!state.character && state.character.name.toLowerCase() === name.toLowerCase();
      order.push({ name: isPlayer ? state.character!.name : name, initiative, isPlayer });
    }
    order.sort((a, b) => b.initiative - a.initiative);

    state.encounter = { round: 1, order, activeIndex: 0, deathSaves: {} };
    return {
      ok: true,
      json: {
        round: 1,
        order: order.map((o) => `${o.initiative} — ${o.name}`),
        whoseTurn: order[0]?.name,
      },
    };
  },
};

const attackTool: Tool = {
  spec: {
    name: "attack",
    description:
      "Resolve one attack completely: to-hit vs AC, crits, damage, and HP are computed and applied " +
      "by the engine. attacker is the player character name (weapon required, e.g. 'longsword') " +
      "or an entity with a statblock (attack name from its block, e.g. 'scimitar'). " +
      "For a unique creature without a statblock, pass its attack line yourself via toHit, " +
      "damageDice, damageMod (and range 'melee'/'ranged') — the engine still resolves everything. " +
      "Use this for EVERY attack in combat — do not roll attack or damage dice yourself. " +
      "Narrate exactly what it returns.",
    parameters: {
      type: "object",
      properties: {
        attacker: { type: "string" },
        weapon: { type: "string", description: "player: weapon name; monster: attack name; unique creature: a short label" },
        target: { type: "string" },
        toHit: { type: "integer", description: "unique creatures without a statblock: the attack's to-hit bonus" },
        damageDice: { type: "string", description: "unique creatures without a statblock: damage dice, e.g. '1d8'" },
        damageMod: { type: "number", description: "unique creatures without a statblock: damage modifier" },
        range: { type: "string", enum: ["melee", "ranged"], description: "unique creatures without a statblock" },
      },
      required: ["attacker", "weapon", "target"],
    },
  },
  async run(args, ctx) {
    const state = ctx.state;
    const attackerName = String(args.attacker ?? "").trim();
    const weaponName = String(args.weapon ?? "").trim().toLowerCase();
    const targetName = String(args.target ?? "").trim();

    let toHit: number, damageDice: string, damageMod: number, melee: boolean, damageType: string, label: string;
    const isPlayer = !!state.character && state.character.name.toLowerCase() === attackerName.toLowerCase();
    if (isPlayer) {
      const sheet = state.character!;
      const weapon = await findWeapon(weaponName);
      if (!weapon) return { ok: false, json: { error: `unknown weapon '${weaponName}'` } };
      const profile = characterAttackProfile(
        { abilities: sheet.abilities, proficiencyBonus: sheet.proficiencyBonus },
        weapon,
      );
      toHit = profile.toHit;
      ({ damageDice, damageMod, melee } = profile);
      damageType = weapon.type;
      label = `${sheet.name}'s ${weapon.name}`;
    } else {
      let e: Entity | undefined;
      try {
        e = combatantTarget(state, attackerName).entity;
      } catch {
        // fall through to the error below
      }
      const monster = e?.statblock ? await findMonster(e.statblock) : undefined;
      const atk = monster?.attacks.find((a) => a.name === weaponName);
      if (atk) {
        const profile = monsterAttackProfile(atk);
        toHit = atk.toHit;
        ({ damageDice, damageMod, melee } = profile);
        damageType = atk.type;
        label = `${e!.name}'s ${atk.name}`;
      } else {
        // Unique creature without a statblock: caller-supplied attack line.
        const toHitArg = args.toHit;
        const diceArg = args.damageDice;
        const modArg = args.damageMod;
        if (
          typeof toHitArg !== "number" ||
          typeof diceArg !== "string" ||
          typeof modArg !== "number"
        ) {
          return {
            ok: false,
            json: {
              error: e?.statblock
                ? `statblock '${e.statblock}' has no attack '${weaponName}'; available: ${monster?.attacks.map((a) => a.name).join(", ")}`
                : `attacker '${attackerName}' has no statblock; pass the attack line: toHit, damageDice, damageMod (+ range), or create the entity with a statblock`,
            },
          };
        }
        toHit = toHitArg;
        damageDice = diceArg;
        damageMod = modArg;
        melee = args.range === "ranged" ? false : true;
        damageType = "damage";
        label = `${e?.name ?? attackerName}'s ${weaponName}`;
      }
    }

    let target: ResolvedTarget & { sheet?: CharacterSheet; entity?: Entity };
    try {
      target = await resolveTarget(state, targetName);
    } catch (err) {
      return { ok: false, json: { error: (err as Error).message } };
    }

    const outcome = resolveAttack(
      {
        toHit,
        attackName: label,
        targetAc: target.ac,
        targetUnconscious: target.hp.current === 0,
        melee,
        damageDice,
        damageMod,
        damageType,
        targetHp: target.hp,
      },
    );

    if (outcome.hit && outcome.damage !== undefined) {
      if (target.sheet) target.sheet.hp.current = outcome.hpAfter!;
      else if (target.entity?.hp) target.entity.hp.current = outcome.hpAfter!;
    }
    return { ok: true, json: { attacker: label, target: target.label, ...outcome } };
  },
};

const deathSave: Tool = {
  spec: {
    name: "death_save",
    description:
      "Roll a death saving throw for a creature at 0 HP. The tool tracks successes/failures " +
      "(three successes = stable, three failures = dead, nat 1 = two failures, nat 20 = back " +
      "up with 1 HP). Apply the outcome in your narration.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  run(args, ctx) {
    const state = ctx.state;
    const name = String(args.name ?? "").trim();
    let t: { sheet?: CharacterSheet; entity?: Entity };
    try {
      t = combatantTarget(state, name);
    } catch (err) {
      return { ok: false, json: { error: (err as Error).message } };
    }
    const holder = t.sheet ?? t.entity;
    if (!holder?.hp || holder.hp.current !== 0) {
      return { ok: false, json: { error: `${name} is not at 0 HP; death saves only apply then` } };
    }
    const encounter = state.encounter;
    if (!encounter) return { ok: false, json: { error: "no active encounter" } };
    const key = t.sheet ? t.sheet.name : t.entity!.id;
    const tally = encounter.deathSaves[key] ?? { successes: 0, failures: 0 };
    const result = rollDeathSave(tally);
    encounter.deathSaves[key] = result.tally;

    if (result.regainedConsciousness) {
      holder.hp.current = 1;
    }
    if (result.dead) {
      holder.hp.current = 0;
    }
    return { ok: true, json: { name, ...result } };
  },
};

const nextCombatant: Tool = {
  spec: {
    name: "next_combatant",
    description:
      "Pass initiative to the next combatant (wraps to a new round at the end of the order). " +
      "Call it when a combatant's turn ends; the tool returns whose turn is next.",
    parameters: { type: "object", properties: {} },
  },
  run(_args, ctx) {
    const encounter = ctx.state.encounter;
    if (!encounter) return { ok: false, json: { error: "no active encounter" } };
    encounter.activeIndex++;
    if (encounter.activeIndex >= encounter.order.length) {
      encounter.activeIndex = 0;
      encounter.round++;
    }
    const active = encounter.order[encounter.activeIndex];
    return {
      ok: true,
      json: { round: encounter.round, whoseTurn: active?.name, order: encounter.order.map((o) => `${o.initiative} — ${o.name}`) },
    };
  },
};

const endCombat: Tool = {
  spec: {
    name: "end_combat",
    description: "End the active encounter (fight over, combatants fled, or a lull). Initiative tracking stops.",
    parameters: { type: "object", properties: {} },
  },
  run(_args, ctx) {
    if (!ctx.state.encounter) return { ok: false, json: { error: "no active encounter" } };
    ctx.state.encounter = null;
    return { ok: true, json: { ended: true } };
  },
};

const rulesLookup: Tool = {
  spec: {
    name: "rules_lookup",
    description:
      "Search the SRD rules data: conditions (blinded, prone, unconscious...), monsters " +
      "(goblin, wolf, skeleton... with AC, HP, attacks), weapons (damage dice, properties), " +
      "spells (fireball, healing word... with casting stats), and magic items (bag of holding...). " +
      "Use it before adjudicating a condition, statting a creature, casting a spell, or equipping " +
      "an item — cite the data, don't improvise it.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "name or keyword, e.g. 'unconscious', 'goblin', 'fireball'" } },
      required: ["query"],
    },
  },
  async run(args) {
    const q = String(args.query ?? "").trim().toLowerCase();
    if (!q) return { ok: false, json: { error: "query required" } };
    const [conds, mons, weps, sps, items] = await Promise.all([
      conditions(),
      monsters(),
      weapons(),
      spells(),
      magicItems(),
    ]);

    const results: unknown[] = [];
    for (const c of conds) {
      if (c.name.toLowerCase().includes(q) || c.text.toLowerCase().includes(q)) {
        results.push({ type: "condition", name: c.name, text: c.text });
      }
    }
    for (const m of mons) {
      if (m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q)) {
        results.push({ type: "monster", ...m });
      }
    }
    for (const w of weps) {
      if (w.name.toLowerCase().includes(q)) {
        results.push({ type: "weapon", name: w.name, damage: w.damage, damageType: w.type, range: w.range, properties: w.properties });
      }
    }
    for (const s of sps) {
      if (s.name.toLowerCase().includes(q)) {
        results.push({ type: "spell", name: s.name, level: s.level, school: s.school, castingTime: s.castingTime, range: s.range, duration: s.duration, concentration: s.concentration, classes: s.classes, description: s.description, higherLevel: s.higherLevel });
      }
    }
    for (const i of items) {
      if (i.name.toLowerCase().includes(q)) {
        results.push({ type: "magic item", name: i.name, itemType: i.type, rarity: i.rarity, requiresAttunement: i.requiresAttunement, description: i.description });
      }
    }
    if (results.length === 0) return { ok: true, json: { results: [], note: `nothing in the SRD pack matches '${q}'` } };
    return { ok: true, json: { results: results.slice(0, 6) } };
  },
};

/** Milestone-3 toolset: combat + rules data on top of dice and entities. */
export function buildCombatTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const tool of [beginCombat, attackTool, deathSave, nextCombatant, endCombat, rulesLookup]) {
    tools.set(tool.spec.name, tool);
  }
  return tools;
}
