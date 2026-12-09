import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { nextCampaignName, pickCampaign } from "../src/cli/campaign-picker.js";
import type { CampaignStore } from "../src/store/campaign-store.js";

/** A store stub that only implements list() — all the picker needs. */
function storeWith(names: string[]): CampaignStore {
  return {
    list: async () => names,
    load: async () => {
      throw new Error("not used");
    },
    save: async () => "not used",
    commitTurn: async (_state, _turn) => {},
    memoryIndex: () => { throw new Error("unused"); },
    probe: async () => ({ ok: true, detail: "unused" }),
  };
}

function io() {
  const input = new PassThrough();
  const output = new PassThrough();
  const written: string[] = [];
  output.on("data", (c) => written.push(String(c)));
  return { input, output, written };
}

/** Let the picker print its list and attach readline before feeding input. */
const settled = () => new Promise<void>((r) => setImmediate(r));

describe("pickCampaign", () => {
  it("lists campaigns numbered and returns the chosen name", async () => {
    const { input, output, written } = io();
    const pending = pickCampaign(storeWith(["alpha", "beta"]), input, output);
    await settled();
    input.write("2\n");
    expect(await pending).toBe("beta");
    const text = written.join("");
    expect(text).toContain("1. alpha");
    expect(text).toContain("2. beta");
    expect(text).toContain("0. start a new campaign");
  });

  it("returns null when there is nothing to resume", async () => {
    const { input, output, written } = io();
    const pending = pickCampaign(storeWith([]), input, output);
    input.write("1\n"); // ignored — picker already decided
    expect(await pending).toBeNull();
    expect(written.join("")).toContain("no saved campaigns");
  });

  it("treats 0 or invalid input as start-new", async () => {
    const a = io();
    const pa = pickCampaign(storeWith(["alpha"]), a.input, a.output);
    await settled();
    a.input.write("0\n");
    expect(await pa).toBeNull();

    const b = io();
    const pb = pickCampaign(storeWith(["alpha"]), b.input, b.output);
    await settled();
    b.input.write("99\n");
    expect(await pb).toBeNull();
  });

  it("returns null when stdin closes without a choice", async () => {
    const { input, output } = io();
    const pending = pickCampaign(storeWith(["alpha"]), input, output);
    await settled();
    input.end();
    expect(await pending).toBeNull();
  });
});

describe("nextCampaignName", () => {
  it("uses the base name when free", async () => {
    expect(await nextCampaignName(storeWith([]))).toBe("campaign");
  });

  it("number-skips past existing saves", async () => {
    expect(await nextCampaignName(storeWith(["campaign", "campaign-2"]))).toBe("campaign-3");
  });
});
