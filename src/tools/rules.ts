/**
 * Rules reference: the SRD lookup tool. Not combat logic — it lives apart
 * from the combat tools so each module carries one responsibility.
 */
import { conditions, magicItems, monsters, spells, weapons } from "../content/srd.js";
import { ToolError } from "./errors.js";
import type { Tool } from "./index.js";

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

/** The SRD reference toolset. */
export function buildRulesTools(): Map<string, Tool> {
  return new Map([[rulesLookup.spec.name, rulesLookup]]);
}
