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
  /** Local date of the most recent matching activity (may differ from `date` if that day has a single ride). */
  latestDate: string;
  /** Matching activities on that date, oldest first. */
  activities: ActivitySummary[];
}

const localDate = (a: ActivitySummary) => a.startLocal.slice(0, 10);

/**
 * Returns all activities of the given sport types on `date`, or — if no date is
 * given — on the latest local date with at least two of them (falling back to
 * the latest date with one, so the caller can explain why there's nothing to do).
 * Returns undefined if there is no matching activity at all.
 */
export function selectSameDay(
  activities: ActivitySummary[],
  opts: { date?: string; sportTypes?: string[] } = {},
): Selection | undefined {
  const types = new Set(opts.sportTypes ?? DEFAULT_SPORT_TYPES);
  const matching = activities.filter((a) => types.has(a.sportType));
  const perDay = new Map<string, number>();
  for (const a of matching) perDay.set(localDate(a), (perDay.get(localDate(a)) ?? 0) + 1);
  const days = [...perDay.keys()].sort();
  const latestDate = days.at(-1);
  if (latestDate === undefined) return opts.date ? { date: opts.date, latestDate: opts.date, activities: [] } : undefined;
  const date = opts.date ?? days.filter((d) => perDay.get(d)! >= 2).at(-1) ?? latestDate;
  const sameDay = matching.filter((a) => localDate(a) === date).sort((a, b) => a.startLocal.localeCompare(b.startLocal));
  return { date, latestDate, activities: sameDay };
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
