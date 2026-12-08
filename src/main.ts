import { startRepl } from "./repl.js";
import { startTui } from "./tui/app.js";
import { EventBus } from "./events/bus.js";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

// The session's event bus: the engine emits, frontends subscribe.
const bus = new EventBus();

const opts = {
  campaign: flag("--campaign"),
  scenario: flag("--scenario"),
  mockScript: flag("--mock"),
  resume: args.includes("--resume"),
  events: bus,
};

if (opts.resume && opts.campaign) {
  console.error("use either --campaign <name> or --resume, not both");
  process.exit(1);
}

if (args.includes("--tui")) {
  startTui(opts).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  startRepl(opts).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
