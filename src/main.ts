import { startRepl } from "./repl.js";
import { startTui } from "./tui/app.js";
import { startWebServer } from "./server/gateway.js";
import type { SessionOptions } from "./cli/session.js";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const opts: SessionOptions = {
  campaign: flag("--campaign"),
  scenario: flag("--scenario"),
  mockScript: flag("--mock"),
  resume: args.includes("--resume"),
};

if (opts.resume && opts.campaign) {
  console.error("use either --campaign <name> or --resume, not both");
  process.exit(1);
}

if (args.includes("--web")) {
  // The web surface: an HTTP server for the browser client plus a websocket
  // carrying the same events the REPL prints. The engine is shared as-is.
  const port = Number(flag("--port") ?? process.env.PORT ?? 3000);
  const host = flag("--host") ?? process.env.WARDEN_HOST ?? "127.0.0.1";
  startWebServer(port, host, { session: opts })
    .then((server) => {
      console.log(`— The Warden — web surface on http://${host === "0.0.0.0" ? "localhost" : host}:${server.port}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else if (args.includes("--tui")) {
  // The terminal surfaces get their own bus: the engine emits, they subscribe.
  const { EventBus } = await import("./events/bus.js");
  startTui({ ...opts, events: new EventBus() }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  const { EventBus } = await import("./events/bus.js");
  startRepl({ ...opts, events: new EventBus() }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
