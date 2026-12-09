/**
 * Prompt budget: where the fixed cost of every turn goes, measured by the
 * server's own tokenizer. Run before and after a change to the tool
 * descriptions or the persona to see what it saved.
 *
 *   pnpm exec tsx experiments/budget.ts
 */
import { resolveConfig } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { budgetMarkdown, loadedContextText, measureBudget, saveResults, serverInfo } from "./lib.js";

const cfg = resolveConfig();
const info = await serverInfo(cfg);
const budget = await measureBudget(cfg, buildTools());

console.log(budgetMarkdown(budget, loadedContextText(info)));
const saved = await saveResults("budget", cfg, 0, budget);
console.log(`\n(saved ${saved})`);
