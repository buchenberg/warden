import { startRepl } from "./repl.js";

const args = process.argv.slice(2);
const campaignIdx = args.indexOf("--campaign");
const mockIdx = args.indexOf("--mock");

startRepl({
  campaign: campaignIdx >= 0 ? args[campaignIdx + 1] : undefined,
  mockScript: mockIdx >= 0 ? args[mockIdx + 1] : undefined,
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
