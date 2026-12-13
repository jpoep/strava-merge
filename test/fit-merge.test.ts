import { Decoder, Stream } from "@garmin/fitsdk";
import { describe, expect, it } from "vitest";
import { MergeError } from "../src/errors.ts";
import { decodeFit, mergeFits } from "../src/fit/merge.ts";
import { buildRideFit } from "./helpers/fit-fixtures.ts";

const T0 = new Date("2026-12-13T08:00:00Z");
const after = (s: number) => new Date(T0.getTime() + s * 1000);

function readBack(bytes: Uint8Array) {
  const decoder = new Decoder(Stream.fromBuffer(Buffer.from(bytes)));
  expect(decoder.checkIntegrity()).toBe(true);
  const { messages, errors } = decoder.read({ expandComponents: false, mergeHeartRates: false });
  expect(errors).toEqual([]);
  return messages;
}

describe("mergeFits", () => {
  const partA = { label: "A", bytes: buildRideFit({ start: T0, durationS: 600, speed: 10, power: 200, heartRate: 140, laps: 2 }) };
  // Second part starts after a 5 minute pause (e.g. Zwift crashed and was restarted).
  const partB = { label: "B", bytes: buildRideFit({ start: after(900), durationS: 300, speed: 8, power: 250, heartRate: 160 }) };

  it("produces a valid FIT file with all records, continuing distance", () => {
    const { bytes } = mergeFits([partA, partB]);
    const m = readBack(bytes);

    const records = m.recordMesgs!;
    expect(records).toHaveLength(601 + 301);
    const distances = records.map((r) => r.distance as number);
    for (let i = 1; i < distances.length; i++) expect(distances[i]!).toBeGreaterThanOrEqual(distances[i - 1]!);
    expect(distances.at(-1)).toBeCloseTo(600 * 10 + 300 * 8, 0);

    // timestamps strictly increasing across the join
    const ts = records.map((r) => (r.timestamp as Date).getTime());
    for (let i = 1; i < ts.length; i++) expect(ts[i]!).toBeGreaterThan(ts[i - 1]!);
  });

  it("keeps the first file's identity so Strava still sees a Zwift ride", () => {
    const m = readBack(mergeFits([partA, partB]).bytes);
    expect(m.fileIdMesgs).toHaveLength(1);
    expect(m.fileIdMesgs![0]).toMatchObject({ type: "activity", manufacturer: "zwift", timeCreated: T0 });
  });

  it("writes one recomputed session and activity", () => {
    const m = readBack(mergeFits([partA, partB]).bytes);
    expect(m.sessionMesgs).toHaveLength(1);
    expect(m.activityMesgs).toHaveLength(1);
    const s = m.sessionMesgs![0]!;
    expect(s).toMatchObject({
      sport: "cycling",
      subSport: "virtualActivity",
      startTime: T0,
      timestamp: after(1200),
      totalElapsedTime: 1200,
      totalTimerTime: 900,
      totalDistance: 600 * 10 + 300 * 8,
      maxPower: 250,
      maxHeartRate: 160,
      numLaps: 3,
      firstLapIndex: 0,
    });
    // timer-time weighted: (200*600 + 250*300) / 900
    expect(s.avgPower).toBe(217);
    expect(s.avgHeartRate).toBe(147);
    // can't be combined correctly -> dropped rather than wrong
    expect(s.normalizedPower).toBeUndefined();

    expect(m.activityMesgs![0]).toMatchObject({ numSessions: 1, totalTimerTime: 900, timestamp: after(1200) });
    // UTC offset of the original device (+1h) is preserved
    const a = m.activityMesgs![0]!;
    expect((a.localTimestamp as number) - Math.round((after(1200).getTime() - 631065600000) / 1000)).toBe(3600);
  });

  it("renumbers laps across parts", () => {
    const m = readBack(mergeFits([partA, partB]).bytes);
    expect(m.lapMesgs!.map((l) => l.messageIndex)).toEqual([0, 1, 2]);
  });

  it("keeps the timer stop/start events so the pause is not counted as moving time", () => {
    const m = readBack(mergeFits([partA, partB]).bytes);
    const timer = m.eventMesgs!.filter((e) => e.event === "timer").map((e) => e.eventType);
    expect(timer).toEqual(["start", "stopAll", "start", "stopAll"]);
  });

  it("orders parts by start time regardless of argument order", () => {
    const { summary } = mergeFits([partB, partA]);
    expect(summary.parts.map((p) => p.label)).toEqual(["A", "B"]);
    expect(summary).toMatchObject({ elapsedS: 1200, timerS: 900, records: 902, laps: 3, gapsS: [300], sport: "cycling" });
  });

  it("merges more than two parts", () => {
    const partC = { label: "C", bytes: buildRideFit({ start: after(1500), durationS: 60 }) };
    const { bytes, summary } = mergeFits([partA, partC, partB]);
    expect(summary.parts.map((p) => p.label)).toEqual(["A", "B", "C"]);
    expect(readBack(bytes).recordMesgs).toHaveLength(601 + 301 + 61);
  });

  it("carries developer fields over and dedupes their definitions", () => {
    const dev = { applicationId: Array.from({ length: 16 }, (_, i) => i), developerDataIndex: 0, name: "fooPower" };
    const a = { label: "A", bytes: buildRideFit({ start: T0, durationS: 10, developerField: dev }) };
    const b = { label: "B", bytes: buildRideFit({ start: after(20), durationS: 10, developerField: dev }) };
    const m = readBack(mergeFits([a, b]).bytes);
    expect(m.developerDataIdMesgs).toHaveLength(1);
    expect(m.fieldDescriptionMesgs).toHaveLength(1);
    expect(m.recordMesgs!.every((r) => r.developerFields?.[0] !== undefined)).toBe(true);
  });

  it("refuses conflicting developer data", () => {
    const a = buildRideFit({ start: T0, durationS: 10, developerField: { applicationId: Array(16).fill(1), developerDataIndex: 0, name: "x" } });
    const b = buildRideFit({ start: after(20), durationS: 10, developerField: { applicationId: Array(16).fill(2), developerDataIndex: 0, name: "y" } });
    expect(() => mergeFits([{ label: "A", bytes: a }, { label: "B", bytes: b }])).toThrow(/developer data index 0/);
  });

  it("refuses overlapping rides", () => {
    const overlapping = { label: "B", bytes: buildRideFit({ start: after(300), durationS: 600 }) };
    expect(() => mergeFits([partA, overlapping])).toThrow(MergeError);
    expect(() => mergeFits([partA, overlapping])).toThrow(/overlaps/);
  });

  it("refuses different sports", () => {
    const run = { label: "R", bytes: buildRideFit({ start: after(900), durationS: 60, sport: "running", subSport: "treadmill" }) };
    expect(() => mergeFits([partA, run])).toThrow(/different sports/);
  });

  it("refuses fewer than two files", () => {
    expect(() => mergeFits([partA])).toThrow(/at least two/);
  });

  it("refuses non-FIT and corrupt input", () => {
    expect(() => mergeFits([partA, { label: "gpx", bytes: new TextEncoder().encode("<gpx></gpx>") }])).toThrow(/gpx is not a FIT file/);
    const corrupt = partB.bytes.slice();
    corrupt[100] = corrupt[100]! ^ 0xff;
    expect(() => mergeFits([partA, { label: "bad", bytes: corrupt }])).toThrow(/bad is a corrupt FIT file/);
  });
});

describe("decodeFit", () => {
  it("reports start/end from the records", () => {
    const d = decodeFit({ label: "A", bytes: buildRideFit({ start: T0, durationS: 60 }) });
    expect(d.start).toEqual(T0);
    expect(d.end).toEqual(after(60));
    expect(d.recordCount).toBe(61);
  });
});

describe("GPS across Zwift worlds", () => {
  const RICHMOND = { lat: 37.54, lon: -77.43 };
  const INNSBRUCK = { lat: 47.26, lon: 11.39 };
  const a = { label: "Richmond", bytes: buildRideFit({ start: T0, durationS: 60, origin: RICHMOND }) };
  const b = { label: "Innsbruck", bytes: buildRideFit({ start: after(120), durationS: 60, origin: INNSBRUCK }) };

  it("reports the jump between worlds", () => {
    const { summary } = mergeFits([a, b]);
    expect(summary.jumpsKm[0]).toBeCloseTo(6972, -1); // Richmond → Innsbruck
    expect(summary.gpsDropped).toBe(false);
  });

  it("reports no meaningful jump within the same world", () => {
    const c = { label: "Richmond 2", bytes: buildRideFit({ start: after(120), durationS: 60, origin: RICHMOND }) };
    expect(mergeFits([a, c]).summary.jumpsKm[0]).toBeLessThan(1);
  });

  it("can drop all positions", () => {
    const m = readBack(mergeFits([a, b], { dropGps: true }).bytes);
    expect(m.recordMesgs!.some((r) => r.positionLat !== undefined || r.positionLong !== undefined)).toBe(false);
    expect(m.sessionMesgs![0]!.startPositionLat).toBeUndefined();
    expect(m.recordMesgs![0]!.power).toBe(200); // everything else stays
  });
});

describe("shiftS", () => {
  it("shifts every timestamp", () => {
    const a = { label: "A", bytes: buildRideFit({ start: T0, durationS: 10 }) };
    const b = { label: "B", bytes: buildRideFit({ start: after(20), durationS: 10 }) };
    const { bytes, summary } = mergeFits([a, b], { shiftS: 1 });
    const m = readBack(bytes);
    expect(m.recordMesgs![0]!.timestamp).toEqual(after(1));
    expect(m.sessionMesgs![0]!.startTime).toEqual(after(1));
    expect(m.fileIdMesgs![0]!.timeCreated).toEqual(after(1));
    expect(summary.start).toEqual(after(1));
  });
});

describe("developer field descriptions", () => {
  it("refuses the same field number with a different description", async () => {
    const { Encoder, Profile } = await import("@garmin/fitsdk");
    const app = Array(16).fill(7);
    const withUnits = (units: string, start: Date) => {
      // Same app + field number, different units → must not be merged silently.
      const bytes = buildRideFit({ start, durationS: 5, developerField: { applicationId: app, developerDataIndex: 0, name: "x" } });
      return units === "units" ? bytes : patchUnits(bytes, units, Encoder, Profile);
    };
    const a = { label: "A", bytes: withUnits("units", T0) };
    const b = { label: "B", bytes: withUnits("watts", after(20)) };
    expect(() => mergeFits([a, b])).toThrow(/describes developer field 0:0 differently/);
  });
});

/** Re-encodes a file with a different `units` in its field description. */
function patchUnits(bytes: Uint8Array, units: string, Encoder: typeof import("@garmin/fitsdk").Encoder, Profile: typeof import("@garmin/fitsdk").Profile) {
  const d = decodeFit({ label: "p", bytes });
  const enc = new Encoder();
  for (const dev of d.devFields) enc.addDeveloperField(dev.key, dev.developerDataIdMesg as never, { ...dev.fieldDescriptionMesg, units } as never);
  for (const m of d.messages) {
    const fields = m.num === Profile.MesgNum.FIELD_DESCRIPTION ? { ...m.fields, units } : m.fields;
    enc.onMesg(m.num, fields as never);
  }
  return enc.close();
}
