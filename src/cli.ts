#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";
import pc from "picocolors";
import { AppError } from "./errors.ts";
import { mergeFits } from "./fit/merge.ts";
import { describeSummary, maybeGunzip, runMerge } from "./merge-flow.ts";
import { paths } from "./paths.ts";
import { DEFAULT_SPORT_TYPES } from "./select.ts";
import { captureHar, loginInteractively, sessionFromPaste } from "./strava/browser.ts";
import { readPaste } from "./strava/cookie-paste.ts";
import { loadSession, saveSession } from "./strava/session.ts";
import { StravaWeb } from "./strava/web.ts";
import { formatActivity, terminalUi } from "./ui.ts";
import { runDoctor } from "./doctor.ts";

const log = (msg: string) => console.log(msg);

/** Opens the saved session, runs `fn`, and always saves rotated cookies back. */
async function withStrava<T>(fn: (web: StravaWeb) => Promise<T>, pages?: number): Promise<T> {
  const session = await loadSession(paths.sessionFile);
  const web = new StravaWeb({ session, pages, log: (m) => console.log(pc.dim(m)) });
  try {
    return await fn(web);
  } finally {
    // Never let a failed save hide the real outcome (e.g. recovery instructions after a half-done merge).
    await saveSession(paths.sessionFile, web.session).catch((e) =>
      console.warn(pc.yellow(`Could not save refreshed session cookies to ${paths.sessionFile}: ${(e as Error).message}`)),
    );
  }
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be a positive integer.");
  return n;
}

const program = new Command()
  .name("strava-merge")
  .description("Merge same-day Zwift / virtual rides on Strava into a single activity.")
  .showHelpAfterError();

program
  .command("login")
  .description("Log in to Strava in your own browser (Google sign-in works) and store the session for later commands")
  .option("--paste-cookie", "instead of opening a browser, paste cookies copied from your browser's DevTools (or pipe them in)")
  .action(async (opts: { pasteCookie?: boolean }) => {
    let session;
    if (opts.pasteCookie) {
      if (process.stdin.isTTY) {
        log("In DevTools → Network, reload strava.com, select the first www.strava.com request and copy its request headers");
        log("(or just the Cookie header, or the Cookies tab, or “Copy as cURL”). Paste here — input is hidden and read automatically:");
      }
      const pasted = sessionFromPaste(await readPaste(process.stdin, process.stdout));
      log(`Recognised ${pasted.format}: ${pasted.names.length} cookies incl. _strava4_session.`);
      session = pasted.session;
    } else {
      session = await loginInteractively(log);
    }
    // Save first: even if the check below fails (e.g. Strava changed the list endpoint), the login itself is valid.
    await saveSession(paths.sessionFile, session);
    log(pc.green(`✓ Session saved to ${paths.sessionFile}`));
    const web = new StravaWeb({ session, pages: 1 });
    const recent = await web.listRecentActivities(); // proves the session works
    await saveSession(paths.sessionFile, web.session);
    log(pc.green(`✓ Logged in (${recent.length} recent activities visible).`));
  });

program
  .command("merge", { isDefault: true })
  .description("Find the latest day with several virtual rides, merge them, and (after confirmation) replace them on Strava")
  .option("-d, --date <YYYY-MM-DD>", "merge rides of this local date instead of the latest one")
  .option("-n, --name <name>", "name of the merged activity (default: name of the first part)")
  .option("-t, --types <types>", "comma separated Strava sport types to consider", DEFAULT_SPORT_TYPES.join(","))
  .option("--dry-run", "only download and merge locally; don't change anything on Strava")
  .option("--drop-gps", "remove GPS from the merged ride (asked interactively if parts are in different worlds)")
  .option("--keep-gps", "keep GPS even if parts are in different worlds (don't ask)")
  .option("-y, --yes", "don't ask: merge all matching rides and replace them")
  .addOption(new Option("--pages <n>", "how many pages of 20 recent activities to scan").default(2).argParser(positiveInt))
  .action(async (opts: { date?: string; name?: string; types: string; dryRun?: boolean; yes?: boolean; pages: number; dropGps?: boolean; keepGps?: boolean }) => {
    if (opts.dropGps && opts.keepGps) throw new AppError("--drop-gps and --keep-gps contradict each other.");
    if (opts.date && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) throw new AppError(`Invalid --date "${opts.date}", expected YYYY-MM-DD.`);
    const outcome = await withStrava(
      (web) =>
        runMerge(web, terminalUi, {
          date: opts.date,
          name: opts.name,
          sportTypes: opts.types.split(",").map((t) => t.trim()),
          dryRun: opts.dryRun,
          yes: opts.yes,
          dropGps: opts.dropGps ? true : opts.keepGps ? false : undefined,
          backupsDir: paths.backupsDir,
        }),
      opts.pages,
    );
    switch (outcome.status) {
      case "nothing-to-merge":
        log(pc.yellow(`Nothing to merge: ${outcome.reason}`));
        break;
      case "aborted":
        log(pc.yellow(`Aborted; nothing was changed on Strava. Downloads are in ${outcome.backupDir}`));
        break;
      case "dry-run":
        log(pc.green(`Dry run done; nothing was changed on Strava. Merged file: ${outcome.mergedFile}`));
        break;
      case "merged":
        log(pc.green(`✓ Merged ${outcome.deleted.length} activities. Backups: ${outcome.backupDir}`));
        break;
    }
  });

program
  .command("list")
  .description("Show your recent activities as this tool sees them")
  .addOption(new Option("--pages <n>", "pages of 20 activities").default(1).argParser(positiveInt))
  .action(async (opts: { pages: number }) => {
    const activities = await withStrava((web) => web.listRecentActivities(), opts.pages);
    for (const a of activities) log(formatActivity(a));
  });

program
  .command("upload <file>")
  .description("Upload a FIT file (e.g. a merged.fit from the backups folder) and name it")
  .requiredOption("-n, --name <name>", "activity name")
  .option("--sport-type <type>", "set this sport type (e.g. VirtualRide); default: whatever Strava detects")
  .option("--description <text>", "activity description")
  .action(async (file: string, opts: { name: string; sportType?: string; description?: string }) => {
    const bytes = new Uint8Array(await readFile(file));
    const activityId = await withStrava(async (web) => {
      const { activityId } = await web.uploadFit(bytes, { filename: basename(file) });
      log(`Uploaded as ${web.activityUrl(activityId)}, setting details…`);
      await web.updateActivity(activityId, { name: opts.name, sportType: opts.sportType, description: opts.description });
      return activityId;
    });
    log(pc.green(`✓ Done: https://www.strava.com/activities/${activityId}`));
  });

program
  .command("edit <activityId>")
  .description("Set name / description / sport type of an activity (e.g. after a merge whose last step failed)")
  .option("-n, --name <name>", "activity name")
  .option("--description <text>", "activity description")
  .option("--sport-type <type>", "sport type, e.g. VirtualRide")
  .action(async (activityId: string, opts: { name?: string; description?: string; sportType?: string }) => {
    if (!/^\d+$/.test(activityId)) throw new AppError(`"${activityId}" is not an activity id (the number in strava.com/activities/<id>).`);
    if (opts.name === undefined && opts.description === undefined && opts.sportType === undefined) {
      throw new AppError("Nothing to change.", "Pass --name, --description and/or --sport-type.");
    }
    await withStrava((web) => web.updateActivity(activityId, opts));
    log(pc.green(`✓ Updated https://www.strava.com/activities/${activityId}`));
  });

program
  .command("merge-files <files...>")
  .description("Merge local FIT files without touching Strava")
  .requiredOption("-o, --output <file>", "where to write the merged FIT file")
  .option("--drop-gps", "remove GPS from the merged file")
  .action(async (files: string[], opts: { output: string; dropGps?: boolean }) => {
    const inputs = await Promise.all(files.map(async (f) => ({ label: basename(f), bytes: maybeGunzip(new Uint8Array(await readFile(f))) })));
    const { bytes, summary } = mergeFits(inputs, { dropGps: opts.dropGps });
    await writeFile(opts.output, bytes);
    log(describeSummary(summary));
    log(pc.green(`✓ Written to ${opts.output}`));
  });

program
  .command("doctor")
  .description("Read-only self test: checks the session and every Strava endpoint this tool relies on")
  .action(async () => {
    const ok = await withStrava((web) => runDoctor(web, log));
    if (!ok) process.exitCode = 1;
  });

program
  .command("capture [url]")
  .description("Open a logged-in browser that records all strava.com traffic to a HAR file (to see what changed when something breaks)")
  .action(async (url?: string) => {
    const session = await loadSession(paths.sessionFile);
    const harPath = join(paths.capturesDir, `strava-${new Date().toISOString().replace(/[:.]/g, "-")}.har`);
    await captureHar(session, harPath, url ?? "https://www.strava.com/athlete/training", log);
    log(pc.green(`✓ Saved ${harPath}`));
    log(pc.yellow("The HAR contains your session cookies — don't share it unredacted."));
  });

try {
  await program.parseAsync();
} catch (e) {
  process.exitCode = 1;
  if (e instanceof AppError) {
    console.error(pc.red(`✗ ${e.message}`));
    if (e.hint) console.error(pc.yellow(`→ ${e.hint}`));
    if (process.env.DEBUG && e.cause) console.error(e.cause);
  } else if (e instanceof Error && e.name === "ExitPromptError") {
    process.exitCode = 130; // Ctrl+C in a prompt
  } else {
    console.error(pc.red("✗ Unexpected error (this is a bug in strava-merge):"));
    console.error(e);
  }
}
