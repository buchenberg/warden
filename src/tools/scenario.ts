/**
 * Scenario tools: pacing control. The harness tells the Warden where the
 * story must go; this tool moves it forward.
 */
import type { Tool } from "./index.js";
import { ToolError } from "./errors.js";
import { loadScenario, currentAct } from "../content/scenario.js";

const advanceAct: Tool = {
  spec: {
    name: "advance_act",
    description:
      "Move the story to the next act of the scenario. Call it as soon as the current act's " +
      "goal is genuinely met (the camp found, the confrontation settled...). Returns the new " +
      "act's goal and stakes, which you then steer toward. Do not call it if the goal is " +
      "still open.",
    parameters: { type: "object", properties: {} },
  },
  async run(_args, ctx) {
    const state = ctx.state;
    if (!state.scenarioId) {
      throw new ToolError("no scenario attached to this campaign", "invalid_operation");
    }
    const scenario = await loadScenario(state.scenarioId);
    if (state.act >= scenario.acts.length) {
      throw new ToolError(
        `already in the final act — reach an ending: ${scenario.endings.map((e) => e.title).join("; ")}`,
        "invalid_operation",
      );
    }
    state.act++;
    const act = currentAct(scenario, state.act);
    return {
      json: {
        act: state.act,
        title: act.title,
        goal: act.goal,
        stakes: act.stakes,
        totalActs: scenario.acts.length,
      },
    };
  },
};

export function buildScenarioTools(): Map<string, Tool> {
  return new Map([["advance_act", advanceAct]]);
}
