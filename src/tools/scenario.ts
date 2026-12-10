/**
 * Scenario tools: pacing control and the fog-of-war map. The harness tells
 * the Warden where the story must go; these tools move it forward and reveal
 * the world one keyed location at a time.
 */
import type { Tool } from "./index.js";
import { ToolError } from "./errors.js";
import { loadScenario, currentAct, findLocation } from "../content/scenario.js";
import { findMonster } from "../content/srd.js";
import { findEntity, slugify } from "../store/lookup.js";
import type { Entity } from "../store/state.js";

const advanceAct: Tool = {
  spec: {
    name: "advance_act",
    description:
      "Move the story to the scenario's next act. Call it only once the current act's goal is " +
      "genuinely met; returns the new act's goal and stakes to steer toward.",
    parameters: { type: "object", properties: {} },
  },
  async run(_args, ctx) {
    const state = ctx.state;
    if (!state.scenarioId) {
      throw new ToolError("no scenario attached to this campaign", "invalid_operation");
    }
    const scenario = await loadScenario(state.scenarioId);
    if (state.act >= scenario.acts.length) {
      throw new ToolError(
        `already in the final act — reach an ending: ${scenario.endings.map((e) => e.title).join("; ")}`,
        "invalid_operation",
      );
    }
    state.act++;
    const act = currentAct(scenario, state.act);
    return {
      json: {
        act: state.act,
        title: act.title,
        goal: act.goal,
        stakes: act.stakes,
        totalActs: scenario.acts.length,
      },
    };
  },
};

/** The one gate through which keyed map content reaches the Warden. */
const enterLocation: Tool = {
  spec: {
    name: "enter_location",
    description:
      "Move the party into a keyed location on the scenario's map, revealing its contents " +
      "(read-aloud and hidden details) for the first time. Call it EVERY time the party " +
      "changes location — a location's contents are only known once entered, and the " +
      "context never shows unvisited locations. Movement follows the exits of the current " +
      "location; the id to use is the one the exit names.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "location id from an exit, or a location name" },
      },
      required: ["id"],
    },
  },
  async run(args, ctx) {
    const state = ctx.state;
    if (!state.scenarioId) {
      throw new ToolError("no scenario attached to this campaign", "invalid_operation");
    }
    const scenario = await loadScenario(state.scenarioId);
    if (!scenario.locations?.length) {
      throw new ToolError("this scenario has no keyed locations", "invalid_operation");
    }
    const query = String(args.id ?? "").trim();
    if (!query) throw new ToolError("which location? pass its id or name", "invalid_args");
    const target = findLocation(scenario, query);
    if (!target) throw new ToolError(`no location '${query}' on this scenario's map`, "not_found");

    // Adjacency is a contract when exits are keyed: the party moves along
    // roads and doors, not by teleport. Without exits the map is open.
    if (state.locations.current) {
      const current = findLocation(scenario, state.locations.current);
      const exits = current?.exits ? Object.values(current.exits) : undefined;
      if (current && exits && !exits.includes(target.id) && target.id !== current.id) {
        throw new ToolError(
          `${target.name} is not reachable from ${current.name} — its exits lead to: ` +
            `${Object.entries(current.exits!).map(([dir, to]) => `${dir} (${to})`).join(", ")}`,
          "invalid_operation",
        );
      }
    }

    const firstVisit = !(target.id in state.locations.revealed);
    state.locations.current = target.id;
    state.locations.revealed[target.id] ??= state.turn;
    state.scene.location = target.name;
    ctx.events?.emit("location:entered", { id: target.id, name: target.name, firstVisit });

    // Home placement: scenario NPCs whose home this is take their place on
    // first reveal — the map starts populated. The story wins over the
    // default: an entity the Warden already moved stays where it put it,
    // and one it placed nowhere only takes its home now.
    const homeNpcs: string[] = [];
    if (firstVisit) {
      for (const npc of scenario.npcs) {
        if (npc.home !== target.id) continue;
        const existing = findEntity(state, npc.name).entity;
        if (existing) {
          if (existing.locationId === undefined) existing.locationId = target.id;
          continue;
        }
        const entity: Entity = {
          id: slugify(npc.name),
          name: npc.name,
          kind: "npc",
          description: npc.motivation,
          notes: {},
          locationId: target.id,
        };
        if (npc.statblock) {
          const monster = await findMonster(npc.statblock);
          if (monster) {
            entity.statblock = npc.statblock;
            entity.ac = monster.ac;
            entity.hp = { current: monster.hp.average, max: monster.hp.average };
          }
        }
        state.entities[entity.id] = entity;
        homeNpcs.push(entity.name);
      }
    }

    const byId = new Map(scenario.locations.map((l) => [l.id, l]));
    // Who stands here: entities placed on the map at this location. Combat
    // stats are the state excerpt's job — this is the where, not the who-can-fight.
    const present = Object.values(state.entities)
      .filter((e) => e.locationId === target.id)
      .map((e) => ({ name: e.name, kind: e.kind }));
    const mutations = state.locations.notes[target.id] ?? {};
    return {
      json: {
        id: target.id,
        name: target.name,
        ...(target.grid ? { grid: target.grid } : {}),
        firstVisit,
        // The reveal: the Warden narrates from this. On a return visit the
        // read-aloud comes back (the rolling summary may have eaten the
        // original) plus everything durable that changed since.
        ...(firstVisit
          ? { read: target.read, details: target.details ?? "" }
          : { note: "already explored — the current state, not the first sighting" }),
        present,
        ...(homeNpcs.length ? { homeNpcs } : {}),
        ...(Object.keys(mutations).length ? { changes: mutations } : {}),
        exits: Object.entries(target.exits ?? {}).map(([dir, to]) => ({
          direction: dir,
          id: to,
          name: byId.get(to)?.name ?? to,
        })),
      },
    };
  },
};

/** The mutation ledger: what actions did to a place, durable in the save. */
const updateLocation: Tool = {
  spec: {
    name: "update_location",
    description:
      "Record a lasting change to a keyed location — burned, collapsed, searched, looted, " +
      "flooded. Call it whenever the party or the story alters a place materially, so the " +
      "change survives the summary. Defaults to the current location; the place must have " +
      "been entered first (fog of war).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "location id; omit for the current location" },
        notes: {
          type: "object",
          description: "what changed, as short key: value lines, e.g. {\"east_stairs\": \"burned and impassable\"}",
          additionalProperties: { type: "string" },
        },
      },
      required: ["notes"],
    },
  },
  async run(args, ctx) {
    const state = ctx.state;
    if (!state.scenarioId) {
      throw new ToolError("no scenario attached to this campaign", "invalid_operation");
    }
    const scenario = await loadScenario(state.scenarioId);
    if (!scenario.locations?.length) {
      throw new ToolError("this scenario has no keyed locations", "invalid_operation");
    }
    const notes = args.notes as Record<string, unknown> | undefined;
    if (!notes || typeof notes !== "object" || Array.isArray(notes)) {
      throw new ToolError("notes must be an object of key: value strings", "invalid_args");
    }
    for (const [k, v] of Object.entries(notes)) {
      if (typeof v !== "string" || !v.trim()) throw new ToolError(`note '${k}' must be a non-empty string`, "invalid_args");
    }
    const id = String(args.id ?? state.locations.current ?? "").trim();
    if (!id) throw new ToolError("which location? pass its id, or enter_location first", "invalid_args");
    const target = findLocation(scenario, id);
    if (!target) throw new ToolError(`no location '${id}' on this scenario's map`, "not_found");
    if (!(target.id in state.locations.revealed)) {
      throw new ToolError(
        `location '${target.id}' has not been entered yet — the fog of war hides it; changes only apply to explored places`,
        "invalid_operation",
      );
    }
    const ledger = (state.locations.notes[target.id] ??= {});
    for (const [k, v] of Object.entries(notes)) ledger[k] = (v as string).trim();
    ctx.events?.emit("location:updated", { id: target.id, name: target.name });
    return { json: { id: target.id, name: target.name, notes: ledger } };
  },
};

/** Who goes where: entity placement on the scenario map. */
const moveEntity: Tool = {
  spec: {
    name: "move_entity",
    description:
      "Move an entity to another location on the scenario map — an NPC travels, a monster " +
      "stalks the party, a captive is dragged. Call it whenever an entity's whereabouts " +
      "matter (an encounter, a chase, a meeting) and enter_location will report who is " +
      "present. Entities without a placement are simply wherever the story has them.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "the entity's name" },
        location: { type: "string", description: "destination location id or name" },
      },
      required: ["name", "location"],
    },
  },
  async run(args, ctx) {
    const state = ctx.state;
    if (!state.scenarioId) {
      throw new ToolError("no scenario attached to this campaign", "invalid_operation");
    }
    const scenario = await loadScenario(state.scenarioId);
    if (!scenario.locations?.length) {
      throw new ToolError("this scenario has no keyed locations", "invalid_operation");
    }
    const name = String(args.name ?? "").trim();
    if (!name) throw new ToolError("which entity? pass its name", "invalid_args");
    const entity = Object.values(state.entities).find((e) => e.name.toLowerCase() === name.toLowerCase());
    if (!entity) throw new ToolError(`no entity named '${name}' is tracked`, "not_found");
    const locationQuery = String(args.location ?? "").trim();
    const target = findLocation(scenario, locationQuery);
    if (!target) throw new ToolError(`no location '${locationQuery}' on this scenario's map`, "not_found");
    entity.locationId = target.id;
    ctx.events?.emit("entity:moved", { id: entity.id, name: entity.name, to: target.id });
    return { json: { id: entity.id, name: entity.name, locationId: target.id, locationName: target.name } };
  },
};

export function buildScenarioTools(): Map<string, Tool> {
  return new Map([
    ["advance_act", advanceAct],
    ["enter_location", enterLocation],
    ["update_location", updateLocation],
    ["move_entity", moveEntity],
  ]);
}
