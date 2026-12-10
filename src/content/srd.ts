/**
 * SRD content pack loader. Reads the JSON data files once and caches them.
 * WARDEN_CONTENT_DIR overrides the default pack location; the config file's
 * contentDir is a quieter default.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { userPref } from "../config.js";

export interface MonsterAttack {
  name: string;
  toHit: number;
  damage: { dice: string; mod: number };
  type: string;
  range: "melee" | "ranged";
}

export interface Monster {
  id: string;
  name: string;
  ac: number;
  hp: { average: number; hitDice: string };
  speed: number;
  abilities: { str: number; dex: number; con: number; int: number; wis: number; cha: number };
  cr: string;
  attacks: MonsterAttack[];
  traits: string[];
  description: string;
}

export interface Condition {
  id: string;
  name: string;
  text: string;
}

export interface Weapon {
  id: string;
  name: string;
  damage: string;
  type: string;
  range: "melee" | "ranged";
  properties: string[];
}

export interface Spell {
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
  higherLevel?: string;
}

export interface MagicItem {
  id: string;
  name: string;
  type: string;
  rarity: string;
  requiresAttunement: string;
  description: string;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function packDir(): string {
  // userPref owns the precedence (environment, then the config file, with an
  // empty variable counting as unset); the in-repo default is the last resort.
  return userPref("contentDir", "WARDEN_CONTENT_DIR") ?? path.join(ROOT, "content", "srd");
}

async function loadPack<T>(file: string, key: string): Promise<T[]> {
  const raw = JSON.parse(await readFile(path.join(packDir(), file), "utf8")) as Record<string, T[]>;
  return raw[key] ?? [];
}

let monstersP: Promise<Monster[]> | undefined;
let conditionsP: Promise<Condition[]> | undefined;
let weaponsP: Promise<Weapon[]> | undefined;
let spellsP: Promise<Spell[]> | undefined;
let magicItemsP: Promise<MagicItem[]> | undefined;

/** The punch/kick/head-butt attack every character is proficient with. */
const UNARMED_STRIKE: Weapon = {
  id: "unarmed-strike",
  name: "unarmed strike",
  damage: "1",
  type: "bludgeoning",
  range: "melee",
  properties: [],
};

export function monsters(): Promise<Monster[]> {
  return (monstersP ??= loadPack<Monster>("monsters.json", "monsters"));
}
export function conditions(): Promise<Condition[]> {
  return (conditionsP ??= loadPack<Condition>("conditions.json", "conditions"));
}
export function weapons(): Promise<Weapon[]> {
  // Unarmed strike is an SRD rule, not an equipment entry, so it rides along
  // with the ingested table instead of living in weapons.json: "On a hit, an
  // unarmed strike deals bludgeoning damage equal to 1 + your Strength
  // modifier. You are proficient with your unarmed strikes." (SRD 5.1).
  // Without it the attack tool rejects a punch as an unknown weapon and the
  // model improvises the nearest bludgeoning weapon.
  return (weaponsP ??= loadPack<Weapon>("weapons.json", "weapons").then((list) => [...list, UNARMED_STRIKE]));
}
export function spells(): Promise<Spell[]> {
  return (spellsP ??= loadPack<Spell>("spells.json", "spells"));
}
export function magicItems(): Promise<MagicItem[]> {
  return (magicItemsP ??= loadPack<MagicItem>("magic-items.json", "magic-items"));
}

export async function findMonster(query: string): Promise<Monster | undefined> {
  const q = query.trim().toLowerCase().replace(/\s+/g, "-");
  const list = await monsters();
  return list.find((m) => m.id === q) ?? list.find((m) => m.name.toLowerCase() === query.trim().toLowerCase());
}

export async function findSpell(query: string): Promise<Spell | undefined> {
  const q = query.trim().toLowerCase();
  const list = await spells();
  return (
    list.find((s) => s.id === q) ??
    list.find((s) => s.name.toLowerCase() === q) ??
    // one unambiguous prefix hit ("fire bolt" for "fire-bolt" already covered;
    // this catches a shortened name like "cure wound")
    (list.filter((s) => s.name.toLowerCase().startsWith(q) || s.id.startsWith(q)).length === 1
      ? list.find((s) => s.name.toLowerCase().startsWith(q) || s.id.startsWith(q))
      : undefined)
  );
}

export async function findWeapon(query: string): Promise<Weapon | undefined> {
  const q = query.trim().toLowerCase();
  const list = await weapons();
  return list.find((w) => w.id === q) ?? list.find((w) => w.name.toLowerCase() === q);
}


