/**
 * The Warden browser client: a dumb terminal over the websocket protocol.
 * It renders what the server sends and sends what the player types — all
 * game logic lives in the engine, this is presentation only.
 */
"use strict";

import { marked } from "marked";
import DOMPurify from "dompurify";

const $ = (id) => document.getElementById(id);
const log = $("log");

let socket = null;
let busy = false;

const TOKEN_KEY = "warden-token";
const UNAUTHORIZED = 4401; // matches the gateway's UNAUTHORIZED_CLOSE_CODE

// Narration is model-authored markdown; everything else stays plain text.
marked.setOptions({ gfm: true, breaks: true });

// One icon per tool call, so the log reads like a play-by-play. Tools not
// listed fall back to the Warden itself.
const TOOL_ICONS = {
  attack: "⚔️",
  begin_combat: "⚔️",
  end_combat: "🏳️",
  next_combatant: "⚔️",
  death_save: "💀",
  roll_dice: "🎲",
  skill_check: "🎲",
  saving_throw: "🎲",
  cast_spell: "✨",
  rules_lookup: "📖",
  query_entity: "📖",
  set_character: "📝",
  register_entity: "📝",
  update_entity: "📝",
  add_memory: "📝",
  set_condition: "💫",
  clear_condition: "💫",
  award_xp: "⭐",
  rest: "🌙",
  advance_act: "🎭",
  enter_location: "🗺️",
  update_location: "🏚️",
  move_entity: "👣",
  ask_player: "💬",
};

function toolIcon(name) {
  return TOOL_ICONS[name] ?? "🐉";
}

/** One log line per tool call: icon, name, and a peek at the args — they can
 * be long JSON, and a peek is enough to follow the play-by-play. */
function toolLine(name, args) {
  const peek = args ? ` ${args.slice(0, 80)}${args.length > 80 ? "…" : ""}` : "";
  return `${toolIcon(name)} ${name}${peek}`;
}

/** The dispatcher's failure contract: a rejected or thrown call comes back
 * as {"error":…} in the result JSON. Returns the message, or null on success. */
function errorOf(result) {
  if (!result) return null;
  try {
    const parsed = JSON.parse(result);
    return typeof parsed?.error === "string" ? parsed.error : null;
  } catch {
    return null;
  }
}

/** The right-hand pane: the scenario spine, the character card, and who
 * else is in the room. Plain textContent only — it never renders markdown. */
function renderPane(table) {
  const pane = $("pane");
  pane.replaceChildren();
  // Every section is appended as it's built — building one detached is
  // building one invisible.
  const addSection = (title) => {
    const s = el("section", "pane-section");
    s.append(el("h2", null, title));
    pane.append(s);
    return s;
  };
  if (table.scenario) {
    const s = addSection(table.scenario.title);
    paneLine(s, `act ${table.scenario.act} of ${table.scenario.acts} — ${table.scenario.actTitle}`, "dim");
    if (table.location) paneLine(s, `🗺️ ${table.location}`);
  } else if (table.location) {
    paneLine(addSection("where"), `🗺️ ${table.location}`);
  }
  if (table.character) {
    const c = table.character;
    const card = addSection(c.name);
    paneLine(card, `${c.class}, level ${c.level}`, "dim");
    paneLine(card, `HP ${c.hp.current}/${c.hp.max} · AC ${c.ac}`, "stat");
    const NAMES = { str: "Strength", dex: "Dexterity", con: "Constitution", int: "Intelligence", wis: "Wisdom", cha: "Charisma" };
    for (const [key, score] of Object.entries(c.abilities))
      paneLine(card, `${NAMES[key] ?? key} ${score}`);
    if (c.conditions.length) paneLine(card, c.conditions.join(", "), "stat");
    // The pack is always on the sheet — empty or not — so it reads as
    // "nothing carried yet", never as a missing section.
    const pack = addSection("pack");
    for (const item of c.inventory) paneLine(pack, `${item.qty}× ${item.name}`);
    paneLine(pack, `gold ${c.gold}`, "stat");
  }
  if (table.npcs.length) {
    const list = addSection("present");
    for (const n of table.npcs) {
      const box = el("div", "pane-npc");
      paneLine(box, n.name);
      const stats = [
        n.hp ? `HP ${n.hp.current}/${n.hp.max}` : null,
        n.ac != null ? `AC ${n.ac}` : null,
        ...n.conditions,
      ].filter(Boolean).join(" · ");
      if (stats) paneLine(box, stats, "stat");
      if (n.description) paneLine(box, n.description, "dim");
      list.append(box);
    }
  }
  if (!pane.childElementCount) paneLine(addSection("the table"), "(nothing on the table yet)");
}

function paneLine(parent, text, cls) {
  parent.append(el("div", `pane-line${cls ? ` ${cls}` : ""}`, text));
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const token = sessionStorage.getItem(TOKEN_KEY) ?? "";
  socket = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`);

  socket.onopen = () => {
    $("auth").hidden = true;
    $("campaign").textContent = "connected — pick a campaign";
  };
  socket.onclose = (ev) => {
    $("campaign").textContent = "disconnected";
    setBusy(false);
    if (ev.code === UNAUTHORIZED) {
      // The table is locked: ask for the token, but never auto-retry.
      const had = sessionStorage.getItem(TOKEN_KEY) !== null;
      sessionStorage.removeItem(TOKEN_KEY);
      $("auth").hidden = false;
      $("auth-msg").textContent = had ? "that token was rejected — try again" : "this table needs a token";
      $("auth-input").focus();
    } else {
      setTimeout(connect, 2000);
    }
  };
  socket.onerror = () => socket.close();
  socket.onmessage = (m) => handle(JSON.parse(m.data));
}

$("auth-form").onsubmit = (ev) => {
  ev.preventDefault();
  const input = $("auth-input");
  const token = input.value.trim();
  if (!token) return;
  sessionStorage.setItem(TOKEN_KEY, token);
  input.value = "";
  $("auth-msg").textContent = "";
  connect();
};

function send(msg) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

function handle(msg) {
  if (msg.type === "hello") {
    // The hello is the first proof of a working, authorized connection —
    // only now is there anything to pick.
    $("picker").hidden = false;
    const list = $("picker-list");
    list.replaceChildren();
    for (const name of msg.campaigns) {
      const b = document.createElement("button");
      b.textContent = name;
      b.onclick = () => open(name);
      list.appendChild(b);
    }
    // Scenarios attach to a new campaign; a resumed one keeps what it saved with.
    const select = $("scenario-select");
    select.replaceChildren();
    const freeform = document.createElement("option");
    freeform.value = "";
    freeform.textContent = "freeform — no scenario";
    select.appendChild(freeform);
    for (const s of msg.scenarios ?? []) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = s.title;
      select.appendChild(opt);
    }
    if (msg.hint) open(msg.hint);
  } else if (msg.type === "history") {
    // Replay of what already happened: a resumed campaign renders as if the
    // player never left — same entries, same order, as the live events.
    for (const t of msg.turns) {
      addEntry("player", t.player);
      for (const d of t.dice) addEntry("dice", `🎲 ${d.expression} (${d.reason}) → ${d.total}`);
      for (const c of t.toolCalls) {
        const who = c.by === "bookkeeper" ? "Bookkeeper" : "Warden";
        if (c.ok === false) addEntry("tool-fail", `${who}: ⚠️ ${c.name}${c.error ? ` — ${c.error}` : ""}`);
        else addEntry("tool", `${who}: ${toolLine(c.name, c.args)}`);
      }
      if (t.warden) addEntry("warden", t.warden);
    }
    // A question posed on the last recorded turn was never answered — the
    // answer would have been the next turn. It flies up again, as if live.
    const last = msg.turns[msg.turns.length - 1];
    const asked = last?.toolCalls.filter((c) => c.ok !== false && c.name === "ask_player").pop();
    if (asked) {
      try {
        const a = JSON.parse(asked.args);
        if (Array.isArray(a.steps) && a.steps.length) {
          const steps = a.steps.map((s) => ({
            question: String(s.question ?? ""),
            choices: Array.isArray(s.choices) ? s.choices.map(String) : [],
            multi: s.multi === true,
          }));
          if (steps.every((s) => s.question)) showWizard({ steps });
        } else if (typeof a.question === "string")
          showQuestion({ question: a.question, choices: Array.isArray(a.choices) ? a.choices : [] });
      } catch {
        // Malformed args are the engine's failure, not the player's problem.
      }
    }
  } else if (msg.type === "session") {
    $("picker").hidden = true;
    $("table").hidden = false;
    $("campaign").textContent = `${msg.campaign} — turn ${msg.turn}`;
    $("status").textContent = msg.status ?? "";
    for (const n of msg.notices) addEntry("system", n);
    renderPane(msg.table);
    $("input").focus();
  } else if (msg.type === "event") {
    const e = msg.event;
    const d = msg.data;
    if (e === "turn:started") {
      // A new turn means the pending question was answered (or bypassed).
      hideQuestion();
      setBusy(true);
    } else if (e === "question:posed") {
      showQuestion(d);
    } else if (e === "questions:posed") {
      showWizard(d);
    } else if (e === "dice:rolled") addEntry("dice", `🎲 ${d.expression} (${d.reason}) → ${d.total}`);
    else if (e === "tool:result") {
      // The play-by-play — and the audit trail: a call the harness rejected
      // or threw on renders as a visible failure, and every call names its
      // caller: the Warden narrating, or the Bookkeeper keeping the ledger.
      const who = d.by === "bookkeeper" ? "Bookkeeper" : "Warden";
      const err = errorOf(d.result);
      addEntry(err ? "tool-fail" : "tool", `${who}: ${err ? `⚠️ ${d.name} — ${err}` : toolLine(d.name, d.args)}`);
    }
    else if (e === "narration") addEntry("warden", d.text);
    else if (e === "summary:updated") addEntry("system", `(summary: ${d.summary.slice(0, 120)}…)`);
    if (e === "turn:committed" || e === "narration") setBusy(false);
  } else if (msg.type === "info") {
    for (const line of msg.lines) addEntry("system", line);
  } else if (msg.type === "saved") {
    addEntry("system", `saved ${msg.path}`);
  } else if (msg.type === "closed") {
    // The session is gone (idle eviction or shutdown): back to the picker.
    addEntry("system", msg.reason + " — pick a campaign to continue");
    $("table").hidden = true;
    $("picker").hidden = false;
    setBusy(false);
  } else if (msg.type === "error") {
    addEntry("error", `error: ${msg.message}`);
    setBusy(false);
  }
}

function open(name, scenario) {
  addEntry("player", name ? `(resume ${name})` : "(new campaign)");
  send({ type: "open", ...(name ? { name } : {}), ...(scenario ? { scenario } : {}) });
}

function addEntry(kind, text) {
  const div = document.createElement("div");
  div.className = `entry ${kind}`;
  if (kind === "warden") {
    // Model narration is markdown; sanitize before it becomes HTML —
    // the Warden may echo untrusted scenario or player text.
    div.innerHTML = DOMPurify.sanitize(marked.parse(text));
  } else {
    div.textContent = text;
  }
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

/** The Warden's question: a panel that flies up from the prompt, attached
 * to the sticky footer. Choices are one-click buttons; freeform answers
 * stay in the input below — the panel never duplicates it. */
function showQuestion(q) {
  const box = $("question");
  box.replaceChildren();
  box.append(el("div", "question-text", q.question));
  if (q.choices.length) {
    const list = el("div", "question-choices");
    for (const choice of q.choices) {
      const b = el("button", null, choice);
      b.onclick = () => answerQuestion(choice);
      list.append(b);
    }
    box.append(list);
  }
  box.append(
    el("div", "question-hint dim", q.choices.length ? "or type your answer below" : "type your answer below"),
  );
  appendDismiss(box);
  box.hidden = false;
  // A question posed mid-turn waits with the rest of the table.
  setQuestionButtonsEnabled(!busy);
}

/** The Warden's wizard: several questions walked one at a time, each with
 * its own choices. The answers compose into one structured reply — one
 * "<question> — <answer>" line per step — sent as the next player input. */
let wizard = null; // { steps, i, answers }

function showWizard(w) {
  wizard = { steps: w.steps, i: 0, answers: [] };
  renderWizardStep();
}

function renderWizardStep() {
  const box = $("question");
  box.replaceChildren();
  const step = wizard.steps[wizard.i];
  box.append(el("div", "question-step dim", `question ${wizard.i + 1} of ${wizard.steps.length}`));
  box.append(el("div", "question-text", step.question));
  if (step.choices.length) {
    const list = el("div", "question-choices");
    for (const choice of step.choices) {
      const b = el("button", null, choice);
      if (step.multi) {
        b.classList.add("toggle");
        b.onclick = () => b.classList.toggle("selected");
      } else {
        b.onclick = () => wizardAnswer(choice);
      }
      list.append(b);
    }
    box.append(list);
  }
  const nav = el("div", "question-nav");
  if (wizard.i > 0) {
    const back = el("button", null, "← back");
    back.onclick = () => {
      wizard.i--;
      renderWizardStep();
    };
    nav.append(back);
  }
  if (step.multi) {
    const next = el("button", null, wizard.i + 1 < wizard.steps.length ? "next →" : "finish");
    next.onclick = () => {
      const picked = [...box.querySelectorAll(".question-choices button.selected")].map((b) => b.textContent);
      wizardAnswer(picked.join("; "));
    };
    nav.append(next);
  }
  if (nav.childElementCount) box.append(nav);
  box.append(
    el(
      "div",
      "question-hint dim",
      step.multi
        ? "pick any number, then next — or type your answer below"
        : step.choices.length
          ? "or type your answer below"
          : "type your answer below",
    ),
  );
  appendDismiss(box);
  box.hidden = false;
  setQuestionButtonsEnabled(!busy);
}

/** One answered step: advance, or on the last, send the composed reply. */
function wizardAnswer(text) {
  wizard.answers[wizard.i] = text;
  if (wizard.i + 1 < wizard.steps.length) {
    wizard.i++;
    renderWizardStep();
  } else {
    const composed = wizard.steps
      .map((s, i) => `${s.question} — ${wizard.answers[i] ?? ""}`)
      .join("\n");
    const display = wizard.answers.filter(Boolean).join(" · ");
    wizard = null;
    answerQuestion(composed, display);
  }
}

function appendDismiss(box) {
  const x = el("button", "question-dismiss", "×");
  x.title = "dismiss the question";
  x.onclick = hideQuestion;
  box.append(x);
}

function setQuestionButtonsEnabled(enabled) {
  for (const b of $("question").querySelectorAll("button:not(.question-dismiss)")) b.disabled = !enabled;
}

function hideQuestion() {
  wizard = null;
  $("question").hidden = true;
}

/** A clicked choice is just pre-typed input: it travels the same channel
 * as the prompt, and the panel is done. A wizard's composed reply displays
 * as the joined answers, while the Warden receives the labeled lines. */
function answerQuestion(text, display) {
  hideQuestion();
  addEntry("player", display ?? text);
  send({ type: "input", text });
}

function setBusy(v) {
  busy = v;
  $("input").disabled = busy;
  $("say").querySelector("button").disabled = busy;
  $("input").placeholder = busy ? "The Warden is hallucinating…" : "";
  setQuestionButtonsEnabled(!busy);
}

// The pane pull tab: one click hides the tabletop pane, another brings it
// back. The choice sticks for the tab's session.
const PANE_KEY = "warden-pane";
function setPane(open) {
  $("pane").hidden = !open;
  $("pane-tab").setAttribute("aria-expanded", String(open));
  $("pane-tab").title = open ? "hide the tabletop pane" : "show the tabletop pane";
  sessionStorage.setItem(PANE_KEY, String(open));
}
$("pane-tab").onclick = () => setPane($("pane").hidden);
setPane(sessionStorage.getItem(PANE_KEY) !== "false");

$("say").onsubmit = (ev) => {
  ev.preventDefault();
  const input = $("input");
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = "";
  // Typed text answers a pending question just as well as a click does —
  // a wizard routes it to the current step (the reply only sends when the
  // last step is answered).
  if (wizard) {
    wizardAnswer(text);
    return;
  }
  if (text.startsWith("/")) addEntry("system", text);
  else {
    hideQuestion();
    addEntry("player", text);
  }
  send({ type: "input", text });
};

$("new-campaign").onclick = () => open(null, $("scenario-select").value || undefined);

setBusy(false);
connect();
