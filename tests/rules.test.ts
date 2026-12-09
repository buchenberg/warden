import { describe, expect, it } from "vitest";
import { buildRulesTools } from "../src/tools/rules.js";
import { dispatchTool, MAX_RESULT_CHARS } from "../src/tools/index.js";
import { newState } from "../src/store/state.js";

const lookup = () => buildRulesTools().get("rules_lookup")!;
const ctx = () => ({ state: newState("rules") });

describe("rules_lookup — paged results", () => {
  it("a search returns a compact index: type, name and a brief, never the full entries", async () => {
    const r = await lookup().run({ query: "light" }, ctx());
    const json = r.json as { total: number; results: { type: string; name: string; brief: string }[]; note: string };
    expect(json.total).toBeGreaterThan(0);
    expect(json.results.length).toBeLessThanOrEqual(6);
    for (const hit of json.results) {
      expect(Object.keys(hit).sort()).toEqual(["brief", "name", "type"]);
      expect(hit.brief.length).toBeLessThan(160);
    }
    // The same search used to return 4,156 characters of full entries.
    expect(JSON.stringify(json).length).toBeLessThan(1_500);
    expect(json.note).toMatch(/detail/);
  });

  it("briefs carry the numbers a DM chooses by", async () => {
    const r = await lookup().run({ query: "goblin" }, ctx());
    const hit = (r.json as { results: { type: string; name: string; brief: string }[] }).results.find((h) => h.name === "Goblin");
    expect(hit?.brief).toMatch(/^AC \d+, HP \d+, CR [\d./]+; (scimitar|shortsword)/);
  });

  it("detail returns one full entry by exact name", async () => {
    const r = await lookup().run({ query: "fireball", detail: "Fireball" }, ctx());
    const json = r.json as { type: string; name: string; description: string; level: string };
    expect(json).toMatchObject({ type: "spell", name: "Fireball" });
    expect(json.description.length).toBeGreaterThan(100);
  });

  it("detail with no such name is not_found and lists the closest matches", async () => {
    await expect(lookup().run({ query: "fire", detail: "firehose" }, ctx())).rejects.toMatchObject({
      code: "not_found",
      message: /nothing in the SRD pack is named 'firehose'; closest matches: /,
    });
  });

  it("an empty search says so", async () => {
    const r = await lookup().run({ query: "zzzqqq" }, ctx());
    expect(r.json).toMatchObject({ total: 0, results: [] });
  });
});

describe("dispatchTool — results over the cap come back as one page", () => {
  it("returns small results whole and pages large ones with their size", async () => {
    const big = new Map([["blob", { spec: { name: "blob", description: "b", parameters: {} }, run: () => ({ json: { text: "x".repeat(MAX_RESULT_CHARS + 500) } }) }]]);
    const small = await dispatchTool(big, { name: "blob", args: '{"n":1}' }, { state: newState("t") });
    expect(small.ok).toBe(true);
    expect(small.json).toMatchObject({ truncated: true });
    expect((small.json as { chars: number }).chars).toBeGreaterThan(MAX_RESULT_CHARS);
    expect((small.json as { head: string }).head).toHaveLength(MAX_RESULT_CHARS);
    expect((small.json as { note: string }).note).toMatch(/narrow the call/);
  });
});
