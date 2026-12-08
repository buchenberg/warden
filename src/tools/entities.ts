/**
 * Character and entity tools: the only way the Warden may create or change
 * tracked beings. All validation happens here, not in the model.
 */
import type { CampaignState, CharacterSheet, Entity, Item } from "../store/state.js";
import { applyHpDelta, createSheet } from "../engine/character.js";
import type { Tool, ToolContext, ToolResult } from "./index.js";
import { rollDice } from "./index.js";
import { ToolError, type ToolErrorCode } from "./errors.js";
import { buildCombatTools } from "./combat.js";
import { findMonster } from "../content/srd.js";
import { buildMemoryTools } from "./memory.js";
import { buildScenarioTools } from "./scenario.js";

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function findEntity(state: CampaignState, name: string): { sheet?: CharacterSheet; entity?: Entity } {
  const q = name.trim().toLowerCase();
  if (state.character && state.character.name.toLowerCase() === q) return { sheet: state.character };
  const id = slug(name);
  const entity = state.entities[id];
  if (entity) return { entity };
  // Fall back to fuzzy match on entity names.
  for (const e of Object.values(state.entities)) {
    if (e.name.toLowerCase() === q) return { entity: e };
  }
  return {};
}

function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" ? v : undefined;
}

const setCharacter: Tool = {
  spec: {
    name: "set_character",
    description:
      "Create (or fully replace) the player character. Call once, after the player has chosen " +
      "name and class and the six ability scores are settled (standard array 15,14,13,12,10,8 " +
      "unless the player asks otherwise). The tool computes HP, AC and proficiency bonus; " +
      "narrate those numbers from the tool result only.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        class: { type: "string", description: "one of: barbarian, bard, cleric, druid, fighter, monk, paladin, ranger, rogue, sorcerer, warlock, wizard" },
        level: { type: "integer", description: "default 1" },
        abilities: {
          type: "object",
          description: "the six scores",
          properties: {
            str: { type: "integer" }, dex: { type: "integer" }, con: { type: "integer" },
            int: { type: "integer" }, wis: { type: "integer" }, cha: { type: "integer" },
          },
          required: ["str", "dex", "con", "int", "wis", "cha"],
        },
        hpMax: { type: "integer", description: "override max HP (default: class hit die + con modifier)" },
        ac: { type: "integer", description: "override AC (default: 10 + dex modifier, unarmored)" },
      },
      required: ["name", "class", "abilities"],
    },
  },
  run(args, ctx) {
    try {
      ctx.state.character = createSheet({
        name: String(args.name ?? ""),
        class: String(args.class ?? ""),
        level: num(args, "level"),
        abilities: (args.abilities as Record<string, number>) ?? {},
        hpMax: num(args, "hpMax"),
        ac: num(args, "ac"),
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
    throw new ToolError(`no tracked character or entity named '${name}'`, "not_found");
  },
};

const updateEntity: Tool = {
  spec: {
    name: "update_entity",
    description:
      "Apply a change to the character or a tracked entity: damage/healing (hp_delta), " +
      "inventory (add_items/remove_items), gold (gold_delta), conditions (add_conditions/remove_conditions), " +
      "or register a new NPC/creature (create with kind and description). " +
      "Every mechanical consequence in your narration must have gone through this tool first.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        hp_delta: { type: "number", description: "negative for damage, positive for healing" },
        add_items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, qty: { type: "integer" }, description: { type: "string" } }, required: ["name"] } },
        remove_items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, qty: { type: "integer" } }, required: ["name"] } },
        gold_delta: { type: "number" },
        add_conditions: { type: "array", items: { type: "string" } },
        remove_conditions: { type: "array", items: { type: "string" } },
        set_notes: { type: "object", description: "freeform notes for entities, e.g. {\"mood\": \"suspicious\"}" },
        create: {
          type: "object",
          description: "register a new entity if it does not exist",
          properties: {
            kind: { type: "string", enum: ["npc", "creature", "object", "place"] },
            description: { type: "string" },
            hpMax: { type: "integer" },
            ac: { type: "integer", description: "armor class (required for creatures that fight)" },
            statblock: { type: "string", description: "SRD monster id, e.g. 'goblin', 'wolf', 'skeleton'" },
          },
          required: ["kind", "description"],
        },
      },
      required: ["name"],
    },
  },
  async run(args, ctx) {
    const fail: (error: string, code?: ToolErrorCode) => never = (error, code = "invalid_args") => {
      throw new ToolError(error, code);
    };
    const name = String(args.name ?? "");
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
        id: slug(name),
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
    if (pendingCreate) {
      state.entities[pendingCreate.id] = pendingCreate;
      changes.push(`registered ${pendingCreate.kind}: ${pendingCreate.name}`);
      if (pendingCreate.statblock) {
        changes.push(`statblock ${pendingCreate.statblock}: AC ${pendingCreate.ac}, HP ${pendingCreate.hp?.max}`);
      }
    }

    if (hpDelta !== undefined) {
      if (sheet) {
        const r = applyHpDelta(sheet, hpDelta);
        changes.push(`hp ${hpDelta > 0 ? "+" : ""}${hpDelta} → ${r.current}/${r.max}${r.dead ? " (unconscious/dying — narrate it)" : ""}`);
      } else if (entity?.hp) {
        const current = Math.max(0, Math.min(entity.hp.max, entity.hp.current + hpDelta));
        changes.push(`hp ${hpDelta > 0 ? "+" : ""}${hpDelta} → ${current}/${entity.hp.max}${current === 0 ? " (down)" : ""}`);
        entity.hp.current = current;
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
        const cond = String(c).trim().toLowerCase();
        if (!cond) continue;
        if (!sheet.conditions.includes(cond)) {
          sheet.conditions.push(cond);
          changes.push(`condition: ${cond}`);
        }
      }
      for (const c of removeConditions) {
        const cond = String(c).trim().toLowerCase();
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

    return {
      json: { name: sheet?.name ?? entity?.name, changes, character: sheet, entity },
    };
  },
};

/** Full milestone-4 toolset: dice, entities, combat, rules data, memory. */
export function buildTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const tool of [rollDice, setCharacter, queryEntity, updateEntity]) tools.set(tool.spec.name, tool);
  for (const [name, tool] of buildCombatTools()) tools.set(name, tool);
  for (const [name, tool] of buildMemoryTools()) tools.set(name, tool);
  for (const [name, tool] of buildScenarioTools()) tools.set(name, tool);
  return tools;
}

export type { Tool, ToolContext, ToolResult };
