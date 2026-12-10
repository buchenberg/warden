/**
 * The game event bus: the engine's only channel to the outside world. The
 * engine (tools, pipeline) emits domain events here; interfaces (REPL, TUI,
 * future web/Discord frontends) subscribe. The engine never knows who is
 * listening — subscriptions live entirely on the consumer side.
 */
import { EventEmitter } from "node:events";
import type { DiceLogEntry } from "../store/state.js";

/** The event vocabulary. Discriminated by `type`. */
export interface GameEventMap {
  /** The Warden asked the player a question; `choices` are the offered
   * buttons (empty means an open question). The player's answer arrives as
   * the next turn's input — the question itself never blocks the loop. */
  "question:posed": { question: string; choices: string[] };
  /** The Warden posed a step-by-step wizard: one question per step, each
   * with its own choices (empty means open) and `multi` allowing several.
   * The player's answers arrive together as the next turn's input — one
   * "<question> — <answer>" line per step, in step order. */
  "questions:posed": {
    steps: { question: string; choices: string[]; multi: boolean }[];
  };
  /** A player turn is starting: input accepted, context assembling. */
  "turn:started": { turn: number; input: string };
  /** Dice hit the table — the only source of numbers. */
  "dice:rolled": DiceLogEntry;
  /** A tool finished with its serialized result JSON. `by` names the actor:
   * the narrating Warden, or the bookkeeper that applied the call afterwards. */
  "tool:result": { name: string; args: string; result: string; by?: "warden" | "bookkeeper" };
  /** The party entered a keyed location; firstVisit marks a fog-of-war reveal. */
  "location:entered": { id: string; name: string; firstVisit: boolean };
  /** A keyed location changed: fire, collapse, looting — durable mutations. */
  "location:updated": { id: string; name: string };
  /** An entity moved to another location on the scenario map. */
  "entity:moved": { id: string; name: string; to: string };
  /** The Warden's finished narration for the turn. */
  narration: { turn: number; text: string };
  /** The turn is recorded and durable; safe to render final status. */
  "turn:committed": { turn: number; narration: string; toolCalls: number };
  /** The rolling summary was regenerated. */
  "summary:updated": { summary: string };
}

export type GameEventType = keyof GameEventMap;

export class EventBus {
  private emitter = new EventEmitter();

  constructor() {
    // Frontends subscribe several handlers; this is not a leak situation.
    this.emitter.setMaxListeners(50);
  }

  /** Subscribe to one event type; returns an unsubscribe function. */
  on<K extends GameEventType>(type: K, handler: (event: GameEventMap[K]) => void): () => void {
    this.emitter.on(type, handler as (event: unknown) => void);
    return () => this.emitter.off(type, handler as (event: unknown) => void);
  }

  /** Subscribe to every event — for transports, debug logs, TUI rerenders. */
  onAny(handler: (type: GameEventType, event: GameEventMap[GameEventType]) => void): () => void {
    const wrapped: (type: GameEventType, event: GameEventMap[GameEventType]) => void = (type, event) =>
      handler(type, event);
    this.anyHandlers.add(wrapped);
    return () => this.anyHandlers.delete(wrapped);
  }

  private anyHandlers = new Set<(type: GameEventType, event: GameEventMap[GameEventType]) => void>();

  /** Emit an event to all subscribers. Engine-side only. */
  emit<K extends GameEventType>(type: K, event: GameEventMap[K]): void {
    for (const h of this.anyHandlers) h(type, event);
    this.emitter.emit(type, event);
  }
}

/**
 * The bus every surface plays on: a question posed mid-turn (the
 * ask_player tool fires while the Warden is still working) is held back
 * until the turn commits — so the player always reads the full narration
 * first and the question dialog appears only at the end of the turn.
 * Held questions die when the next turn starts: an unanswered question
 * from a failed turn was bypassed, not pending.
 */
export class DeferredQuestionBus extends EventBus {
  private held: { type: GameEventType; event: GameEventMap[GameEventType] }[] = [];

  override emit<K extends GameEventType>(type: K, event: GameEventMap[K]): void {
    if (type === "question:posed" || type === "questions:posed") {
      this.held.push({ type, event });
      return;
    }
    super.emit(type, event);
    if (type === "turn:committed") {
      const held = this.held;
      this.held = [];
      for (const h of held) super.emit(h.type, h.event);
    } else if (type === "turn:started") {
      this.held = [];
    }
  }
}
