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
import { AppError } from "./errors.ts";
import { mergeFits, type MergeSummary } from "./fit/merge.ts";
import { mergedDescription, mergedName, selectSameDay, type ActivitySummary } from "./select.ts";

export interface UploadResult {
  activityId: string;
}

export interface StravaClient {
  /** Most recent activities of the logged-in athlete, newest first. */
  listRecentActivities(): Promise<ActivitySummary[]>;
  downloadOriginal(activityId: string): Promise<Uint8Array>;
  deleteActivity(activityId: string): Promise<void>;
  /** Uploads a FIT file and waits until Strava has created the activity. */
  uploadFit(
    bytes: Uint8Array,
    meta: { filename: string; name: string; description?: string; sportType?: string },
  ): Promise<UploadResult>;
  activityUrl(activityId: string): string;
}

export interface Ui {
  info(msg: string): void;
  warn(msg: string): void;
  /** Lets the user (de)select which activities to merge. All are preselected. */
  chooseActivities(candidates: ActivitySummary[]): Promise<ActivitySummary[]>;
  confirm(question: string): Promise<boolean>;
}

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

  const { bytes, summary } = mergeFits(inputs);
  const mergedFile = join(backupDir, "merged.fit");
  await writeFile(mergedFile, bytes);
  ui.info(`Merged file written to ${mergedFile}`);
  ui.info(describeSummary(summary));

  if (opts.dryRun) return { status: "dry-run", backupDir, mergedFile, summary };

  const name = opts.name ?? mergedName(chosen);
  const ids = chosen.map((a) => a.id).join(", ");
  if (!opts.yes && !(await ui.confirm(`Delete activities ${ids} on Strava and upload the merged ride as "${name}"?`))) {
    return { status: "aborted", backupDir };
  }

  const deleted: string[] = [];
  for (const a of chosen) {
    try {
      await client.deleteActivity(a.id);
      deleted.push(a.id);
      ui.info(`Deleted ${a.id}.`);
    } catch (e) {
      throw new AppError(
        `Deleting activity ${a.id} failed after deleting [${deleted.join(", ") || "none"}]. Nothing was uploaded.`,
        `Delete the remaining activities by hand (${client.activityUrl(a.id)}), then run \`strava-merge upload ${mergedFile} --name ${JSON.stringify(name)}\`. ` +
          `All originals are backed up in ${backupDir}.`,
        { cause: e },
      );
    }
  }

  let activityId: string;
  try {
    ui.info("Uploading merged ride…");
    ({ activityId } = await client.uploadFit(bytes, {
      filename: `merged-${selection.date}.fit`,
      name,
      description: mergedDescription(chosen),
      sportType: chosen[0]!.sportType,
    }));
  } catch (e) {
    throw new AppError(
      `The originals were deleted, but uploading the merged ride failed: ${(e as Error).message}`,
      `Retry with \`strava-merge upload ${mergedFile} --name ${JSON.stringify(name)}\` or upload it at https://www.strava.com/upload/select. ` +
        `All originals are backed up in ${backupDir}.`,
      { cause: e },
    );
  }

  ui.info(`Done: ${client.activityUrl(activityId)}`);
  return { status: "merged", backupDir, mergedFile, summary, activityId, deleted };
}

/** Strava sometimes serves originals gzipped (e.g. files uploaded as .fit.gz). */
export function maybeGunzip(bytes: Uint8Array): Uint8Array {
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? new Uint8Array(gunzipSync(bytes)) : bytes;
}

export function describeSummary(s: MergeSummary): string {
  const hms = (sec: number) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const ss = Math.round(sec % 60);
    return `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  };
  const lines = [
    `Merged ${s.parts.length} parts (${s.sport}${s.subSport ? `/${s.subSport}` : ""}):`,
    ...s.parts.map((p) => `  • ${p.label}: ${p.start.toISOString()} → ${p.end.toISOString()} (${p.records} records)`),
    `  moving/timer ${hms(s.timerS)}, elapsed ${hms(s.elapsedS)}` +
      (s.distanceM !== undefined ? `, ${(s.distanceM / 1000).toFixed(2)} km` : "") +
      `, ${s.laps} laps`,
  ];
  if (s.gapsS.some((g) => g > 0)) lines.push(`  pauses between parts: ${s.gapsS.map(hms).join(", ")}`);
  return lines.join("\n");
}

const timestamp = (d: Date) => d.toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
