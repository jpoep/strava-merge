import { Encoder, Profile, type Mesg } from "@garmin/fitsdk";
import { decodeFit } from "../../src/fit/merge.ts";

type Fields = Record<string, unknown>;
const N = Profile.MesgNum as Record<string, number>;

/**
 * Simulates what happens when Zwift crashes mid-ride and you start again:
 * splits a single-session FIT file at the start of lap `lapIndex` into two
 * standalone files. The second part starts `pauseS` seconds later and its
 * distance restarts at 0, exactly like a fresh Zwift recording.
 */
export function splitAtLap(bytes: Uint8Array, lapIndex: number, pauseS: number): [Uint8Array, Uint8Array] {
  const d = decodeFit({ label: "split-input", bytes });
  const of = (name: string) => d.messages.filter((m) => m.num === N[name]).map((m) => m.fields);
  const fileId = of("FILE_ID")[0]!;
  const deviceInfo = of("DEVICE_INFO");
  const records = of("RECORD");
  const laps = of("LAP");
  const cut = laps[lapIndex]!.startTime as Date;
  const before = records.filter((r) => (r.timestamp as Date) < cut);
  const after = records.filter((r) => (r.timestamp as Date) >= cut);
  const distanceAtCut = before.at(-1)!.distance as number;
  const shift = (r: Fields): Fields =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? new Date(v.getTime() + pauseS * 1000) : v]));

  const partB = after.map((r) => ({ ...shift(r), distance: (r.distance as number) - distanceAtCut }));
  return [
    encodePart(fileId, deviceInfo, before, laps.slice(0, lapIndex), d.session, 0),
    encodePart({ ...fileId, timeCreated: new Date(cut.getTime() + pauseS * 1000) }, deviceInfo, partB, laps.slice(lapIndex).map(shift), d.session, 0),
  ];
}

function encodePart(fileId: Fields, deviceInfo: Fields[], records: Fields[], laps: Fields[], session: Fields, localTimestamp: number) {
  const enc = new Encoder();
  const w = (name: string, f: Fields) => enc.onMesg(N[name]!, f as Mesg);
  const start = records[0]!.timestamp as Date;
  const end = records.at(-1)!.timestamp as Date;
  const elapsed = (end.getTime() - start.getTime()) / 1000;
  w("FILE_ID", fileId);
  for (const di of deviceInfo) w("DEVICE_INFO", di);
  w("EVENT", { timestamp: start, event: "timer", eventType: "start" });
  for (const r of records) w("RECORD", r);
  w("EVENT", { timestamp: end, event: "timer", eventType: "stopAll" });
  laps.forEach((l, i) => w("LAP", { ...l, messageIndex: i }));
  w("SESSION", {
    timestamp: end,
    startTime: start,
    totalElapsedTime: elapsed,
    totalTimerTime: elapsed,
    totalDistance: records.at(-1)!.distance,
    sport: session.sport,
    subSport: session.subSport,
    firstLapIndex: 0,
    numLaps: laps.length,
    event: "session",
    eventType: "stop",
    trigger: "activityEnd",
  });
  w("ACTIVITY", { timestamp: end, totalTimerTime: elapsed, localTimestamp, numSessions: 1, type: "manual", event: "activity", eventType: "stop" });
  return enc.close();
}
