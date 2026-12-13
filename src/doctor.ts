/**
 * `strava-merge doctor`: read-only checks of every Strava endpoint we depend on.
 * Run it first when something breaks — it tells you which assumption failed.
 * Delete and upload can't be tested without side effects; their preconditions
 * (CSRF token, edit form) are checked instead.
 */
import pc from "picocolors";
import { AppError } from "./errors.ts";
import { decodeFit } from "./fit/merge.ts";
import { maybeGunzip } from "./merge-flow.ts";
import type { ActivitySummary } from "./select.ts";
import type { StravaWeb } from "./strava/web.ts";
import { formatActivity } from "./ui.ts";

export async function runDoctor(web: StravaWeb, log: (msg: string) => void): Promise<boolean> {
  let ok = true;
  const check = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      const result = await fn();
      log(pc.green(`✓ ${name}`));
      return result;
    } catch (e) {
      ok = false;
      log(pc.red(`✗ ${name}: ${(e as Error).message}`));
      if (e instanceof AppError && e.hint) log(pc.yellow(`  → ${e.hint}`));
      return undefined;
    }
  };

  const recent = await check("list activities (GET /athlete/training_activities)", () => web.listRecentActivities());
  if (!recent) return false;
  log(pc.dim("  Latest activities — check that the dates/times are your LOCAL start times:"));
  for (const a of recent.slice(0, 5)) log(`    ${formatActivity(a)}`);

  const latest = recent[0];
  if (latest) {
    await check(`single activity (GET /athlete/training_activities/${latest.id})`, async () => {
      const a = await web.getActivity(latest.id);
      if (!a) throw new AppError("activity returned 404");
    });
    await check(`edit form token (GET /activities/${latest.id}/edit)`, () => web.editFormToken(latest.id));
  }
  await check("CSRF token (GET /upload/select)", () => web.csrfToken());

  const virtual: ActivitySummary | undefined = recent.find((a) => a.sportType === "VirtualRide");
  if (virtual) {
    await check(`download original FIT of ${virtual.id} (GET /activities/${virtual.id}/export_original)`, async () => {
      const fit = decodeFit({ label: `activity ${virtual.id}`, bytes: maybeGunzip(await web.downloadOriginal(virtual.id)) });
      const fileId = fit.messages.find((m) => m.num === 0)?.fields;
      log(pc.dim(`  ${fit.recordCount} records, manufacturer=${fileId?.manufacturer}, ${fit.start.toISOString()} → ${fit.end.toISOString()}`));
    });
  } else {
    log(pc.yellow("- download original: skipped, no VirtualRide among recent activities"));
  }
  log(pc.dim("- delete / upload: not checked (they have side effects); their CSRF preconditions were checked above"));
  return ok;
}
