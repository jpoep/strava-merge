/**
 * Merges several FIT activity files (e.g. a Zwift ride that was split in two
 * because the game crashed) into one FIT activity file.
 *
 * Strategy, in one paragraph: decode every file losslessly-enough (no
 * component expansion, no HR merging, so the messages stay as they were in the
 * file), order the files by start time, then stream all their data messages
 * into one encoder. Cumulative record fields (distance, …) of later files are
 * shifted so they continue where the previous file ended. Laps are kept (each
 * source file contributes its own laps) and renumbered. The per-file session
 * and activity summaries are replaced by one recomputed session + activity.
 * Settings-like messages without a timestamp (user profile, zones, …) are taken
 * from the first file only.
 *
 * Anything we can't merge safely (overlapping rides, different sports,
 * multi-session files, conflicting developer data) throws a MergeError instead
 * of producing a subtly broken file.
 */
import { Decoder, Encoder, Profile, Stream, Utils, type Mesg } from "@garmin/fitsdk";
import { MergeError } from "../errors.ts";

type Fields = Record<string, unknown>;
interface Message {
  num: number;
  fields: Fields;
}
interface DevField {
  key: number;
  developerDataIdMesg: Fields;
  fieldDescriptionMesg: Fields;
}

export interface FitInput {
  /** Human readable name used in error messages (e.g. file name or activity id). */
  label: string;
  bytes: Uint8Array;
}

export interface DecodedFit {
  label: string;
  messages: Message[];
  devFields: DevField[];
  session: Fields;
  activity: Fields | undefined;
  start: Date;
  end: Date;
  recordCount: number;
}

export interface MergeSummary {
  parts: { label: string; start: Date; end: Date; records: number }[];
  start: Date;
  end: Date;
  elapsedS: number;
  timerS: number;
  distanceM: number | undefined;
  records: number;
  laps: number;
  /** Pause between consecutive parts, in seconds. */
  gapsS: number[];
  /**
   * Straight-line distance (km) between where one part's GPS track ends and the
   * next one starts. Large values mean different Zwift worlds: Strava will draw
   * a line across the map between them. Undefined if a part has no GPS.
   */
  jumpsKm: (number | undefined)[];
  gpsDropped: boolean;
  sport: string;
  subSport: string | undefined;
}

export interface MergeResult {
  bytes: Uint8Array;
  summary: MergeSummary;
}

function mesgNum(name: string): number {
  const n = Profile.MesgNum[name];
  if (n === undefined) throw new Error(`FIT SDK no longer defines MesgNum.${name}`);
  return n;
}
const M = {
  FILE_ID: mesgNum("FILE_ID"),
  FILE_CREATOR: mesgNum("FILE_CREATOR"),
  SESSION: mesgNum("SESSION"),
  ACTIVITY: mesgNum("ACTIVITY"),
  LAP: mesgNum("LAP"),
  RECORD: mesgNum("RECORD"),
  HRV: mesgNum("HRV"),
  DEVICE_INFO: mesgNum("DEVICE_INFO"),
  DEVELOPER_DATA_ID: mesgNum("DEVELOPER_DATA_ID"),
  FIELD_DESCRIPTION: mesgNum("FIELD_DESCRIPTION"),
} as const;

/** Record fields that count up from zero within one file and must continue across files. */
const CUMULATIVE_RECORD_FIELDS = ["distance", "accumulatedPower", "totalCycles"] as const;

/** Data messages without a timestamp that still belong to every part. */
const UNTIMED_DATA_MESSAGES = new Set<number>([M.HRV]);

const DECODE_OPTIONS = {
  applyScaleAndOffset: true,
  expandSubFields: false,
  expandComponents: false,
  convertTypesToStrings: true,
  convertDateTimesToDates: true,
  includeUnknownData: false,
  mergeHeartRates: false,
} as const;

export function decodeFit({ label, bytes }: FitInput): DecodedFit {
  const stream = Stream.fromBuffer(Buffer.from(bytes));
  if (!Decoder.isFIT(stream)) throw new MergeError(`${label} is not a FIT file.`);
  const decoder = new Decoder(stream);
  if (!decoder.checkIntegrity()) throw new MergeError(`${label} is a corrupt FIT file (integrity/CRC check failed).`);

  const messages: Message[] = [];
  const devFields: DevField[] = [];
  const { errors } = decoder.read({
    ...DECODE_OPTIONS,
    mesgListener: (num, mesg) => messages.push({ num, fields: mesg as Fields }),
    fieldDescriptionListener: (key, developerDataIdMesg, fieldDescriptionMesg) =>
      devFields.push({ key, developerDataIdMesg: developerDataIdMesg as Fields, fieldDescriptionMesg: fieldDescriptionMesg as Fields }),
  });
  if (errors.length > 0) {
    throw new MergeError(`${label} could not be decoded: ${errors.map((e) => e.message).join("; ")}`);
  }

  const sessions = messages.filter((m) => m.num === M.SESSION);
  if (sessions.length !== 1) {
    throw new MergeError(`${label} has ${sessions.length} sessions; only single-session activity files can be merged.`);
  }
  const session = sessions[0]!.fields;
  const activity = messages.find((m) => m.num === M.ACTIVITY)?.fields;

  const recordTimes = messages
    .filter((m) => m.num === M.RECORD)
    .map((m) => m.fields.timestamp)
    .filter((t): t is Date => t instanceof Date);
  const start = recordTimes[0] ?? asDate(session.startTime);
  const end = recordTimes.at(-1) ?? asDate(session.timestamp);
  if (!start || !end) throw new MergeError(`${label} has neither records nor session start/end times.`);

  return { label, messages, devFields, session, activity, start, end, recordCount: recordTimes.length };
}

export interface MergeOptions {
  /** Remove all positions (map + segments) from the merged file. */
  dropGps?: boolean;
  /** Shift every timestamp by this many seconds (to get past Strava's start-time duplicate check). */
  shiftS?: number;
}

/** Fields that carry a position; removed by `dropGps`. */
const POSITION_FIELD = /^(positionLat|positionLong|startPositionLat|startPositionLong|endPositionLat|endPositionLong|necLat|necLong|swcLat|swcLong|gpsAccuracy)$/;

export function mergeFits(inputs: FitInput[], options: MergeOptions = {}): MergeResult {
  if (inputs.length < 2) throw new MergeError(`Need at least two FIT files to merge, got ${inputs.length}.`);
  const parts = inputs.map(decodeFit).sort((a, b) => a.start.getTime() - b.start.getTime());

  const first = parts[0]!;
  const sport = String(first.session.sport);
  const subSport = first.session.subSport === undefined ? undefined : String(first.session.subSport);
  for (const p of parts) {
    if (String(p.session.sport) !== sport || String(p.session.subSport) !== String(subSport)) {
      throw new MergeError(
        `Cannot merge different sports: ${first.label} is ${sport}/${subSport}, ${p.label} is ${p.session.sport}/${p.session.subSport}.`,
      );
    }
  }
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1]!;
    const cur = parts[i]!;
    if (cur.start.getTime() < prev.end.getTime()) {
      throw new MergeError(
        `${prev.label} (${prev.start.toISOString()}–${prev.end.toISOString()}) overlaps ${cur.label} ` +
          `(${cur.start.toISOString()}–${cur.end.toISOString()}). Overlapping rides can't be merged.`,
      );
    }
  }

  const encoder = new Encoder();
  const shiftMs = (options.shiftS ?? 0) * 1000;
  const shift = (fields: Fields): Fields =>
    shiftMs === 0
      ? fields
      : Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v instanceof Date ? new Date(v.getTime() + shiftMs) : v]));
  const write = (num: number, fields: Fields) => encoder.onMesg(num, shift(fields) as Mesg);

  // Developer fields: keep one global key per (developerDataIndex, fieldDefinitionNumber).
  const devKeyById = new Map<string, number>();
  const devDescById = new Map<string, string>();
  const appByDevIndex = new Map<number, string>();
  const writtenDevMessages = new Set<string>();

  const offsets: Record<string, number> = Object.fromEntries(CUMULATIVE_RECORD_FIELDS.map((f) => [f, 0]));
  let lapIndex = 0;

  parts.forEach((part, partIndex) => {
    const keyMap = new Map<number, number>();
    for (const d of part.devFields) {
      const devIndex = Number(d.developerDataIdMesg.developerDataIndex);
      const app = JSON.stringify(d.developerDataIdMesg.applicationId ?? null);
      const knownApp = appByDevIndex.get(devIndex);
      if (knownApp !== undefined && knownApp !== app) {
        throw new MergeError(
          `${part.label} uses developer data index ${devIndex} for a different app than an earlier part; merging that is not supported.`,
        );
      }
      appByDevIndex.set(devIndex, app);
      const id = `${devIndex}:${d.fieldDescriptionMesg.fieldDefinitionNumber}`;
      const { key: _key, ...desc } = d.fieldDescriptionMesg;
      const descJson = JSON.stringify(desc, Object.keys(desc).sort());
      const knownDesc = devDescById.get(id);
      if (knownDesc !== undefined && knownDesc !== descJson) {
        throw new MergeError(`${part.label} describes developer field ${id} differently than an earlier part; merging that is not supported.`);
      }
      devDescById.set(id, descJson);
      let newKey = devKeyById.get(id);
      if (newKey === undefined) {
        newKey = devKeyById.size;
        devKeyById.set(id, newKey);
        encoder.addDeveloperField(newKey, d.developerDataIdMesg as Mesg, d.fieldDescriptionMesg as Mesg);
      }
      keyMap.set(d.key, newKey);
    }

    const lastSeen: Record<string, number> = {};

    for (const { num, fields: original } of part.messages) {
      if (num === M.SESSION || num === M.ACTIVITY) continue; // replaced by merged summaries below
      if (num === M.DEVELOPER_DATA_ID || num === M.FIELD_DESCRIPTION) {
        const id =
          num === M.DEVELOPER_DATA_ID
            ? `id:${original.developerDataIndex}`
            : `fd:${original.developerDataIndex}:${original.fieldDefinitionNumber}`;
        if (!writtenDevMessages.has(id)) {
          writtenDevMessages.add(id);
          write(num, original);
        }
        continue;
      }
      const isTimed = original.timestamp !== undefined;
      if (partIndex > 0 && !isTimed && !UNTIMED_DATA_MESSAGES.has(num)) continue; // settings: first file only
      // Every part describes the same recording device (Zwift even stamps it with a bogus 2015 date); keep one.
      if (partIndex > 0 && num === M.DEVICE_INFO && original.deviceIndex === "creator") continue;

      const fields: Fields = { ...original };
      if (num === M.RECORD) {
        for (const f of CUMULATIVE_RECORD_FIELDS) {
          const v = fields[f];
          if (typeof v === "number") {
            lastSeen[f] = v;
            fields[f] = v + offsets[f]!;
          }
        }
      }
      if (num === M.LAP) fields.messageIndex = lapIndex++;
      if (original.developerFields) fields.developerFields = remapDevFields(original.developerFields as Fields, keyMap, part.label);
      if (options.dropGps) for (const k of Object.keys(fields)) if (POSITION_FIELD.test(k)) delete fields[k];
      write(num, fields);
    }

    for (const f of CUMULATIVE_RECORD_FIELDS) offsets[f]! += lastSeen[f] ?? 0;
  });

  const session = mergeSessions(parts.map((p) => p.session), lapIndex);
  if (options.dropGps) for (const k of Object.keys(session)) if (POSITION_FIELD.test(k)) delete session[k];
  write(M.SESSION, session);
  write(M.ACTIVITY, mergeActivity(parts, session));

  const at = (d: Date) => new Date(d.getTime() + shiftMs);
  const summary: MergeSummary = {
    parts: parts.map((p) => ({ label: p.label, start: at(p.start), end: at(p.end), records: p.recordCount })),
    start: at(first.start),
    end: at(parts.at(-1)!.end),
    elapsedS: session.totalElapsedTime as number,
    timerS: session.totalTimerTime as number,
    distanceM: typeof session.totalDistance === "number" ? session.totalDistance : undefined,
    records: parts.reduce((n, p) => n + p.recordCount, 0),
    laps: lapIndex,
    gapsS: parts.slice(1).map((p, i) => (p.start.getTime() - parts[i]!.end.getTime()) / 1000),
    jumpsKm: parts.slice(1).map((p, i) => {
      const from = trackEnds(parts[i]!).last;
      const to = trackEnds(p).first;
      return from && to ? haversineKm(from, to) : undefined;
    }),
    gpsDropped: !!options.dropGps,
    sport,
    subSport,
  };
  const bytes = encoder.close();
  selfCheck(bytes, summary.records);
  return { bytes, summary };
}

/**
 * Re-reads the merged file before anyone deletes the originals: the encoder
 * silently skips fields it doesn't know, so verify what actually got written.
 */
function selfCheck(bytes: Uint8Array, expectedRecords: number): void {
  let merged: DecodedFit;
  try {
    merged = decodeFit({ label: "merged file", bytes });
  } catch (e) {
    throw new MergeError(`Self-check of the merged file failed: ${(e as Error).message}`, "This is a bug in src/fit/merge.ts.", { cause: e });
  }
  const fail = (what: string) => {
    throw new MergeError(`Self-check of the merged file failed: ${what}`, "This is a bug in src/fit/merge.ts.");
  };
  if (merged.recordCount !== expectedRecords) fail(`${merged.recordCount} records written, expected ${expectedRecords}`);
  let prev = -Infinity;
  for (const m of merged.messages) {
    if (m.num !== M.RECORD || !(m.fields.timestamp instanceof Date)) continue;
    const t = m.fields.timestamp.getTime();
    if (t < prev) fail(`record timestamps go backwards at ${m.fields.timestamp.toISOString()}`);
    prev = t;
  }
}

function remapDevFields(devFields: Fields, keyMap: Map<number, number>, label: string): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries(devFields)) {
    const newKey = keyMap.get(Number(k));
    if (newKey === undefined) throw new MergeError(`${label} has a developer field value without a field description (key ${k}).`);
    out[newKey] = v;
  }
  return out;
}

// ---- session / activity summaries -------------------------------------------

const SUM_FIELDS = [
  "totalTimerTime",
  "totalDistance",
  "totalCalories",
  "totalFatCalories",
  "totalAscent",
  "totalDescent",
  "totalWork",
  "totalCycles",
  "totalMovingTime",
];
const MAX_FIELDS = [
  "maxSpeed",
  "enhancedMaxSpeed",
  "maxHeartRate",
  "maxCadence",
  "maxPower",
  "maxAltitude",
  "enhancedMaxAltitude",
  "maxTemperature",
];
const MIN_FIELDS = ["minHeartRate", "minAltitude", "enhancedMinAltitude", "minTemperature"];
/** Averaged weighted by timer time. */
const AVG_FIELDS = [
  "avgSpeed",
  "enhancedAvgSpeed",
  "avgHeartRate",
  "avgCadence",
  "avgPower",
  "avgTemperature",
  "avgAltitude",
  "enhancedAvgAltitude",
];
/** Integer-typed in the FIT profile; averages must be rounded. */
const INTEGER_AVG_FIELDS = new Set(["avgHeartRate", "avgCadence", "avgPower", "avgTemperature"]);
const FIRST_FIELDS = ["sport", "subSport", "event", "eventType", "trigger", "startTime", "startPositionLat", "startPositionLong", "thresholdPower", "sportProfileName"];
const LAST_FIELDS = ["endPositionLat", "endPositionLong"];

/**
 * Builds the merged session. Fields we can't combine correctly (normalized
 * power, TSS, time-in-zone arrays, …) are deliberately dropped; Strava
 * recomputes those from the records anyway.
 */
export function mergeSessions(sessions: Fields[], numLaps: number): Fields {
  const first = sessions[0]!;
  const last = sessions.at(-1)!;
  const nums = (f: string) => sessions.map((s) => s[f]).filter((v): v is number => typeof v === "number");
  const out: Fields = {};

  for (const f of FIRST_FIELDS) if (first[f] !== undefined) out[f] = first[f];
  for (const f of LAST_FIELDS) if (last[f] !== undefined) out[f] = last[f];
  for (const f of SUM_FIELDS) {
    const v = nums(f);
    if (v.length) out[f] = v.reduce((a, b) => a + b, 0);
  }
  for (const f of MAX_FIELDS) {
    const v = nums(f);
    if (v.length) out[f] = Math.max(...v);
  }
  for (const f of MIN_FIELDS) {
    const v = nums(f);
    if (v.length) out[f] = Math.min(...v);
  }
  for (const f of AVG_FIELDS) {
    let weighted = 0;
    let weight = 0;
    for (const s of sessions) {
      const v = s[f];
      if (typeof v !== "number") continue;
      const w = typeof s.totalTimerTime === "number" && s.totalTimerTime > 0 ? s.totalTimerTime : 1;
      weighted += v * w;
      weight += w;
    }
    if (weight > 0) out[f] = INTEGER_AVG_FIELDS.has(f) ? Math.round(weighted / weight) : weighted / weight;
  }

  const start = asDate(first.startTime);
  const lastStart = asDate(last.startTime);
  const end = asDate(last.timestamp);
  if (!start || !end) throw new MergeError("A session is missing its start time or timestamp.");
  const lastEnd =
    lastStart && typeof last.totalElapsedTime === "number" ? new Date(lastStart.getTime() + last.totalElapsedTime * 1000) : end;

  out.messageIndex = 0;
  out.timestamp = end;
  out.totalElapsedTime = (lastEnd.getTime() - start.getTime()) / 1000;
  out.firstLapIndex = 0;
  out.numLaps = numLaps;
  return out;
}

function mergeActivity(parts: DecodedFit[], session: Fields): Fields {
  const timestamp = session.timestamp as Date;
  const out: Fields = {
    timestamp,
    totalTimerTime: session.totalTimerTime,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  };
  // Keep the device's UTC offset: local_timestamp is a plain FIT-epoch number in local time.
  // Zwift writes 0 here, which is no offset at all, so only carry plausible offsets over.
  const a = parts[0]!.activity;
  const aTs = asDate(a?.timestamp);
  if (a && aTs && typeof a.localTimestamp === "number") {
    const utcOffsetS = a.localTimestamp - toFitSeconds(aTs);
    if (Math.abs(utcOffsetS) <= MAX_UTC_OFFSET_S) out.localTimestamp = toFitSeconds(timestamp) + utcOffsetS;
  }
  return out;
}

type LatLon = { lat: number; lon: number };
const SEMICIRCLE_TO_DEG = 180 / 2 ** 31;

function trackEnds(part: DecodedFit): { first?: LatLon; last?: LatLon } {
  const points = part.messages
    .filter((m) => m.num === M.RECORD && typeof m.fields.positionLat === "number" && typeof m.fields.positionLong === "number")
    .map((m) => ({ lat: (m.fields.positionLat as number) * SEMICIRCLE_TO_DEG, lon: (m.fields.positionLong as number) * SEMICIRCLE_TO_DEG }));
  return { first: points[0], last: points.at(-1) };
}

export function haversineKm(a: LatLon, b: LatLon): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const MAX_UTC_OFFSET_S = 14 * 3600;
const toFitSeconds = (d: Date) => Math.round((d.getTime() - Utils.FIT_EPOCH_MS) / 1000);
const asDate = (v: unknown): Date | undefined => (v instanceof Date ? v : undefined);
