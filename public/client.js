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

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${proto}//${location.host}/`);

  socket.onopen = () => $("campaign").textContent = "connected — pick a campaign";
  socket.onclose = () => {
    $("campaign").textContent = "disconnected";
    setBusy(false);
    setTimeout(connect, 2000);
  };
  socket.onerror = () => socket.close();
  socket.onmessage = (m) => handle(JSON.parse(m.data));
}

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

function open(name) {
  addEntry("player", name ? `(resume ${name})` : "(new campaign)");
  send({ type: "open", ...(name ? { name } : {}) });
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

$("new-campaign").onclick = () => open(null);

setBusy(false);
connect();
