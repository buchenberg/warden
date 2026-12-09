/**
 * The Warden browser client: a dumb terminal over the websocket protocol.
 * It renders what the server sends and sends what the player types — all
 * game logic lives in the engine, this is presentation only.
 */
"use strict";

const $ = (id) => document.getElementById(id);
const log = $("log");

let socket = null;
let busy = false;

const TOKEN_KEY = "warden-token";
const UNAUTHORIZED = 4401; // matches the gateway's UNAUTHORIZED_CLOSE_CODE

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const token = sessionStorage.getItem(TOKEN_KEY) ?? "";
  socket = new WebSocket(`${proto}//${location.host}/?token=${encodeURIComponent(token)}`);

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
  } else if (msg.type === "session") {
    $("picker").hidden = true;
    $("table").hidden = false;
    $("campaign").textContent = `${msg.campaign} — turn ${msg.turn}`;
    $("status").textContent = msg.status ?? "";
    for (const n of msg.notices) addEntry("system", n);
    $("input").focus();
  } else if (msg.type === "event") {
    const e = msg.event;
    const d = msg.data;
    if (e === "turn:started") setBusy(true);
    else if (e === "dice:rolled") addEntry("dice", `[dice] ${d.expression} (${d.reason}) → ${d.total}`);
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
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function setBusy(v) {
  busy = v;
  $("input").disabled = busy;
  $("say").querySelector("button").disabled = busy;
  $("input").placeholder = busy ? "the Warden is speaking…" : "you> ";
}

$("say").onsubmit = (ev) => {
  ev.preventDefault();
  const input = $("input");
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = "";
  if (text.startsWith("/")) addEntry("system", text);
  else addEntry("player", `you> ${text}`);
  send({ type: "input", text });
};

$("new-campaign").onclick = () => open(null, $("scenario-select").value || undefined);

setBusy(false);
connect();
