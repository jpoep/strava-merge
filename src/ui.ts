import { checkbox, confirm } from "@inquirer/prompts";
import pc from "picocolors";
import { AppError } from "./errors.ts";
import type { Ui } from "./merge-flow.ts";
import type { ActivitySummary } from "./select.ts";

export function hms(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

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
};

function requireTty() {
  if (!process.stdin.isTTY) throw new AppError("Need an interactive terminal to ask for confirmation.", "Pass --yes to run non-interactively.");
}
