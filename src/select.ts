/**
 * Picks which activities to merge. Pure logic, no I/O.
 */

/** Our own minimal view of a Strava activity, independent of any endpoint's JSON shape. */
export interface ActivitySummary {
  id: string;
  name: string;
  /** Strava sport type, e.g. "VirtualRide". */
  sportType: string;
  /** Start in the athlete's local time zone, as "YYYY-MM-DDTHH:mm:ss" (no offset). */
  startLocal: string;
  elapsedS: number;
  movingS: number | undefined;
  distanceM: number | undefined;
  description?: string | undefined;
}

export const DEFAULT_SPORT_TYPES = ["VirtualRide"];

export interface Selection {
  /** Local date "YYYY-MM-DD" the activities happened on. */
  date: string;
  /** Matching activities on that date, oldest first. */
  activities: ActivitySummary[];
}

const localDate = (a: ActivitySummary) => a.startLocal.slice(0, 10);

/**
 * Returns all activities of the given sport types on `date`, or — if no date is
 * given — on the local date of the most recent matching activity.
 * Returns undefined if there is no matching activity at all.
 */
export function selectSameDay(
  activities: ActivitySummary[],
  opts: { date?: string; sportTypes?: string[] } = {},
): Selection | undefined {
  const types = new Set(opts.sportTypes ?? DEFAULT_SPORT_TYPES);
  const matching = activities.filter((a) => types.has(a.sportType));
  const date = opts.date ?? matching.map(localDate).sort().at(-1);
  if (date === undefined) return undefined;
  const sameDay = matching.filter((a) => localDate(a) === date).sort((a, b) => a.startLocal.localeCompare(b.startLocal));
  return { date, activities: sameDay };
}

/** Description for the merged activity: the distinct non-empty descriptions of the parts. */
export function mergedDescription(parts: ActivitySummary[]): string | undefined {
  const descs = [...new Set(parts.map((p) => p.description?.trim()).filter((d): d is string => !!d))];
  return descs.length ? descs.join("\n\n") : undefined;
}

/** Default name for the merged activity: the first (oldest) part's name. */
export function mergedName(parts: ActivitySummary[]): string {
  return parts.map((p) => p.name.trim()).find(Boolean) ?? "Merged ride";
}
