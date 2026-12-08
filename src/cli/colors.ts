/**
 * Minimal ANSI styling for the REPL. No dependency: colors are disabled when
 * stdout is not a TTY or NO_COLOR is set.
 */
function colorEnabled(): boolean {
  // Checked per call, not at import time, so embedding contexts and tests
  // that redirect stdout after import still behave correctly.
  return !!process.stdout.isTTY && !process.env.NO_COLOR;
}

export function paint(text: string, ...codes: number[]): string {
  if (!colorEnabled()) return text;
  const open = codes.map((c) => `\x1b[${c}m`).join("");
  return `${open}${text}\x1b[0m`;
}

/** Prompt for player input. */
export const prompt = (t: string) => paint(t, 1, 96); // bold cyan
/** The Warden's narration. */
export const warden = (t: string) => paint(t, 95); // magenta
/** Mechanical output: dice, stats. */
export const mechanic = (t: string) => paint(t, 2, 36); // dim cyan
/** System messages: help, saves. */
export const system = (t: string) => paint(t, 2); // dim
