/**
 * The websocket wire contract between the gateway and any browser client.
 * One file so both sides agree on the vocabulary; the gateway never
 * ad-libs message shapes and the client never guesses at them.
 */
import type { GameEventMap, GameEventType } from "../events/bus.js";

/** A forwarded engine event — `event` and `data` always agree (discriminated). */
export type EventEnvelope = {
  [K in GameEventType]: { type: "event"; event: K; data: GameEventMap[K] };
}[GameEventType];

/** Everything the server may send to a connected client. */
export type ServerMessage =
  /** Greeting on connect: saved campaign names, the scenarios a new
   * campaign may attach, plus a CLI-provided default. */
  | {
      type: "hello";
      campaigns: string[];
      scenarios: { id: string; title: string }[];
      hint?: string;
    }
  /** Session snapshot: after open, after each committed turn, after /save. */
  | { type: "session"; campaign: string; turn: number; status: string | null; notices: string[] }
  /** A forwarded engine event, exactly as the bus saw it. */
  | EventEnvelope
  /** Response to a command or command-like request (/save, /facts, …). */
  | { type: "info"; lines: string[] }
  /** The campaign was written to disk. */
  | { type: "saved"; path: string }
  /** The session this socket was watching is gone (idle eviction, shutdown).
   * The client returns to the campaign picker; reopening reloads from the store. */
  | { type: "closed"; reason: string }
  /** Something failed; the session (if any) is still alive. */
  | { type: "error"; message: string };

/** Everything a client may send to the gateway. */
export type ClientMessage =
  /**
   * Start or resume a session. No name: the server default, else a fresh one.
   * The scenario (by id, from hello) attaches to the campaign being started —
   * a resumed campaign keeps the scenario it saved with.
   */
  | { type: "open"; name?: string; scenario?: string }
  /** One player line: free text to the Warden, or a /command. */
  | { type: "input"; text: string };
