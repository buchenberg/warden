/**
 * Session bootstrap: the one place a session is assembled — campaign
 * resolution (resume / named / fresh), scenario attachment, and LLM
 * construction. The REPL and the TUI are pure consumers of the result;
 * neither carries its own startup logic, so they cannot drift.
 */
import type { CampaignState } from "../store/state.js";
import { newState } from "../store/state.js";
import { CampaignNotFoundError } from "../store/errors.js";
import type { CampaignStore } from "../store/campaign-store.js";
import { nextCampaignName, pickCampaign } from "./campaign-picker.js";
import { HttpLlm, MockLlm, resolveConfig, type Llm } from "../agent/llm.js";
import { resolveEmbedder, type Embedder } from "../agent/embeddings.js";
import { resolveEndpoint } from "../agent/endpoint.js";

export interface SessionOptions {
  campaign?: string | undefined;
  scenario?: string | undefined;
  mockScript?: string | undefined;
  /** Scripted bookkeeper replies for offline split-mode runs (--mock only). */
  mockBookkeeperScript?: string | undefined;
  resume?: boolean | undefined;
}

export interface BootstrappedSession {
  /** Semantic fact recall when an embedding model is configured; null keeps the keyword rule. */
  embedder: Embedder | null;
  state: CampaignState;
  llm: Llm;
  /**
   * The bookkeeper model, when one is configured (or scripted for --mock).
   * Non-null is what turns the split on: surfaces pass it to the pipeline
   * and flag the turn context accordingly. Null = unified mode.
   */
  bookkeeper: Llm | null;
  /** The resolved bookkeeper model name, for the startup notice. */
  bookkeeperModel: string | null;
  /** Startup messages the surface should show the player. */
  notices: string[];
}

export async function bootstrapSession(opts: SessionOptions, store: CampaignStore): Promise<BootstrappedSession> {
  const notices: string[] = [];
  let state: CampaignState;

  if (opts.resume) {
    const picked = await pickCampaign(store);
    if (picked) {
      state = await store.load(picked);
      notices.push(`resumed '${state.campaignName}' (turn ${state.turn})`);
    } else {
      state = newState(await nextCampaignName(store));
      notices.push(`new campaign '${state.campaignName}'`);
    }
  } else if (opts.campaign) {
    try {
      state = await store.load(opts.campaign);
    } catch (err) {
      // Only a genuinely missing save may become a fresh campaign; a
      // corrupt/unreadable save aborts rather than being overwritten.
      if (!(err instanceof CampaignNotFoundError)) throw err;
      state = newState(opts.campaign);
      notices.push(`no save '${opts.campaign}' — starting a fresh campaign`);
    }
  } else {
    state = newState(await nextCampaignName(store));
    notices.push(`new campaign '${state.campaignName}'`);
  }

  if (opts.scenario) {
    const { loadScenario } = await import("../content/scenario.js");
    const scenario = await loadScenario(opts.scenario);
    if (state.scenarioId !== scenario.id) {
      state.scenarioId = scenario.id;
      state.act = 1;
      notices.push(`scenario: ${scenario.title} — ${scenario.premise.trim()}`);
    }
  }

  const llm: Llm = opts.mockScript
    ? new MockLlm(JSON.parse(opts.mockScript))
    : new HttpLlm(resolveConfig());

  // A scripted mock session must not reach out to a real embedding endpoint
  // just because the user's config names one.
  const embedder = opts.mockScript ? null : resolveEmbedder();
  if (embedder) notices.push(`fact recall: semantic, via ${embedder.model}`);

  // Every real session has the bookkeeper split — its section is required in
  // the config file. A scripted --mock session may supply a scripted
  // bookkeeper instead, because it must not reach a real endpoint.
  let bookkeeper: Llm | null = null;
  let bookkeeperModel: string | null = null;
  if (opts.mockScript) {
    if (opts.mockBookkeeperScript) {
      bookkeeper = new MockLlm(JSON.parse(opts.mockBookkeeperScript));
      bookkeeperModel = "scripted mock";
    }
  } else {
    const cfg = resolveEndpoint("bookkeeper");
    bookkeeper = new HttpLlm(cfg);
    bookkeeperModel = cfg.model;
  }
  if (bookkeeper) {
    notices.push(`bookkeeper split active (${bookkeeperModel}) — a second model keeps the campaign ledger`);
  }

  return { state, llm, embedder, bookkeeper, bookkeeperModel, notices };
}
