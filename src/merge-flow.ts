/**
 * The merge workflow: select → download → back up → merge → confirm → delete → upload.
 *
 * Talks to Strava only through the StravaClient interface and to the user only
 * through the Ui interface, so the whole flow (including the failure paths
 * around the destructive steps) is unit-tested with fakes.
 *
 * Safety rules:
 *  - Everything (originals, merged file, metadata) is written to a backup
 *    directory BEFORE anything is deleted.
 *  - Originals are deleted before the upload because Strava rejects uploads it
 *    considers duplicates of existing activities.
 *  - If a delete fails we stop before uploading (uploading would duplicate the
 *    parts that still exist).
 *  - If the upload fails after the deletes, the error says exactly which file
 *    to upload and how.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { AppError, DuplicateUploadError } from "./errors.ts";
import { hms, shellQuote } from "./format.ts";
import { mergeFits, type MergeSummary } from "./fit/merge.ts";
import { mergedDescription, mergedName, selectSameDay, type ActivitySummary } from "./select.ts";

export interface UploadResult {
  activityId: string;
}

export interface ActivityDetails {
  name?: string;
  description?: string;
  sportType?: string;
}

/** `--name … --sport-type … --description …`, shell-quoted. */
function editArgs(d: ActivityDetails): string {
  return [
    d.name !== undefined ? `--name ${shellQuote(d.name)}` : "",
    d.sportType !== undefined ? `--sport-type ${shellQuote(d.sportType)}` : "",
    d.description !== undefined ? `--description ${shellQuote(d.description)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Shell command that finishes a merge by hand (shown when something fails half-way). */
export function uploadCommand(file: string, d: ActivityDetails): string {
  return `strava-merge upload ${shellQuote(file)} ${editArgs(d)}`.trim();
}

export interface StravaClient {
  /** Most recent activities of the logged-in athlete, newest first. */
  listRecentActivities(): Promise<ActivitySummary[]>;
  downloadOriginal(activityId: string): Promise<Uint8Array>;
  deleteActivity(activityId: string): Promise<void>;
  /** Uploads a FIT file and waits until Strava has created the activity (nothing else). */
  uploadFit(bytes: Uint8Array, meta: { filename: string }): Promise<UploadResult>;
  /** Sets name/description/sport type of an activity and verifies they stuck. */
  updateActivity(activityId: string, details: ActivityDetails): Promise<void>;
  activityUrl(activityId: string): string;
}

export interface Ui {
  info(msg: string): void;
  warn(msg: string): void;
  /** Lets the user (de)select which activities to merge. All are preselected. */
  chooseActivities(candidates: ActivitySummary[]): Promise<ActivitySummary[]>;
  confirm(question: string): Promise<boolean>;
  askName(defaultName: string): Promise<string>;
}

/** GPS jumps longer than this between parts mean the parts are in different (Zwift) worlds. */
export const WORLD_JUMP_KM = 1;

export interface MergeOptions {
  /** Local date "YYYY-MM-DD"; defaults to the day of the latest virtual ride. */
  date?: string;
  sportTypes?: string[];
  /** Name of the merged activity; defaults to the first part's name. */
  name?: string;
  /** Stop after writing the merged file locally. */
  dryRun?: boolean;
  /** Skip interactive selection and confirmation. */
  yes?: boolean;
  /** Remove GPS from the merged file. If undefined and parts are in different worlds, the user is asked. */
  dropGps?: boolean;
  backupsDir: string;
  now?: () => Date;
}

export type MergeOutcome =
  | { status: "nothing-to-merge"; reason: string }
  | { status: "aborted"; backupDir: string }
  | { status: "dry-run"; backupDir: string; mergedFile: string; summary: MergeSummary }
  | { status: "merged"; backupDir: string; mergedFile: string; summary: MergeSummary; activityId: string; deleted: string[] };

export async function runMerge(client: StravaClient, ui: Ui, opts: MergeOptions): Promise<MergeOutcome> {
  const recent = await client.listRecentActivities();
  const selection = selectSameDay(recent, { date: opts.date, sportTypes: opts.sportTypes });
  if (!selection) return { status: "nothing-to-merge", reason: "No virtual rides among your recent activities." };
  if (opts.date && recent.length > 0 && recent.every((a) => a.startLocal.slice(0, 10) >= opts.date!)) {
    ui.warn(`The scanned activities don't reach back before ${opts.date}, so some rides of that day may be missing. Use --pages to scan more.`);
  }
  if (!opts.date && selection.date !== selection.latestDate) {
    if (opts.yes) {
      return {
        status: "nothing-to-merge",
        reason: `Your latest ride day (${selection.latestDate}) has a single ride. Pass --date ${selection.date} to merge the rides of ${selection.date}.`,
      };
    }
    ui.warn(`Your latest ride day (${selection.latestDate}) has a single ride; offering ${selection.date} instead.`);
  }
  if (selection.activities.length < 2) {
    return {
      status: "nothing-to-merge",
      reason: `Only ${selection.activities.length} matching activit${selection.activities.length === 1 ? "y" : "ies"} on ${selection.date}.`,
    };
  }

  const chosen = opts.yes ? selection.activities : await ui.chooseActivities(selection.activities);
  if (chosen.length < 2) return { status: "nothing-to-merge", reason: "Fewer than two activities selected." };

  const backupDir = join(opts.backupsDir, `${selection.date}_${timestamp((opts.now ?? (() => new Date()))())}`);
  await mkdir(backupDir, { recursive: true });
  await writeFile(join(backupDir, "activities.json"), JSON.stringify(chosen, null, 2));

  const inputs = [];
  for (const a of chosen) {
    ui.info(`Downloading original file of ${a.id} (${a.name})…`);
    const bytes = maybeGunzip(await client.downloadOriginal(a.id));
    await writeFile(join(backupDir, `original-${a.id}.fit`), bytes);
    inputs.push({ label: `activity ${a.id}`, bytes });
  }

  let dropGps = opts.dropGps;
  let { bytes, summary } = mergeFits(inputs, { dropGps });
  warnAboutCrops(chosen, summary, ui);
  if (opts.yes && dropGps === undefined && summary.jumpsKm.some((km) => km !== undefined && km > WORLD_JUMP_KM)) {
    ui.warn("The parts are in different places (different Zwift worlds?); keeping their GPS. Use --drop-gps to remove it.");
  }
  if (opts.dropGps === undefined && !opts.yes && summary.jumpsKm.some((km) => km !== undefined && km > WORLD_JUMP_KM)) {
    ui.warn(
      "The parts are in different places (different Zwift worlds?). Keeping GPS means the map shows straight lines between them " +
        "(distance stays correct — Strava uses the file's distance); dropping GPS removes the map and segment matching.",
    );
    if (await ui.confirm("Drop GPS from the merged ride?")) {
      dropGps = true;
      ({ bytes, summary } = mergeFits(inputs, { dropGps }));
    }
  }
  const mergedFile = join(backupDir, "merged.fit");
  await writeFile(mergedFile, bytes);
  ui.info(`Merged file written to ${mergedFile}`);
  ui.info(describeSummary(summary));

  if (opts.dryRun) return { status: "dry-run", backupDir, mergedFile, summary };

  const name = opts.name ?? (opts.yes ? mergedName(chosen) : await ui.askName(mergedName(chosen)));
  const ids = chosen.map((a) => a.id).join(", ");
  if (!opts.yes && !(await ui.confirm(`Delete activities ${ids} on Strava and upload the merged ride as "${name}"?`))) {
    return { status: "aborted", backupDir };
  }

  const details: ActivityDetails = { name, description: mergedDescription(chosen), sportType: chosen[0]!.sportType };
  const deleted: string[] = [];
  for (const a of chosen) {
    try {
      await client.deleteActivity(a.id);
      deleted.push(a.id);
      ui.info(`Deleted ${a.id}.`);
    } catch (e) {
      throw new AppError(
        `Deleting activity ${a.id} failed after deleting [${deleted.join(", ") || "none"}]. Nothing was uploaded.`,
        `Delete the remaining activities by hand (${client.activityUrl(a.id)}), then run: ${uploadCommand(mergedFile, details)}  ` +
          `(all originals are backed up in ${backupDir})`,
        { cause: e },
      );
    }
  }

  const meta = { filename: `merged-${selection.date}.fit` };
  let uploadedFile = mergedFile; // the file of the latest upload attempt, for recovery hints
  let activityId: string;
  try {
    ui.info("Uploading merged ride…");
    try {
      ({ activityId } = await client.uploadFit(bytes, meta));
    } catch (e) {
      // Strava may still match the start time of a part we just deleted ("Recently deleted" keeps them for 30 days).
      if (!(e instanceof DuplicateUploadError && e.duplicateOf && deleted.includes(e.duplicateOf))) throw e;
      ui.warn(`Strava still matches the deleted activity ${e.duplicateOf}; retrying with all timestamps shifted by 1 second…`);
      const shifted = mergeFits(inputs, { dropGps, shiftS: 1 }).bytes;
      uploadedFile = join(backupDir, "merged-shifted.fit");
      await writeFile(uploadedFile, shifted);
      ({ activityId } = await client.uploadFit(shifted, meta));
    }
  } catch (e) {
    const inner = e instanceof AppError && e.hint ? ` (${e.hint})` : "";
    throw new AppError(
      `The originals were deleted, but uploading the merged ride failed: ${(e as Error).message}`,
      "FIRST check https://www.strava.com/athlete/training — the upload may have gone through. " +
        `If the ride is there, just set its name/description with: strava-merge edit <activity id> ${editArgs(details)}. ` +
        `Only if it's missing, upload it again with: ${uploadCommand(uploadedFile, details)}. ` +
        `All originals are backed up in ${backupDir}.${inner}`,
      { cause: e },
    );
  }

  // Paranoia: an "upload result" pointing at one of the parts means something went very wrong.
  if (chosen.some((a) => a.id === activityId)) {
    throw new AppError(
      `Strava reported the upload as activity ${activityId}, which is one of the parts that were just deleted.`,
      `Check https://www.strava.com/athlete/training. If the merged ride is missing, run: ${uploadCommand(uploadedFile, details)}`,
    );
  }

  try {
    await client.updateActivity(activityId, details);
  } catch (e) {
    const inner = e instanceof AppError && e.hint ? ` ${e.hint}` : "";
    throw new AppError(
      `The merged ride was uploaded (${client.activityUrl(activityId)}), but setting its name/description/sport type failed: ${(e as Error).message}`,
      `Do NOT upload it again. Set the details with: strava-merge edit ${activityId} ${editArgs(details)} (or edit it on Strava by hand).${inner}`,
      { cause: e },
    );
  }

  ui.info(`Done: ${client.activityUrl(activityId)}`);
  return { status: "merged", backupDir, mergedFile: uploadedFile, summary, activityId, deleted };
}

/**
 * export_original returns the file as uploaded, so a ride cropped on Strava
 * gets its cropped part back when merged. Warn if file and listing disagree.
 */
function warnAboutCrops(chosen: ActivitySummary[], summary: MergeSummary, ui: Ui): void {
  for (const a of chosen) {
    const part = summary.parts.find((p) => p.label === `activity ${a.id}`);
    if (!part) continue;
    const fileS = (part.end.getTime() - part.start.getTime()) / 1000;
    if (Math.abs(fileS - a.elapsedS) > 60) {
      ui.warn(
        `Activity ${a.id} lasts ${hms(a.elapsedS)} on Strava but its original file covers ${hms(fileS)} — was it cropped on Strava? ` +
          "The merge uses the full original file.",
      );
    }
  }
}

/** Strava sometimes serves originals gzipped (e.g. files uploaded as .fit.gz). */
export function maybeGunzip(bytes: Uint8Array): Uint8Array {
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? new Uint8Array(gunzipSync(bytes)) : bytes;
}

export function describeSummary(s: MergeSummary): string {
  const lines = [
    `Merged ${s.parts.length} parts (${s.sport}${s.subSport ? `/${s.subSport}` : ""}):`,
    ...s.parts.map((p) => `  • ${p.label}: ${p.start.toISOString()} → ${p.end.toISOString()} (${p.records} records)`),
    `  moving/timer ${hms(s.timerS)}, elapsed ${hms(s.elapsedS)}` +
      (s.distanceM !== undefined ? `, ${(s.distanceM / 1000).toFixed(2)} km` : "") +
      `, ${s.laps} laps`,
  ];
  if (s.gapsS.some((g) => g > 0)) lines.push(`  pauses between parts: ${s.gapsS.map(hms).join(", ")}`);
  if (s.gpsDropped) lines.push("  GPS removed (no map, no segments)");
  else if (s.jumpsKm.some((km) => km !== undefined && km > WORLD_JUMP_KM)) {
    lines.push(`  ⚠ GPS jumps between parts: ${s.jumpsKm.map((km) => (km === undefined ? "n/a" : `${Math.round(km)} km`)).join(", ")}`);
  }
  return lines.join("\n");
}

const timestamp = (d: Date) => d.toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
