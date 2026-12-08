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
  /** A player turn is starting: input accepted, context assembling. */
  "turn:started": { turn: number; input: string };
  /** Dice hit the table — the only source of numbers. */
  "dice:rolled": DiceLogEntry;
  /** A tool finished with its serialized result JSON. */
  "tool:result": { name: string; args: string; result: string };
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
