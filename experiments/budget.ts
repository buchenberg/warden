/**
 * Prompt budget: where the fixed cost of every turn goes, measured by the
 * server's own tokenizer (max_tokens=1 probes with and without the tool
 * schemas), per phase of play — the schema is loaded lazily, so the cost
 * depends on what the game is doing.
 *
 *   pnpm exec tsx experiments/budget.ts
 */
import { resolveConfig } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { visibleTools } from "../src/tools/exposure.js";
import { createSheet } from "../src/engine/character.js";
import { newState, type CampaignState } from "../src/store/state.js";
import { budgetMarkdown, loadedContextText, measureBudget, saveResults, serverInfo, requireLoadedWindow } from "./lib.js";

const cfg = resolveConfig();
const info = await serverInfo(cfg);
requireLoadedWindow(info);
const all = buildTools();

const withCharacter = (): CampaignState => {
  const state = newState("budget");
  state.character = createSheet({ name: "Kael", class: "fighter", skills: ["perception", "survival"] });
  return state;
};
const exploring = withCharacter();
const scripted = withCharacter();
scripted.scenarioId = "hollow-bounty";
const fighting = withCharacter();
fighting.encounter = {
  round: 1,
  order: [
    { id: "Kael", name: "Kael", initiative: 3, isPlayer: true },
    { id: "goblin", name: "goblin", initiative: 2, isPlayer: false },
  ],
  activeIndex: 0,
  deathSaves: {},
};

const phases: { name: string; state: CampaignState | null }[] = [
  { name: "character creation", state: newState("budget") },
  { name: "exploration", state: exploring },
  { name: "exploration, scenario attached", state: scripted },
  { name: "combat", state: fighting },
  { name: "everything loaded (before lazy loading)", state: null },
];

console.log(`# Prompt budget — ${loadedContextText(info)}\n`);
console.log("| Phase | Tools loaded | Hidden | Tool schemas | Fixed cost per turn (schemas + persona) |");
console.log("|---|---|---|---|---|");
const rows: { phase: string; tools: string[]; hidden: string[]; schemaTokens: number; fixedTokens: number }[] = [];
for (const phase of phases) {
  const tools = phase.state ? visibleTools(all, phase.state) : all;
  const b = await measureBudget(cfg, tools, undefined, { perToolTokens: false });
  const hidden = [...all.keys()].filter((n) => !tools.has(n));
  rows.push({ phase: phase.name, tools: [...tools.keys()], hidden, schemaTokens: b.schemaTokens, fixedTokens: b.fixedTokens });
  console.log(`| ${phase.name} | ${tools.size} | ${hidden.join(", ") || "—"} | ${b.schemaTokens} | **${b.fixedTokens}** |`);
}

const full = await measureBudget(cfg, all);
console.log(`\nPersona prompt: **${full.personaTokens} tokens** (${full.personaChars} chars).`);
console.log(`Per tool, measured alone: ${full.perToolTokens.map((t) => `${t.name} ${t.tokens}`).join(", ")}\n`);
console.log(budgetMarkdown(full, loadedContextText(info)));
const saved = await saveResults("budget", cfg, 0, { phases: rows, full });
console.log(`\n(saved ${saved})`);
