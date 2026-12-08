import { describe, expect, it } from "vitest";
import { mapMonster, mapSpell, mapMagicItem } from "../scripts/ingest-open5e.js";

const o5eGoblin = {
  slug: "goblin",
  name: "Goblin",
  size: "Small",
  type: "humanoid",
  subtype: "goblinoid",
  alignment: "neutral evil",
  armor_class: 15,
  hit_points: 7,
  hit_dice: "2d6",
  speed: { walk: 30 },
  strength: 8,
  dexterity: 14,
  constitution: 10,
  intelligence: 10,
  wisdom: 8,
  charisma: 8,
  cr: "1/4",
  skills: "Stealth +6",
  senses: "darkvision 60 ft., passive Perception 9",
  languages: "Common, Goblin",
  special_abilities: [
    { name: "Nimble Escape", desc: "The goblin can take the Disengage or Hide action as a bonus action on each of its turns." },
  ],
  actions: [
    {
      name: "Scimitar",
      desc: "Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 5 (1d6 + 2) slashing damage.",
      attack_bonus: 4,
      damage_dice: "1d6",
      damage_bonus: 2,
    },
    {
      name: "Shortbow",
      desc: "Ranged Weapon Attack: +4 to hit, range 80/320 ft., one target. Hit: 5 (1d6 + 2) piercing damage.",
      attack_bonus: 4,
      damage_dice: "1d6",
      damage_bonus: 2,
    },
    { name: "Multiattack", desc: "The goblin makes two attacks." },
  ],
};

describe("open5e ingestion mappers", () => {
  it("maps a monster with attacks, traits, and senses", () => {
    const m = mapMonster(o5eGoblin);
    expect(m.id).toBe("goblin");
    expect(m.ac).toBe(15);
    expect(m.hp).toEqual({ average: 7, hitDice: "2d6" });
    expect(m.attacks).toHaveLength(2);
    expect(m.attacks[0]).toEqual({
      name: "scimitar",
      toHit: 4,
      damage: { dice: "1d6", mod: 2 },
      type: "slashing",
      range: "melee",
    });
    expect(m.attacks[1]?.range).toBe("ranged");
    expect(m.traits.some((t) => t.startsWith("Nimble Escape"))).toBe(true);
    expect(m.traits.some((t) => t.includes("darkvision"))).toBe(true);
    expect(m.description).toBe("Small humanoid (goblinoid), neutral evil.");
    // multiattack never becomes an attack entry
    expect(m.attacks.every((a) => a.toHit !== undefined)).toBe(true);
  });

  it("handles monsters without attack-shaped actions", () => {
    const m = mapMonster({
      ...o5eGoblin,
      slug: "harmless",
      actions: [{ name: "Acid Splash", desc: "Recharge 5-6. Burst of acid, 2d6 damage." }],
    });
    expect(m.attacks).toHaveLength(0);
  });

  it("maps spells and magic items", () => {
    const s = mapSpell({
      slug: "fireball",
      name: "Fireball",
      level: "3rd-level",
      school: "evocation",
      casting_time: "1 action",
      range: "150 feet",
      components: "V, S, M",
      duration: "Instantaneous",
      concentration: false,
      dnd_class: "Sorcerer, Wizard",
      desc: "A bright streak flashes and blossoms into a sphere of flame.",
      higher_level: "The damage increases by 1d6 for each slot level above 3rd.",
    });
    expect(s.id).toBe("fireball");
    expect(s.concentration).toBe(false);
    expect(s.higherLevel).toContain("1d6");

    const i = mapMagicItem({
      slug: "bag-of-holding",
      name: "Bag of Holding",
      type: "wondrous item",
      rarity: "rare",
      requires_attunement: "",
      desc: "This bag has an interior space considerably larger than its outside dimensions.",
    });
    expect(i.id).toBe("bag-of-holding");
    expect(i.requiresAttunement).toBe("no");
  });
});
