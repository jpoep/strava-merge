import { checkbox, confirm, input } from "@inquirer/prompts";
import pc from "picocolors";
import { AppError } from "./errors.ts";
import { hms } from "./format.ts";
import type { Ui } from "./merge-flow.ts";
import type { ActivitySummary } from "./select.ts";

export function formatActivity(a: ActivitySummary): string {
  const when = a.startLocal.replace("T", " ").slice(0, 16);
  const km = a.distanceM !== undefined ? `${(a.distanceM / 1000).toFixed(1)} km` : "";
  return `${when}  ${a.name}  ${pc.dim(`${km} ${hms(a.elapsedS)} ${a.sportType} #${a.id}`)}`;
}

export const terminalUi: Ui = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(pc.yellow(msg)),
  async chooseActivities(candidates) {
    requireTty();
    return checkbox({
      message: "Activities to merge (space toggles, enter confirms)",
      choices: candidates.map((a) => ({ name: formatActivity(a), value: a, checked: true })),
    });
  },
  async confirm(question) {
    requireTty();
    return confirm({ message: question, default: false });
  },
  async askName(defaultName) {
    requireTty();
    return (await input({ message: "Name of the merged activity", default: defaultName })).trim() || defaultName;
  },
};

function requireTty() {
  if (!process.stdin.isTTY) throw new AppError("Need an interactive terminal to ask for confirmation.", "Pass --yes to run non-interactively.");
}
