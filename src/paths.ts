import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where we keep state. Override everything with STRAVA_MERGE_HOME (handy for
 * tests or multiple accounts).
 */
function dirs() {
  const root = process.env.STRAVA_MERGE_HOME;
  if (root) return { config: root, data: root };
  const home = homedir();
  return {
    config: join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "strava-merge"),
    data: join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "strava-merge"),
  };
}

export const paths = {
  /** Browser session cookies (secret! written with mode 0600). */
  get sessionFile() {
    return join(dirs().config, "session.json");
  },
  /** Originals + merged file of every merge run, kept so nothing is ever lost. */
  get backupsDir() {
    return join(dirs().data, "backups");
  },
  /** Dedicated browser profile used by `strava-merge login` (keeps you signed in to Google/Strava there). */
  get browserProfileDir() {
    return join(dirs().data, "browser-profile");
  },
  /** HAR recordings made by `strava-merge capture`. */
  get capturesDir() {
    return join(dirs().data, "captures");
  },
};
