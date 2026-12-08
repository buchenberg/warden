import { startRepl } from "./repl.js";
import { startTui } from "./tui/app.js";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const opts = {
  campaign: flag("--campaign"),
  scenario: flag("--scenario"),
  mockScript: flag("--mock"),
};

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
