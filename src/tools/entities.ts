/**
 * Character and entity tools: the only way the Warden may create or change
 * tracked beings. All validation happens here, not in the model.
 */
import type { Entity, Item } from "../store/state.js";
import { ABILITY_KEYS, STANDARD_ARRAY, applyHpDelta, createSheet, CLASS_HIT_DICE } from "../engine/character.js";
import type { Tool, ToolContext, ToolResult } from "./index.js";
import { rollDice } from "./index.js";
import { ToolError, type ToolErrorCode } from "./errors.js";
import { buildCombatTools } from "./combat.js";
import { findMonster } from "../content/srd.js";
import { findEntity, slugify } from "../store/lookup.js";
import { buildMemoryTools } from "./memory.js";
import { buildInteractionTools } from "./interaction.js";
import { buildScenarioTools } from "./scenario.js";
import { buildRulesTools } from "./rules.js";
import { skillCheck } from "./skills.js";
import { resolveCheckName } from "../engine/skills.js";
import { buildSaveTools } from "./saves.js";
import { buildConditionTools } from "./conditions.js";
import { buildSpellTools } from "./spells.js";
import { buildProgressionTools } from "./progression.js";
import { canonicalConditionId, conditionIds } from "../engine/conditions.js";

// Canonical identity rules live in store/lookup.ts — one implementation
// shared by every tool and the agent layer.

function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" ? v : undefined;
}

/** An ability score as a model may send it: a number, or a numeric string. */
function score(value: unknown): unknown {
  return typeof value === "string" && value.trim() !== "" ? Number(value) : value;
}

const setCharacter: Tool = {
  spec: {
    name: "set_character",
    description:
      "Create (or fully replace) the player character, once the player has a name and a class. " +
      "Omit abilities to use the standard array (15,14,13,12,10,8). " +
      "Returns the sheet: narrate its HP and AC exactly as reported.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        // The class list comes from the rules table, so the schema cannot drift from it.
        class: { type: "string", enum: Object.keys(CLASS_HIT_DICE) },
        level: { type: "integer", description: "default 1" },
        abilities: {
          type: "object",
          description:
            'optional: all six scores, e.g. {"str":15,"dex":14,"con":13,"int":12,"wis":10,"cha":8}; omit for the standard array',
          properties: {
            str: { type: "integer" }, dex: { type: "integer" }, con: { type: "integer" },
            int: { type: "integer" }, wis: { type: "integer" }, cha: { type: "integer" },
          },
          required: [...ABILITY_KEYS],
        },
        hpMax: { type: "integer", description: "optional override of max HP" },
        ac: { type: "integer", description: "optional override of AC" },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "optional skill proficiencies, e.g. ['perception', 'survival']",
        },
        saves: {
          type: "array",
          items: { type: "string", enum: [...ABILITY_KEYS] },
          description: "optional saving-throw proficiencies; omitted, the class's SRD pair is used",
        },
        spells: {
          type: "array",
          items: { type: "string" },
          description: "optional known/prepared spell ids, e.g. ['fire-bolt', 'cure-wounds'] (recorded, not enforced)",
        },
      },
      required: ["name", "class"],
    },
  },
  run(args, ctx) {
    // Some-but-not-all scores is an error the model can act on: filling the
    // gaps silently would hand the player a spread they never chose. No
    // scores at all is left to createSheet, which applies the standard array.
    const given = args.abilities as Record<string, unknown> | null | undefined;
    if (given && Object.keys(given).length > 0) {
      const missing = ABILITY_KEYS.filter((k) => typeof score(given[k]) !== "number");
      if (missing.length > 0) {
        throw new ToolError(
          `set_character got only some ability scores (missing: ${missing.join(", ")}). ` +
            `Send all six — "abilities": ${JSON.stringify(STANDARD_ARRAY)} — or omit abilities to use the standard array.`,
          "invalid_args",
        );
      }
    }
    try {
      ctx.state.character = createSheet({
        name: String(args.name ?? ""),
        class: String(args.class ?? ""),
        level: num(args, "level"),
        // All six were checked above (or there are none); createSheet validates each again.
        abilities: given && Object.keys(given).length > 0
          ? (Object.fromEntries(ABILITY_KEYS.map((k) => [k, score(given[k])])) as Record<string, number>)
          : {},
        hpMax: num(args, "hpMax"),
        ac: num(args, "ac"),
        skills: Array.isArray(args.skills) ? (args.skills as unknown[]) : [],
        saves: Array.isArray(args.saves) ? (args.saves as unknown[]) : [],
        spells: Array.isArray(args.spells) ? (args.spells as unknown[]) : [],
      });
    } catch (err) {
      throw new ToolError((err as Error).message, "invalid_args");
    }
    return { json: { character: ctx.state.character } };
  },
};

const queryEntity: Tool = {
  spec: {
    name: "query_entity",
    description:
      "Look up the player character or any tracked NPC/creature/place by name. " +
      "Use it before describing stats, HP, inventory, or what an NPC knows — " +
      "your narration must match what this returns.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  run(args, ctx) {
    const name = String(args.name ?? "");
    const found = findEntity(ctx.state, name);
    if (found.sheet) return { json: { type: "character", sheet: found.sheet } };
    if (found.entity) return { json: { type: "entity", entity: found.entity } };
    // 'Perception' is not an entity; do not send the Warden hunting for it.
    const skill = resolveCheckName(name);
    if (skill) {
      throw new ToolError(
        `'${name}' is a skill, not an entity — call skill_check with {"skill":"${skill.name}"} to roll it`,
        "not_found",
      );
    }
    throw new ToolError(`no tracked character or entity named '${name}'`, "not_found");
  },
};

/** The create payload, shared by update_entity and register_entity. */
const CREATE_PARAM = {
  type: "object",
  description: "register a new entity under this name if it does not exist",
  properties: {
    kind: { type: "string", enum: ["npc", "creature", "object", "place"] },
    description: { type: "string", description: "what it is, in a phrase" },
    hpMax: { type: "integer", description: "max HP, if there is no statblock" },
    ac: { type: "integer", description: "AC, if there is no statblock" },
    statblock: { type: "string", description: "SRD monster id, e.g. 'goblin'" },
  },
  required: ["kind", "description"],
};

const updateEntity: Tool = {
  spec: {
    name: "update_entity",
    description:
      "Apply one change to the character or a tracked entity: hp_delta (damage/healing), " +
      "add_items, remove_items, gold_delta, add_conditions, remove_conditions, set_notes, " +
      "or create to register a new NPC, creature, object, or place (a statblock derives its AC and HP). " +
      "Every mechanical change goes through this before you narrate it.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        hp_delta: { type: "number", description: "negative = damage, positive = healing" },
        add_items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, qty: { type: "integer" }, description: { type: "string" } }, required: ["name"] } },
        remove_items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, qty: { type: "integer" } }, required: ["name"] } },
        gold_delta: { type: "number" },
        add_conditions: { type: "array", items: { type: "string" } },
        remove_conditions: { type: "array", items: { type: "string" } },
        set_notes: { type: "object", description: "freeform notes for entities, e.g. {\"mood\": \"suspicious\"}" },
        create: CREATE_PARAM,
      },
      required: ["name"],
    },
  },
  async run(args, ctx) {
    const fail: (error: string, code?: ToolErrorCode) => never = (error, code = "invalid_args") => {
      throw new ToolError(error, code);
    };
    const name = String(args.name ?? "");
    if (!name.trim()) {
      // A blank name would register (and then re-match) an entity keyed "".
      fail("a name is required", "invalid_args");
    }
    const state = ctx.state;
    const found = findEntity(state, name);
    let sheet = found.sheet;
    let entity = found.entity;
    const changes: string[] = [];

    if ((sheet || entity) && args.create) {
      changes.push(`already registered: ${sheet?.name ?? entity?.name}`);
    }

    // ---------- validate: nothing below mutates state ----------
    // A tool call either applies every change or none: if the LLM retries a
    // failed call, re-running it must not double-apply part of it.

    let pendingCreate: Entity | null = null;
    if (!sheet && !entity) {
      const create = args.create as { kind?: string; description?: string; hpMax?: number; ac?: number; statblock?: string } | undefined;
      if (!create?.kind || !create.description) {
        fail(`no tracked entity '${name}'; pass create:{kind,description} to register it`, "not_found");
      }
      const kind = create.kind as Entity["kind"];
      if (!["npc", "creature", "object", "place"].includes(kind)) {
        fail(`invalid kind '${kind}'`);
      }
      const statblock = create.statblock?.trim().toLowerCase() || undefined;
      if (statblock && !/^[a-z0-9-]+$/.test(statblock)) {
        fail(`invalid statblock id '${statblock}'`);
      }
      // Derive missing stats from the statblock so the Warden never has to.
      let derivedHp = create.hpMax && create.hpMax > 0 ? create.hpMax : undefined;
      let derivedAc = create.ac && create.ac > 0 ? create.ac : undefined;
      if (statblock) {
        const monster = await findMonster(statblock);
        if (!monster) {
          fail(`unknown statblock '${statblock}'`, "not_found");
        }
        derivedHp ??= monster.hp.average;
        derivedAc ??= monster.ac;
      }
      pendingCreate = {
        id: slugify(name),
        name: name.trim(),
        kind,
        description: String(create.description),
        hp: derivedHp && derivedHp > 0 ? { current: derivedHp, max: derivedHp } : undefined,
        ac: derivedAc,
        statblock,
        notes: {},
      };
      entity = pendingCreate; // for validating hp_delta below; inserted only in apply
    }

    // HP
    const hpDelta = num(args, "hp_delta");
    if (hpDelta !== undefined && !Number.isFinite(hpDelta)) {
      fail("hp_delta must be a number");
    }
    if (hpDelta !== undefined && !sheet && !entity?.hp) {
      fail(`entity '${entity?.name ?? name}' has no HP to change; create it with hpMax (or a statblock)`, "invalid_operation");
    }

    // Inventory, gold, conditions (character only)
    const addItems = (args.add_items as Item[] | undefined) ?? [];
    const removeItems = (args.remove_items as Item[] | undefined) ?? [];
    const goldDelta = num(args, "gold_delta");
    const addConditions = (args.add_conditions as string[] | undefined) ?? [];
    const removeConditions = (args.remove_conditions as string[] | undefined) ?? [];
    const characterOnly =
      addItems.length > 0 || removeItems.length > 0 || goldDelta !== undefined ||
      addConditions.length > 0 || removeConditions.length > 0;
    if (!sheet && characterOnly) {
      fail(`inventory, gold, and conditions only apply to the player character, not '${entity?.name ?? name}'`);
    }
    if (!entity && args.set_notes) {
      fail(`set_notes only applies to tracked entities, not the player character '${sheet?.name ?? name}'`);
    }
    // Conditions are the canonical SRD ids and nothing else (gap 13): an
    // invented id would name no mechanical effect and lie in the excerpt.
    for (const raw of addConditions) {
      if (!canonicalConditionId(raw)) {
        fail(`unknown condition '${String(raw)}'; conditions: ${conditionIds().join(", ")}`);
      }
    }
    for (const raw of removeConditions) {
      if (!canonicalConditionId(raw)) {
        fail(`unknown condition '${String(raw)}'; conditions: ${conditionIds().join(", ")}`);
      }
    }
    if (sheet) {
      if (goldDelta !== undefined && !Number.isFinite(goldDelta)) {
        fail("gold_delta must be a number");
      }
      for (const raw of addItems) {
        if (!String(raw?.name ?? "").trim()) fail("add_items requires name");
      }
      // Removals are checked against the current inventory, cumulatively
      // within this call, so a failed call cannot leave partial changes.
      const plannedRemovals = new Map<string, number>();
      for (const raw of removeItems) {
        const itemName = String(raw?.name ?? "").trim();
        const qty = Math.max(1, Math.floor(Number(raw.qty ?? 1)));
        const existing = sheet.inventory.find((i) => i.name.toLowerCase() === itemName.toLowerCase());
        if (!existing) fail(`no item '${itemName}' to remove`, "not_found");
        const alreadyPlanned = plannedRemovals.get(itemName.toLowerCase()) ?? 0;
        if (existing.qty < alreadyPlanned + qty) {
          fail(`only ${existing.qty}× ${itemName} to remove`, "invalid_operation");
        }
        plannedRemovals.set(itemName.toLowerCase(), alreadyPlanned + qty);
      }
    }

    if (
      changes.length === 0 && !pendingCreate &&
      hpDelta === undefined && !characterOnly && !args.set_notes
    ) {
      fail("no changes given: provide hp_delta, items, gold, conditions, or set_notes");
    }

    // ---------- apply: no failures past this point ----------
    const itemsChanged = addItems.length > 0 || removeItems.length > 0;
    if (pendingCreate) {
      state.entities[pendingCreate.id] = pendingCreate;
      changes.push(`registered ${pendingCreate.kind}: ${pendingCreate.name}`);
      if (pendingCreate.statblock) {
        changes.push(`statblock ${pendingCreate.statblock}: AC ${pendingCreate.ac}, HP ${pendingCreate.hp?.max}`);
      }
    }

    if (hpDelta !== undefined) {
      const hp = sheet?.hp ?? entity?.hp;
      if (hp) {
        const r = applyHpDelta(hp, hpDelta);
        hp.current = r.current;
        changes.push(`hp ${hpDelta > 0 ? "+" : ""}${hpDelta} → ${r.current}/${r.max}${r.down ? (sheet ? " (unconscious/dying — narrate it)" : " (down)") : ""}`);
      }
    }

    if (sheet) {
      for (const raw of addItems) {
        const itemName = String(raw?.name ?? "").trim();
        const qty = Math.max(1, Math.floor(Number(raw.qty ?? 1)));
        const existing = sheet.inventory.find((i) => i.name.toLowerCase() === itemName.toLowerCase());
        if (existing) existing.qty += qty;
        else sheet.inventory.push({ name: itemName, qty, description: raw.description });
        changes.push(`gained ${qty}× ${itemName}`);
      }
      for (const raw of removeItems) {
        const itemName = String(raw?.name ?? "").trim();
        const qty = Math.max(1, Math.floor(Number(raw.qty ?? 1)));
        const existing = sheet.inventory.find((i) => i.name.toLowerCase() === itemName.toLowerCase());
        if (!existing || existing.qty < qty) continue; // validated above
        existing.qty -= qty;
        if (existing.qty === 0) sheet.inventory = sheet.inventory.filter((i) => i !== existing);
        changes.push(`lost ${qty}× ${itemName}`);
      }
      if (goldDelta !== undefined) {
        sheet.gold = Math.max(0, Math.round(sheet.gold + goldDelta));
        changes.push(`gold → ${sheet.gold}`);
      }
      for (const c of addConditions) {
        const cond = canonicalConditionId(c); // validated above
        if (!cond) continue;
        if (!sheet.conditions.includes(cond)) {
          sheet.conditions.push(cond);
          changes.push(`condition: ${cond}`);
        }
      }
      for (const c of removeConditions) {
        const cond = canonicalConditionId(c); // validated above
        if (!cond || !sheet.conditions.includes(cond)) continue;
        sheet.conditions = sheet.conditions.filter((x) => x !== cond);
        changes.push(`condition cleared: ${cond}`);
      }
    }

    // Entity notes
    if (entity) {
      const notes = args.set_notes as Record<string, string> | undefined;
      if (notes) {
        for (const [k, v] of Object.entries(notes)) entity.notes[k] = String(v);
        changes.push(`notes: ${Object.keys(notes).join(", ")}`);
      }
    }

    // Compact view: the numbers the narration must match, not the whole
    // sheet. Inventory comes along only when this call changed it.
    const characterView = sheet
      ? {
          hp: sheet.hp,
          ac: sheet.ac,
          conditions: sheet.conditions,
          gold: sheet.gold,
          ...(itemsChanged ? { inventory: sheet.inventory } : {}),
        }
      : undefined;
    return {
      json: {
        name: sheet?.name ?? entity?.name,
        changes,
        ...(characterView ? { character: characterView } : {}),
        ...(entity ? { entity } : {}),
      },
    };
  },
};

/**
 * The split-mode DM's registration tool: create-only. Combat resolution
 * (attack, death_save, begin_combat) needs entities to exist with AC and HP
 * mid-turn, so the Warden registers combatants itself — but disposition,
 * inventory, and other ledger work belongs to the bookkeeper, which runs
 * after the turn. Delegates to update_entity with an allowlist so the full
 * validation stays in one place; a field outside the allowlist is dropped,
 * not applied.
 */
const registerEntity: Tool = {
  spec: {
    name: "register_entity",
    description:
      "Register a new NPC, creature, object, or place (create-only; updating an existing one is refused). " +
      "Combat needs the entity to exist with AC and HP — a statblock id like 'goblin' derives both from the SRD; " +
      "otherwise pass hpMax and ac. Disposition and notes are recorded from your narration after the turn.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        create: CREATE_PARAM,
        set_notes: { type: "object", description: "initial notes, e.g. {\"mood\": \"wary\"}" },
      },
      required: ["name", "create"],
    },
  },
  async run(args, ctx) {
    const name = String(args.name ?? "");
    const found = findEntity(ctx.state, name);
    if (found.sheet || found.entity) {
      throw new ToolError(
        `'${found.sheet?.name ?? found.entity?.name}' is already registered — the record tracks it; narrate changes instead`,
        "invalid_operation",
      );
    }
    const filtered: Record<string, unknown> = {};
    if (args.name !== undefined) filtered.name = args.name;
    if (args.create !== undefined) filtered.create = args.create;
    if (args.set_notes !== undefined) filtered.set_notes = args.set_notes;
    return updateEntity.run(filtered, ctx);
  },
};

/** The full toolset: dice, checks, entities, combat, magic, rules data, memory, player questions. Tools load by phase; see exposure.ts. */
export function buildTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const tool of [rollDice, skillCheck, setCharacter, queryEntity, updateEntity, registerEntity]) tools.set(tool.spec.name, tool);
  for (const [name, tool] of buildSaveTools()) tools.set(name, tool);
  for (const [name, tool] of buildCombatTools()) tools.set(name, tool);
  for (const [name, tool] of buildSpellTools()) tools.set(name, tool);
  for (const [name, tool] of buildConditionTools()) tools.set(name, tool);
  for (const [name, tool] of buildProgressionTools()) tools.set(name, tool);
  for (const [name, tool] of buildInteractionTools()) tools.set(name, tool);
  for (const [name, tool] of buildMemoryTools()) tools.set(name, tool);
  for (const [name, tool] of buildScenarioTools()) tools.set(name, tool);
  for (const [name, tool] of buildRulesTools()) tools.set(name, tool);
  return tools;
}

export type { Tool, ToolContext, ToolResult };
