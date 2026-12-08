/**
 * Dice engine: parses and rolls dice expressions. This is the only source of
 * randomness in warden — the Warden narrates results, it never invents them.
 */

export interface RollBreakdown {
  expression: string;
  dice: number[]; // individual die results kept, after kh/kl filtering
  dropped: number[]; // die results dropped by kh/kl
  modifier: number; // flat +/- modifier
  total: number;
}

/** A seeded RNG source (Math.random-compatible); injectable for tests. */
export type Rng = () => number;

export function makeSeededRng(seed: number): Rng {
  // mulberry32 — small, deterministic, good enough for dice.
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TERM = /^(?<count>\d*)d(?<sides>\d+)(?<keep>(?:kh|kl)\d+)?$/;

/**
 * Parse a sum of dice terms and modifiers, e.g. "1d20+3", "2d6",
 * "4d6kh3+1", "1d20-2+1d4". Whitespace is ignored.
 */
export function parseExpression(expr: string): ParsedTerm[] {
  const cleaned = expr.replace(/\s+/g, "").toLowerCase();
  if (cleaned === "" || cleaned === "-" || cleaned === "+") {
    throw new Error(`empty dice expression`);
  }
  // Normalize: allow leading sign on first term.
  const parts = cleaned.match(/[+-]?[^+-]+/g);
  if (!parts || parts.join("") !== cleaned) {
    throw new Error(`malformed dice expression: ${expr}`);
  }
  return parts.map((part) => {
    const sign = part.startsWith("-") ? -1 : 1;
    const body = part.replace(/^[+-]/, "");
    const m = TERM.exec(body);
    const g = m?.groups;
    if (g) {
      const count = !g.count ? 1 : parseInt(g.count, 10);
      const sides = g.sides ? parseInt(g.sides, 10) : NaN;
      if (count < 1 || count > 100) throw new Error(`die count out of range in: ${part}`);
      if (!Number.isFinite(sides) || sides < 2 || sides > 1000) {
        throw new Error(`die sides out of range in: ${part}`);
      }
      let keep: { n: number; highest: boolean } | undefined;
      if (g.keep) {
        const n = parseInt(g.keep.replace(/[a-z]/g, ""), 10);
        if (n < 1 || n > count) throw new Error(`keep count out of range in: ${part}`);
        keep = { n, highest: g.keep.startsWith("kh") };
      }
      return keep
        ? { kind: "dice" as const, sign, count, sides, keep }
        : { kind: "dice" as const, sign, count, sides };
    }
    const flat = parseInt(body, 10);
    if (Number.isNaN(flat)) throw new Error(`unparseable term: ${part}`);
    return { kind: "flat" as const, sign, value: flat };
  });
}

export type ParsedTerm =
  | { kind: "flat"; sign: 1 | -1; value: number }
  | { kind: "dice"; sign: 1 | -1; count: number; sides: number; keep?: { n: number; highest: boolean } };

/** Roll a parsed expression, returning a full breakdown. */
export function rollParsed(terms: ParsedTerm[], rng: Rng = Math.random): RollBreakdown {
  let total = 0;
  const dice: number[] = [];
  const dropped: number[] = [];
  let modifier = 0;
  for (const term of terms) {
    if (term.kind === "flat") {
      modifier += term.sign * term.value;
      total += term.sign * term.value;
      continue;
    }
    const results = Array.from({ length: term.count }, () => 1 + Math.floor(rng() * term.sides));
    let kept = results;
    if (term.keep) {
      const sorted = [...results].sort((a, b) => (term.keep!.highest ? b - a : a - b));
      kept = sorted.slice(0, term.keep.n);
      dropped.push(...sorted.slice(term.keep.n));
    }
    for (const d of kept) {
      const signed = term.sign * d;
      dice.push(signed);
      total += signed;
    }
  }
  const expression = terms
    .map((t) =>
      t.kind === "flat"
        ? `${t.sign < 0 ? "-" : "+"}${t.value}`
        : `${t.sign < 0 ? "-" : "+"}${t.count}d${t.sides}${t.keep ? `${t.keep.highest ? "kh" : "kl"}${t.keep.n}` : ""}`,
    )
    .join("")
    .replace(/^([+-])/, (s) => (s === "-" ? "-" : ""));
  return { expression, dice, dropped, modifier, total };
}

/** Parse and roll in one step. */
export function rollExpression(expr: string, rng: Rng = Math.random): RollBreakdown {
  return rollParsed(parseExpression(expr), rng);
}
