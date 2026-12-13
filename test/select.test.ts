import { describe, expect, it } from "vitest";
import { mergedDescription, mergedName, selectSameDay, type ActivitySummary } from "../src/select.ts";

let nextId = 1;
const act = (startLocal: string, sportType = "VirtualRide", name = "Zwift - Watopia"): ActivitySummary => ({
  id: String(nextId++),
  name,
  sportType,
  startLocal,
  elapsedS: 3600,
  movingS: 3500,
  distanceM: 30000,
});

describe("selectSameDay", () => {
  const a1 = act("2026-12-12T18:00:00");
  const b1 = act("2026-12-13T09:30:00");
  const run = act("2026-12-13T12:00:00", "Run");
  const b2 = act("2026-12-13T08:00:00");
  const all = [b1, run, a1, b2];

  it("picks the most recent day with at least two virtual rides, oldest first", () => {
    expect(selectSameDay(all)).toEqual({ date: "2026-12-13", latestDate: "2026-12-13", activities: [b2, b1] });
  });

  it("skips a later day with a single ride but reports it", () => {
    const single = act("2026-12-14T08:00:00");
    expect(selectSameDay([single, ...all])).toEqual({ date: "2026-12-13", latestDate: "2026-12-14", activities: [b2, b1] });
  });

  it("falls back to the latest day when no day has two rides", () => {
    expect(selectSameDay([a1])).toEqual({ date: "2026-12-12", latestDate: "2026-12-12", activities: [a1] });
  });

  it("uses the local date, not UTC", () => {
    // 00:30 local on the 14th is still the 13th in UTC for UTC+1 users; we must group by local date.
    const late1 = act("2026-12-14T00:30:00");
    const late2 = act("2026-12-14T01:10:00");
    expect(selectSameDay([...all, late2, late1])).toEqual({ date: "2026-12-14", latestDate: "2026-12-14", activities: [late1, late2] });
  });

  it("honours an explicit date", () => {
    expect(selectSameDay(all, { date: "2026-12-12" })).toEqual({ date: "2026-12-12", latestDate: "2026-12-13", activities: [a1] });
    expect(selectSameDay(all, { date: "2026-01-01" })).toEqual({ date: "2026-01-01", latestDate: "2026-12-13", activities: [] });
  });

  it("honours custom sport types", () => {
    const vrun1 = act("2026-12-10T07:00:00", "VirtualRun");
    const vrun2 = act("2026-12-10T07:40:00", "VirtualRun");
    expect(selectSameDay([...all, vrun2, vrun1], { sportTypes: ["VirtualRun"] })).toEqual({
      date: "2026-12-10",
      latestDate: "2026-12-10",
      activities: [vrun1, vrun2],
    });
  });

  it("returns undefined when nothing matches", () => {
    expect(selectSameDay([run])).toBeUndefined();
  });
});

describe("mergedName", () => {
  it("uses the first non-empty name", () => {
    expect(mergedName([act("2026-12-13T08:00:00", "VirtualRide", "  "), act("2026-12-13T09:00:00", "VirtualRide", "Zwift - London")])).toBe("Zwift - London");
    expect(mergedName([act("2026-12-13T08:00:00", "VirtualRide", "")])).toBe("Merged ride");
  });
});

describe("mergedDescription", () => {
  it("joins distinct non-empty descriptions", () => {
    const a = { ...act("2026-12-13T08:00:00"), description: "Crashed :(" };
    const b = { ...act("2026-12-13T09:00:00"), description: "  " };
    const c = { ...act("2026-12-13T10:00:00"), description: "Crashed :(" };
    const d = { ...act("2026-12-13T11:00:00"), description: "Finished" };
    expect(mergedDescription([a, b, c, d])).toBe("Crashed :(\n\nFinished");
    expect(mergedDescription([b])).toBeUndefined();
  });
});
