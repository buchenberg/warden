/**
 * Combat tools: rules-enforced. The engine resolves initiative, attacks,
 * crits, damage and death saves; the Warden narrates what the tools return.
 */
import type { CampaignState, CharacterSheet, Combatant, Entity } from "../store/state.js";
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
import { logDice } from "./index.js";
import { ToolError } from "./errors.js";
import { findEntity, slugify } from "../store/lookup.js";

function combatantTarget(
  state: CampaignState,
  name: string,
): { sheet?: CharacterSheet; entity?: Entity; name: string } {
  const found = findEntity(state, name);
  const target = found.sheet ?? found.entity;
  if (!target) throw new ToolError(`no combatant named '${name}'`, "not_found");
  return { sheet: found.sheet, entity: found.entity, name: target.name };
}

/** "+3" / "-2" / "" for a flat modifier in a dice expression. */
function signed(mod: number): string {
  return mod === 0 ? "" : mod > 0 ? `+${mod}` : `${mod}`;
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
    throw new ToolError(`entity '${e.name}' has no AC or HP; create it with ac, hpMax (or a statblock) before combat`, "invalid_operation");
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
    if (list.length < 2) throw new ToolError("combat needs at least two participants", "invalid_args");
    const state = ctx.state;

    const order: Combatant[] = [];
    for (const p of list) {
      const name = String(p.name ?? "").trim();
      if (!name) throw new ToolError("participant needs a name", "invalid_args");
      const isPlayer = !!state.character && state.character.name.toLowerCase() === name.toLowerCase();
      let mod: number;
      let id: string; // stable identity: character name or entity id
      if (isPlayer) {
        mod = abilityModifier(state.character!.abilities.dex);
        id = state.character!.name;
      } else {
        const e = findEntity(state, name).entity;
        const monster = e?.statblock ? await findMonster(e.statblock) : undefined;
        id = e?.id ?? slugify(name);
        mod =
          typeof p.dexterityScore === "number"
            ? abilityModifier(p.dexterityScore)
            : monster
              ? abilityModifier(monster.abilities.dex)
              : 0;
      }
      const natural = rollD20(ctx.rng);
      const initiative = natural + mod;
      logDice(ctx, `1d20${signed(mod)}`, `initiative (${name})`, [natural], initiative);
      order.push({ id, name: isPlayer ? state.character!.name : name, initiative, isPlayer });
    }
    order.sort((a, b) => b.initiative - a.initiative);

    state.encounter = { round: 1, order, activeIndex: 0, deathSaves: {} };
    return {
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
      "During an encounter only the combatant whose turn it is may attack (the result names whose turn it is; " +
      "call next_combatant to pass initiative). Attackers outside the initiative order — reactions, " +
      "ambushes — are allowed and flagged in the result. " +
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

    // Initiative is enforced, not decorative: a listed combatant may attack
    // only on their turn. Attackers outside the order (reactions, ambushes)
    // are allowed and flagged so the narration stays honest.
    let outOfInitiative = false;
    const encounter = state.encounter;
    if (encounter) {
      const attackerId = isPlayer
        ? state.character!.name
        : (findEntity(state, attackerName).entity?.id ?? slugify(attackerName));
      const entry = encounter.order.find((o) => o.id === attackerId);
      const active = encounter.order[encounter.activeIndex];
      if (entry && active && entry.id !== active.id) {
        throw new ToolError(
          `it is ${active.name}'s turn — ${entry.name} cannot attack now; ` +
            `call next_combatant when their turn comes`,
          "invalid_operation",
        );
      }
      outOfInitiative = !entry;
    }
    if (isPlayer) {
      const sheet = state.character!;
      const weapon = await findWeapon(weaponName);
      if (!weapon) throw new ToolError(`unknown weapon '${weaponName}'`, "not_found");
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
          throw new ToolError(
            e?.statblock
              ? `statblock '${e.statblock}' has no attack '${weaponName}'; available: ${monster?.attacks.map((a) => a.name).join(", ")}`
              : `attacker '${attackerName}' has no statblock; pass the attack line: toHit, damageDice, damageMod (+ range), or create the entity with a statblock`,
            "invalid_operation",
          );
        }
        toHit = toHitArg;
        damageDice = diceArg;
        damageMod = modArg;
        melee = args.range === "ranged" ? false : true;
        damageType = "damage";
        label = `${e?.name ?? attackerName}'s ${weaponName}`;
      }
    }

    const target = await resolveTarget(state, targetName);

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
      ctx.rng,
    );
    // audit trail: every combat roll lands in diceLog and on the event bus
    if (outcome.attackRecord) {
      logDice(ctx, outcome.attackRecord.expression, `attack: ${label} vs ${target.label}`, outcome.attackRecord.dice, outcome.attackRecord.total);
    }
    if (outcome.hit && outcome.damageRecord) {
      logDice(ctx, outcome.damageRecord.expression, `damage: ${label}`, outcome.damageRecord.dice, outcome.damageRecord.total);
    }

    if (outcome.hit && outcome.damage !== undefined) {
      // hpAfter came through the engine's shared clamp (applyHpDelta); the
      // assignment here is the only mutation.
      const hp = target.sheet?.hp ?? target.entity?.hp;
      if (hp) hp.current = outcome.hpAfter!;
    }
    return {
      json: {
        attacker: label,
        target: target.label,
        ...(outOfInitiative ? { outOfInitiative: true, note: "attacker is not in the initiative order (reaction/ambush)" } : {}),
        ...outcome,
      },
    };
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
    const t = combatantTarget(state, name);
    const holder = t.sheet ?? t.entity;
    if (!holder?.hp || holder.hp.current !== 0) {
      throw new ToolError(`${name} is not at 0 HP; death saves only apply then`, "invalid_operation");
    }
    const encounter = state.encounter;
    if (!encounter) throw new ToolError("no active encounter", "invalid_operation");
    // Same identity as Combatant.id: the character's name or the entity's id.
    const key = t.sheet ? t.sheet.name : t.entity!.id;
    const tally = encounter.deathSaves[key] ?? { successes: 0, failures: 0 };
    const result = rollDeathSave(tally, ctx.rng);
    encounter.deathSaves[key] = result.tally;
    logDice(ctx, "1d20", `death save (${t.sheet?.name ?? t.entity!.name})`, [result.roll], result.roll);

    if (result.regainedConsciousness) {
      holder.hp.current = 1;
    }
    if (result.dead) {
      holder.hp.current = 0;
    }
    return { json: { name, ...result } };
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
    if (!encounter) throw new ToolError("no active encounter", "invalid_operation");
    encounter.activeIndex++;
    if (encounter.activeIndex >= encounter.order.length) {
      encounter.activeIndex = 0;
      encounter.round++;
    }
    const active = encounter.order[encounter.activeIndex];
    return {
      json: { round: encounter.round, whoseTurn: active?.name, whoseTurnId: active?.id, order: encounter.order.map((o) => `${o.initiative} — ${o.name}`) },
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
    if (!ctx.state.encounter) throw new ToolError("no active encounter", "invalid_operation");
    ctx.state.encounter = null;
    return { json: { ended: true } };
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
    if (!q) throw new ToolError("query required", "invalid_args");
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
    if (results.length === 0) return { json: { results: [], note: `nothing in the SRD pack matches '${q}'` } };
    return { json: { results: results.slice(0, 6) } };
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
