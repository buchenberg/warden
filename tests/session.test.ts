import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bootstrapSession } from "../src/cli/session.js";
import { characterStatusParts, statusLine } from "../src/cli/status.js";
import { findEntity, slugify } from "../src/store/lookup.js";
import { saveDir } from "../src/store/paths.js";
import { SqliteStore } from "../src/store/sqlite-store.js";
import { CampaignNotFoundError } from "../src/store/errors.js";
import { newState, recordTurn } from "../src/store/state.js";
import { createSheet } from "../src/engine/character.js";
import { MockLlm } from "../src/agent/llm.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "warden-session-"));
  process.env.WARDEN_SAVES_DIR = dir;
});

afterEach(() => {
  delete process.env.WARDEN_SAVES_DIR;
});

describe("shared lookup (slugify + findEntity)", () => {
  it("slugs names the same way everywhere", () => {
    expect(slugify("Goblin One")).toBe("goblin-one");
    expect(slugify("  Old  Marn ")).toBe("old-marn");
    expect(slugify("--weird--")).toBe("weird");
  });

  it("resolves the character, slug ids, and display names identically", () => {
    const state = newState("lookup");
    state.character = createSheet({ name: "Kael", class: "fighter", abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 } });
    state.entities["goblin-one"] = { id: "goblin-one", name: "Snagrat", kind: "creature", description: "scout", notes: {} };
    expect(findEntity(state, "Kael").sheet?.name).toBe("Kael");
    expect(findEntity(state, "kael").sheet?.name).toBe("Kael");
    expect(findEntity(state, "goblin one").entity?.name).toBe("Snagrat");
    expect(findEntity(state, "Snagrat").entity?.id).toBe("goblin-one");
    expect(findEntity(state, "nobody")).toEqual({});
  });
});

describe("shared status formatting", () => {
  it("characterStatusParts lists vitals, inventory, conditions in order", () => {
    const c = createSheet({ name: "Kael", class: "fighter", abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 } });
    c.inventory.push({ name: "rope", qty: 1 });
    c.conditions.push("prone");
    expect(characterStatusParts(c)).toEqual([
      "Kael (fighter 1)",
      "HP 11/11",
      "AC 12",
      "0 gp",
      "1× rope",
      "prone",
    ]);
  });

  it("statusLine adds encounter round and scenario act", () => {
    const state = newState("status");
    state.character = createSheet({ name: "Kael", class: "fighter", abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 } });
    expect(statusLine(state)).toMatch(/Kael \(fighter 1\)/);
    state.encounter = { round: 3, order: [], activeIndex: 0, deathSaves: {} };
    expect(statusLine(state)).toMatch(/round 3/);
    state.scenarioId = "hollow-bounty";
    expect(statusLine(state)).toMatch(/act 1/);
    expect(statusLine({ ...state, character: null })).toBeNull();
  });
});

describe("bootstrapSession", () => {
  it("starts a named campaign fresh when no save exists, with a notice", async () => {
    const { state, llm, notices } = await bootstrapSession(
      { campaign: "fresh", mockScript: "[]" },
      new SqliteStore(),
    );
    expect(state.campaignName).toBe("fresh");
    expect(llm).toBeInstanceOf(MockLlm);
    expect(notices).toEqual([`no save 'fresh' — starting a fresh campaign`]);
  });

  it("resumes an existing campaign without a notice about freshness", async () => {
    const existing = newState("played");
    recordTurn(existing, "hi", "hello", []);
    await new SqliteStore().save(existing);
    const { state, notices } = await bootstrapSession(
      { campaign: "played", mockScript: "[]" },
      new SqliteStore(),
    );
    expect(state.turn).toBe(2);
    expect(state.transcript).toHaveLength(1);
    expect(notices).toEqual([]);
  });

  it("propagates corrupt-save errors instead of starting fresh", async () => {
    await writeFile(path.join(dir, "broken.db"), "this is not a sqlite file");
    await expect(
      bootstrapSession({ campaign: "broken", mockScript: "[]" }, new SqliteStore()),
    ).rejects.toThrow(/unreadable/);
  });

  it("auto-names new campaigns without colliding with saves", async () => {
    const existing = newState("campaign");
    await new SqliteStore().save(existing);
    const { state, notices } = await bootstrapSession({ mockScript: "[]" }, new SqliteStore());
    expect(state.campaignName).not.toBe("campaign");
    expect(notices[0]).toMatch(new RegExp(`^new campaign '${state.campaignName}'$`));
  });
});

describe("save paths", () => {
  it("saveDir honors WARDEN_SAVES_DIR", () => {
    expect(saveDir()).toBe(dir);
    process.env.WARDEN_SAVES_DIR = "/tmp/elsewhere";
    expect(saveDir()).toBe("/tmp/elsewhere");
    delete process.env.WARDEN_SAVES_DIR;
  });

  it("a missing save is typed as CampaignNotFoundError through the store", async () => {
    await expect(new SqliteStore().load("ghost")).rejects.toBeInstanceOf(CampaignNotFoundError);
  });
});
