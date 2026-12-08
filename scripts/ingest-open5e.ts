/**
 * Ingest SRD content from the open5e API (https://api.open5e.com, OGL) into
 * warden's content packs. Only the `wotc-srd` document is ingested.
 *
 *   pnpm ingest
 *
 * Generates: content/srd/monsters.json, spells.json, magic-items.json.
 * The generated packs carry the SRD attribution in content/srd/NOTICE.md.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "content", "srd");
const API = "https://api.open5e.com/v1";
const DOC = "wotc-srd";
const PAGE_LIMIT = 200;

interface Open5eList<T> {
  count: number;
  next: string | null;
  results: T[];
}

async function fetchAll<T>(endpoint: string): Promise<T[]> {
  const out: T[] = [];
  let url: string | null = `${API}/${endpoint}/?document__slug=${DOC}&limit=${PAGE_LIMIT}`;
  while (url) {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`open5e request failed (${res.status}): ${url}`);
    const page = (await res.json()) as Open5eList<T>;
    out.push(...page.results);
    url = page.next;
  }
  return out;
}

// ---------- open5e source shapes (only the fields we use) ----------

interface O5eAction {
  name: string;
  desc: string;
  attack_bonus?: number;
  damage_dice?: string;
  damage_bonus?: number;
}

interface O5eMonster {
  slug: string;
  name: string;
  size: string;
  type: string;
  subtype?: string;
  alignment?: string;
  armor_class: number;
  hit_points: number;
  hit_dice: string;
  speed: Record<string, number>;
  strength: number;
  dexterity: number;
  constitution: number;
  intelligence: number;
  wisdom: number;
  charisma: number;
  cr: number | string;
  challenge_rating?: string;
  skills?: string;
  senses?: string;
  languages?: string;
  special_abilities?: O5eAction[];
  actions?: O5eAction[];
}

interface O5eSpell {
  slug: string;
  name: string;
  level: string; // e.g. "1st-level"
  school: string;
  casting_time: string;
  range: string;
  components: string;
  duration: string;
  concentration?: boolean;
  dnd_class?: string;
  desc: string;
  higher_level?: string;
}

interface O5eMagicItem {
  slug: string;
  name: string;
  type?: string;
  rarity?: string;
  requires_attunement?: string;
  desc: string;
}

// ---------- warden target shapes (mirrors src/content/srd.ts) ----------

interface WardenAttack {
  name: string;
  toHit: number;
  damage: { dice: string; mod: number };
  type: string;
  range: "melee" | "ranged";
}

interface WardenMonster {
  id: string;
  name: string;
  ac: number;
  hp: { average: number; hitDice: string };
  speed: number;
  abilities: { str: number; dex: number; con: number; int: number; wis: number; cha: number };
  cr: string;
  attacks: WardenAttack[];
  traits: string[];
  description: string;
}

interface WardenSpell {
  id: string;
  name: string;
  level: string;
  school: string;
  castingTime: string;
  range: string;
  components: string;
  duration: string;
  concentration: boolean;
  classes: string;
  description: string;
  higherLevel?: string | undefined;
}

interface WardenMagicItem {
  id: string;
  name: string;
  type: string;
  rarity: string;
  requiresAttunement: string;
  description: string;
}

const DAMAGE_TYPE = /\b(slashing|piercing|bludgeoning|fire|cold|acid|lightning|thunder|poison|necrotic|radiant|force|psychic)\b/i;
const RANGED = /Ranged (?:Weapon|Spell) Attack/i;

function parseAttack(action: O5eAction): WardenAttack | null {
  if (typeof action.attack_bonus !== "number" || !action.damage_dice) return null;
  const desc = action.desc ?? "";
  const type = DAMAGE_TYPE.exec(desc)?.[1]?.toLowerCase() ?? "damage";
  return {
    name: action.name.toLowerCase(),
    toHit: action.attack_bonus,
    damage: { dice: action.damage_dice, mod: action.damage_bonus ?? 0 },
    type,
    range: RANGED.test(desc) ? "ranged" : "melee",
  };
}

function shorten(input: unknown, max = 220): string {
  // open5e desc fields are occasionally arrays or null — coerce safely.
  const text = Array.isArray(input) ? input.join(" ") : input;
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function mapMonster(m: O5eMonster): WardenMonster {
  const traits: string[] = [];
  for (const ab of m.special_abilities ?? []) {
    traits.push(shorten(`${ab.name}: ${ab.desc}`));
  }
  const attacks: WardenAttack[] = [];
  const extraActions: string[] = [];
  for (const a of m.actions ?? []) {
    const parsed = parseAttack(a);
    if (parsed) attacks.push(parsed);
    else if (a.name !== "Multiattack") extraActions.push(shorten(`${a.name}: ${a.desc}`, 160));
  }
  if (m.skills) traits.push(shorten(m.skills, 80));
  if (m.senses) traits.push(shorten(m.senses, 120));
  if (m.languages) traits.push(shorten(m.languages, 80));

  // `cr` is numeric in the API; the string form (1/4, 1/2, 2...) is canonical.
  const cr = m.challenge_rating ?? String(m.cr);

  return {
    id: m.slug,
    name: m.name,
    ac: m.armor_class,
    hp: { average: m.hit_points, hitDice: m.hit_dice },
    speed: m.speed.walk ?? 0,
    abilities: {
      str: m.strength,
      dex: m.dexterity,
      con: m.constitution,
      int: m.intelligence,
      wis: m.wisdom,
      cha: m.charisma,
    },
    cr,
    attacks,
    traits: [...traits, ...extraActions].slice(0, 12),
    description: `${m.size} ${m.type}${m.subtype ? ` (${m.subtype})` : ""}${m.alignment ? `, ${m.alignment.toLowerCase()}` : ""}.`,
  };
}

/**
 * Deviations between open5e's wotc-srd data and the official SRD 5.1 PDF,
 * corrected post-mapping. Verified against the reference text in
 * .agents/skills/srd-5e/ (downloaded from the official PDF).
 * Known deviation: open5e's wolf entry carries the Monster Manual wolf
 * (CR 1/4, Str 12, bite +4 2d4+2) — the SRD wolf is CR 1, Str 17.
 */
const PDF_CORRECTIONS: Record<string, Partial<WardenMonster>> = {
  wolf: {
    speed: 50,
    cr: "1",
    abilities: { str: 17, dex: 15, con: 15, int: 3, wis: 12, cha: 7 },
    attacks: [
      { name: "bite", toHit: 5, damage: { dice: "2d6", mod: 3 }, type: "piercing", range: "melee" },
    ],
    traits: [
      "Keen Hearing and Smell: advantage on Perception checks that rely on hearing or smell",
      "Pack Tactics: advantage if an ally is within 5 ft of the target",
      "Bite: DC 13 Str save or the target is knocked prone",
      "Skills Perception +3, Stealth +4",
    ],
  },
};

function applyCorrections(m: WardenMonster): WardenMonster {
  const patch = PDF_CORRECTIONS[m.id];
  return patch ? { ...m, ...patch } : m;
}

export function mapSpell(s: O5eSpell): WardenSpell {
  return {
    id: s.slug,
    name: s.name,
    level: s.level,
    school: s.school,
    castingTime: s.casting_time,
    range: s.range,
    components: s.components,
    duration: s.duration,
    concentration: !!s.concentration,
    classes: (s.dnd_class ?? "").trim(),
    description: shorten(s.desc, 900),
    higherLevel: s.higher_level ? shorten(s.higher_level || "", 300) : undefined,
  };
}

export function mapMagicItem(i: O5eMagicItem): WardenMagicItem {
  return {
    id: i.slug,
    name: i.name,
    type: i.type ?? "wondrous item",
    rarity: i.rarity ?? "varies",
    requiresAttunement: i.requires_attunement?.startsWith("by") ? i.requires_attunement : i.requires_attunement ? "yes" : "no",
    description: shorten(i.desc, 700),
  };
}

async function writePack(name: string, key: string, items: unknown[]): Promise<void> {
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, `${name}.json`);
  const body = JSON.stringify({ [key]: items }, null, 2) + "\n";
  await writeFile(file, body);
  console.log(`${file}: ${items.length} entries (${(body.length / 1024).toFixed(0)} KB)`);
}

export async function main(): Promise<void> {
  console.log(`ingesting document '${DOC}' from ${API} ...`);
  const [monsters, spells, items] = await Promise.all([
    fetchAll<O5eMonster>("monsters"),
    fetchAll<O5eSpell>("spells"),
    fetchAll<O5eMagicItem>("magicitems"),
  ]);
  if (monsters.length === 0 || spells.length === 0 || items.length === 0) {
    throw new Error("open5e returned empty results — aborting");
  }
  await writePack("monsters", "monsters", monsters.map(mapMonster).map(applyCorrections));
  await writePack("spells", "spells", spells.map(mapSpell));
  await writePack("magic-items", "magic-items", items.map(mapMagicItem));
  const withAttacks = monsters.filter((m) => (m.actions ?? []).some((a) => parseAttack(a))).length;
  console.log(`monsters with parseable attacks: ${withAttacks}/${monsters.length}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
