import { conditions, magicItems, monsters, spells, weapons } from "../src/content/srd.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";
const t = buildTools() as any;
const s = newState("t");
const all = [...(await conditions()).map((c: any) => ({ type: "condition", name: c.name, full: c })),
  ...(await monsters()).map((m: any) => ({ type: "monster", name: m.name, full: m })),
  ...(await weapons()).map((w: any) => ({ type: "weapon", name: w.name, full: w })),
  ...(await spells()).map((x: any) => ({ type: "spell", name: x.name, full: x })),
  ...(await magicItems()).map((i: any) => ({ type: "magic item", name: i.name, full: i }))];
for (const q of ["fireball", "prone", "goblin", "attack", "charm"]) {
  const hits = all.filter((h: any) => h.name.toLowerCase().includes(q) || JSON.stringify(h.full).toLowerCase().includes(q));
  const r = await t.get("rules_lookup").run({ query: q }, { state: s });
  const indexChars = JSON.stringify(r.json).length;
  const beforeChars = hits.reduce((n: number, h: any) => n + JSON.stringify(h.full).length, 0);
  console.log(q.padEnd(9), "hits", String(hits.length).padStart(3), "index", String(indexChars).padStart(5), "all full entries", String(beforeChars).padStart(6));
}
