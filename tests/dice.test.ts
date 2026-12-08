import { describe, expect, it } from "vitest";
import { makeSeededRng, parseExpression, rollExpression } from "../src/engine/dice.js";

describe("parseExpression", () => {
  it("parses basic dice", () => {
    const terms = parseExpression("1d20+3");
    expect(terms).toHaveLength(2);
    expect(terms[0]).toEqual({ kind: "dice", sign: 1, count: 1, sides: 20 });
    expect(terms[1]).toEqual({ kind: "flat", sign: 1, value: 3 });
  });

  it("defaults count to 1 and handles negative modifiers", () => {
    const terms = parseExpression("d6-2");
    expect(terms[0]).toEqual({ kind: "dice", sign: 1, count: 1, sides: 6 });
    expect(terms[1]).toEqual({ kind: "flat", sign: -1, value: 2 });
  });

  it("parses keep-highest and multi-term sums", () => {
    const terms = parseExpression("4d6kh3+1d4-1");
    expect(terms[0]).toEqual({
      kind: "dice",
      sign: 1,
      count: 4,
      sides: 6,
      keep: { n: 3, highest: true },
    });
    expect(terms).toHaveLength(3);
  });

  it("rejects garbage", () => {
    expect(() => parseExpression("1d20+banana")).toThrow();
    expect(() => parseExpression("")).toThrow();
    expect(() => parseExpression("3d6kh9")).toThrow(); // keep more than rolled
    expect(() => parseExpression("1d1")).toThrow(); // sides >= 2
  });
});

describe("rollExpression", () => {
  it("produces in-range totals deterministically for a seed", () => {
    const rng = makeSeededRng(42);
    const a = rollExpression("1d20+5", rng);
    const b = rollExpression("1d20+5", makeSeededRng(42));
    expect(a.total).toBe(b.total);
    expect(a.total).toBeGreaterThanOrEqual(6);
    expect(a.total).toBeLessThanOrEqual(25);
    expect(a.dice).toHaveLength(1);
  });

  it("keeps highest and drops the rest", () => {
    const roll = rollExpression("4d6kh3", makeSeededRng(7));
    expect(roll.dice).toHaveLength(3);
    expect(roll.dropped).toHaveLength(1);
    expect(roll.total).toBe(roll.dice.reduce((s, d) => s + d, 0) + roll.modifier);
  });

  it("handles negative dice terms", () => {
    const roll = rollExpression("2d6-1d4", makeSeededRng(3));
    expect(roll.total).toBe(roll.dice.reduce((s, d) => s + d, 0) + roll.modifier);
  });
});
