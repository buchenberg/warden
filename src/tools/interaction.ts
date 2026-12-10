/**
 * The Warden's direct line to the player: ask_player. Everything else the
 * Warden says is narration the player reads; this tool is a question the
 * player answers — the interface renders it with the choices as buttons,
 * so a decision point becomes one click instead of retyping prose. The
 * player's answer arrives as the next turn's input, whatever it was: a
 * clicked choice is just pre-typed text, and freeform typing was always
 * possible. The tool returns immediately; asking never blocks the loop.
 *
 * Two forms:
 *  - a single question (question + optional choices), or
 *  - a step-by-step wizard (steps), for several related questions the
 *    player answers in sequence — a character interview, a ritual with
 *    numbered choices at each stage. The interface walks the player
 *    through one step at a time and composes the answers into one
 *    structured input: "<question> — <answer>" per line.
 */
import type { Tool } from "./index.js";
import { ToolError } from "./errors.js";

/** The hard cap on choices — a longer list is a menu, not a question. */
export const MAX_CHOICES = 5;
/** The hard cap on wizard steps — a longer list is a form, not an interview. */
export const MAX_STEPS = 5;

/** One wizard step: an open question, or multiple choice (multi = several). */
export interface AskStep {
  question: string;
  choices: string[];
  multi: boolean;
}

/**
 * The canonical answer format a wizard's completed steps are composed
 * into — one line per step, so the Warden reads a structured response
 * instead of guessing which answer belongs to which question.
 */
export function formatWizardAnswers(steps: AskStep[], answers: string[]): string {
  return steps.map((s, i) => `${s.question} — ${answers[i] ?? ""}`).join("\n");
}

/**
 * A typed answer that is all numbers picks from the step's choices
 * (1-based, comma-separated for several); anything else is freeform text.
 * Shared by the interfaces — a clicked button, a typed number, and typed
 * prose all become the same answer.
 */
export function resolveTypedAnswer(input: string, choices: string[], multi: boolean): string {
  if (!choices.length || !/^\d+(,\s*\d+)*$/.test(input)) return input;
  const picks = input
    .split(",")
    .map((n) => choices[Number(n.trim()) - 1])
    .filter((c): c is string => c !== undefined);
  return picks.length ? picks.join(multi ? "; " : ", ") : input;
}

function parseChoices(raw: unknown, where: string): string[] {
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > MAX_CHOICES) {
    throw new ToolError(
      `at most ${MAX_CHOICES} choices ${where} — pick the ones worth offering, the player can always type their own`,
      "invalid_args",
    );
  }
  return list.map((c) => String(c).trim()).filter((c) => c.length > 0);
}

function parseStep(raw: Record<string, unknown>): AskStep {
  const question = String(raw.question ?? "").trim();
  if (!question) {
    throw new ToolError("each step needs a question — the text the player answers", "invalid_args");
  }
  const choices = parseChoices(raw.choices, `on the step '${question}'`);
  return { question, choices, multi: raw.multi === true && choices.length > 0 };
}

export const askPlayer: Tool = {
  spec: {
    name: "ask_player",
    description:
      "Pose a question directly to the player. Single form: one question with up to 5 choices " +
      "(omit choices for an open question). Wizard form: pass steps — up to 5 questions the " +
      "player answers in sequence, each with its own optional choices (and multi: true to allow " +
      "several) — for related questions like a character interview. The interface shows the " +
      "question(s) with choices as buttons (the player may also type any freeform answer). " +
      "Call it, then end the turn — the player's next input is their answer: a single reply, " +
      "or for a wizard one '<question> — <answer>' line per step. Never answer for the player.",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "the single-form question itself, one or two sentences, spoken plainly",
        },
        choices: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_CHOICES,
          description:
            "up to 5 short options for the single form, each phrased as the player's declared " +
            "action (e.g. 'draw my blade', 'talk him down'); omit or leave empty for an open question",
        },
        steps: {
          type: "array",
          maxItems: MAX_STEPS,
          description:
            "wizard form: 1-5 questions asked in sequence, each {question, choices?, multi?}; " +
            "the player's answers come back as one '<question> — <answer>' line per step",
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "the step's question" },
              choices: {
                type: "array",
                items: { type: "string" },
                maxItems: MAX_CHOICES,
                description: "up to 5 options for this step; omit for an open answer",
              },
              multi: {
                type: "boolean",
                description: "true to let the player pick several of this step's choices",
              },
            },
            required: ["question"],
          },
        },
      },
      required: [],
    },
  },
  run(args, ctx) {
    const rawSteps = Array.isArray(args.steps) ? args.steps : null;

    // Wizard form: steps walk the player through several questions, and
    // the composed answers come back as one structured input.
    if (rawSteps) {
      if (rawSteps.length === 0) {
        throw new ToolError("steps must hold at least one question — or use question for a single one", "invalid_args");
      }
      if (rawSteps.length > MAX_STEPS) {
        throw new ToolError(
          `at most ${MAX_STEPS} steps — a longer list is a form to fill in, not an interview`,
          "invalid_args",
        );
      }
      const steps = rawSteps.map((s) => parseStep(s as Record<string, unknown>));
      ctx.events?.emit("questions:posed", { steps });
      return {
        json: {
          asked: true,
          steps,
          note:
            "the player walks the steps one at a time and their next input answers all of them — " +
            "one '<question> — <answer>' line per step. End the turn here; never answer for them",
        },
      };
    }

    // Single form: one question, optionally with clickable choices.
    const question = String(args.question ?? "").trim();
    if (!question) {
      throw new ToolError("ask_player needs a question — the text the player answers", "invalid_args");
    }
    const choices = parseChoices(args.choices, "— pick the ones worth offering, the player can always type their own");
    ctx.events?.emit("question:posed", { question, choices });
    return {
      json: {
        asked: true,
        question,
        choices,
        note:
          "the player sees the question and buttons now — end the turn here; their next input " +
          "(a clicked choice or typed text) is the answer, so never answer for them",
      },
    };
  },
};

export function buildInteractionTools(): Map<string, Tool> {
  return new Map([[askPlayer.spec.name, askPlayer]]);
}
