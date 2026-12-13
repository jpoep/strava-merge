import { readFileSync } from "node:fs";
import { Decoder, Stream } from "@garmin/fitsdk";
import { describe, expect, it } from "vitest";
import { decodeFit, mergeFits } from "../src/fit/merge.ts";
import { splitAtLap } from "./helpers/split-fit.ts";

/** Real Zwift ride, see test/fixtures/README.md. */
const REAL = new Uint8Array(readFileSync(new URL("./fixtures/zwift-turbo.fit", import.meta.url)));
const PAUSE_S = 240;

const read = (bytes: Uint8Array) => {
  const dec = new Decoder(Stream.fromBuffer(Buffer.from(bytes)));
  expect(dec.checkIntegrity()).toBe(true);
  const { messages, errors } = dec.read({ expandComponents: false, mergeHeartRates: false });
  expect(errors).toEqual([]);
  return messages;
};

describe("real Zwift file: split like a crash, then merge back", () => {
  const original = read(REAL);
  const [a, b] = splitAtLap(REAL, 7, PAUSE_S);
  const { bytes, summary } = mergeFits([
    { label: "part 2", bytes: b },
    { label: "part 1", bytes: a },
  ]);
  const merged = read(bytes);

  it("the split parts look like separate Zwift recordings", () => {
    const pa = decodeFit({ label: "a", bytes: a });
    const pb = decodeFit({ label: "b", bytes: b });
    expect(pa.recordCount + pb.recordCount).toBe(original.recordMesgs!.length);
    expect(pb.messages.find((m) => m.num === 20)!.fields.distance).toBeLessThan(20); // distance restarted
  });

  it("restores every record with continuous distance", () => {
    const o = original.recordMesgs!;
    const m = merged.recordMesgs!;
    expect(m).toHaveLength(o.length);
    const cut = (original.lapMesgs![7]!.startTime as Date).getTime();
    for (let i = 0; i < o.length; i++) {
      const shifted = (o[i]!.timestamp as Date).getTime() >= cut ? PAUSE_S * 1000 : 0;
      expect((m[i]!.timestamp as Date).getTime()).toBe((o[i]!.timestamp as Date).getTime() + shifted);
      expect(m[i]!.power).toBe(o[i]!.power);
      expect(m[i]!.heartRate).toBe(o[i]!.heartRate);
      expect(m[i]!.cadence).toBe(o[i]!.cadence);
      expect(m[i]!.positionLat).toBe(o[i]!.positionLat);
      expect(m[i]!.distance as number).toBeCloseTo(o[i]!.distance as number, 1);
    }
  });

  it("keeps Zwift's identity, all laps, and one device", () => {
    expect(merged.fileIdMesgs![0]).toMatchObject({ manufacturer: "zwift", type: "activity" });
    expect(merged.deviceInfoMesgs).toHaveLength(1);
    expect(merged.lapMesgs).toHaveLength(16);
    expect(merged.lapMesgs!.map((l) => l.messageIndex)).toEqual([...Array(16).keys()]);
  });

  it("summarises the ride like the original, plus the pause", () => {
    const s = merged.sessionMesgs![0]!;
    expect(s.sport).toBe("cycling");
    expect(s.subSport).toBe("virtualActivity");
    expect(s.numLaps).toBe(16);
    expect(s.totalDistance as number).toBeCloseTo(28286.15, 0);
    expect(summary.gapsS).toEqual([PAUSE_S + 1]);
    expect(summary.jumpsKm[0]).toBeLessThan(0.1); // same world
    // Zwift writes localTimestamp 0 (= unknown); we must not turn that into garbage.
    expect(merged.activityMesgs![0]!.localTimestamp).toBeUndefined();
  });
});
