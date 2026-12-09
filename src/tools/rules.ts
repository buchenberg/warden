/**
 * Rules reference: the SRD lookup tool. Not combat logic — it lives apart
 * from the combat tools so each module carries one responsibility.
 *
 * Results are paged. A search returns a compact index — type, name, and a
 * one-line brief per match — because full entries run to several hundred
 * characters each and a single lookup used to cost 2,000–4,000. One full
 * entry comes back only on request, by name (`detail`).
 */
import { conditions, magicItems, monsters, spells, weapons } from "../content/srd.js";
import { ToolError } from "./errors.js";
import type { Tool } from "./index.js";

const PAGE = 6;

/** One search hit: enough to choose from, not the whole entry. */
interface Hit {
  type: "condition" | "monster" | "weapon" | "spell" | "magic item";
  name: string;
  brief: string;
  /** The full entry, returned only by a detail lookup. */
  full: Record<string, unknown>;
}

const clip = (text: string, max = 140): string => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

async function search(q: string): Promise<Hit[]> {
  const [conds, mons, weps, sps, items] = await Promise.all([
    conditions(),
    monsters(),
    weapons(),
    spells(),
    magicItems(),
  ]);
  const hits: Hit[] = [];
  for (const c of conds) {
    if (c.name.toLowerCase().includes(q) || c.text.toLowerCase().includes(q)) {
      hits.push({ type: "condition", name: c.name, brief: clip(c.text), full: { type: "condition", name: c.name, text: c.text } });
    }
  }
  for (const m of mons) {
    if (m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q)) {
      hits.push({
        type: "monster",
        name: m.name,
        brief: `AC ${m.ac}, HP ${m.hp.average}, CR ${m.cr}; ${m.attacks.map((a) => a.name).join(", ") || "no attacks"}`,
        full: { type: "monster", ...m },
      });
    }
  }
  for (const w of weps) {
    if (w.name.toLowerCase().includes(q)) {
      hits.push({
        type: "weapon",
        name: w.name,
        brief: `${w.damage} ${w.type}, ${w.range}`,
        full: { type: "weapon", name: w.name, damage: w.damage, damageType: w.type, range: w.range, properties: w.properties },
      });
    }
  }
  for (const s of sps) {
    if (s.name.toLowerCase().includes(q)) {
      hits.push({
        type: "spell",
        name: s.name,
        brief: `level ${s.level} ${s.school}; ${s.castingTime}, ${s.range}`,
        full: {
          type: "spell", name: s.name, level: s.level, school: s.school, castingTime: s.castingTime, range: s.range,
          duration: s.duration, concentration: s.concentration, classes: s.classes, description: s.description, higherLevel: s.higherLevel,
        },
      });
    }
  }
  for (const i of items) {
    if (i.name.toLowerCase().includes(q)) {
      hits.push({
        type: "magic item",
        name: i.name,
        brief: `${i.type}, ${i.rarity}`,
        full: { type: "magic item", name: i.name, itemType: i.type, rarity: i.rarity, requiresAttunement: i.requiresAttunement, description: i.description },
      });
    }
  }
  return hits;
}

const rulesLookup: Tool = {
  spec: {
    name: "rules_lookup",
    description:
      "Search the SRD: conditions, monsters (AC, HP, attacks), weapons, spells, magic items. " +
      "Returns a compact index of matches (type, name, one-line brief); call again with " +
      "detail:'<name>' for one full entry. Use it before adjudicating a condition, statting a " +
      "creature, casting a spell, or equipping an item — cite the data, don't improvise it.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "name or keyword, e.g. 'prone', 'goblin', 'fireball'" },
        detail: { type: "string", description: "exact name from a previous result, for its full entry" },
      },
      required: ["query"],
    },
  },
  async run(args) {
    const q = String(args.query ?? "").trim().toLowerCase();
    if (!q) throw new ToolError("query required", "invalid_args");
    const hits = await search(q);

    // Detail: one full entry, by exact name first, then a unique prefix.
    const detail = String(args.detail ?? "").trim().toLowerCase();
    if (detail) {
      const named = hits.filter((h) => h.name.toLowerCase() === detail);
      const hit = named[0] ?? (hits.filter((h) => h.name.toLowerCase().startsWith(detail)).length === 1
        ? hits.find((h) => h.name.toLowerCase().startsWith(detail))
        : undefined);
      if (!hit) {
        const close = hits.slice(0, PAGE).map((h) => h.name).join(", ");
        throw new ToolError(`nothing in the SRD pack is named '${args.detail}'${close ? `; closest matches: ${close}` : ""}`, "not_found");
      }
      return { json: hit.full };
    }

    if (hits.length === 0) return { json: { query: q, total: 0, results: [], note: `nothing in the SRD pack matches '${q}'` } };
    return {
      json: {
        query: q,
        total: hits.length,
        results: hits.slice(0, PAGE).map(({ type, name, brief }) => ({ type, name, brief })),
        note: "for a full entry, call again with the same query and detail set to a name",
      },
    };
  },
};

/** The SRD reference toolset. */
export function buildRulesTools(): Map<string, Tool> {
  return new Map([[rulesLookup.spec.name, rulesLookup]]);
}
