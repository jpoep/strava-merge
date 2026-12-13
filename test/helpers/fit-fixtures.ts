import { Encoder, Profile, type Mesg } from "@garmin/fitsdk";

/**
 * Builds synthetic FIT activity files shaped like the ones Zwift uploads to
 * Strava (manufacturer "zwift", sub sport "virtualActivity", 1 Hz records with
 * virtual GPS, power, HR, cadence). Used by the merge tests so they don't
 * depend on anyone's private ride data.
 */
export interface RideSpec {
  start: Date;
  durationS: number;
  /** Constant speed in m/s; distance grows linearly. */
  speed?: number;
  power?: number;
  heartRate?: number;
  sport?: string;
  subSport?: string;
  manufacturer?: string;
  /** Start coordinates in degrees (default: Watopia). */
  origin?: { lat: number; lon: number };
  /** Number of equally long laps. */
  laps?: number;
  /** Adds a developer field (e.g. a Connect IQ app) to every record. */
  developerField?: { applicationId: number[]; developerDataIndex: number; name: string };
}

const LAT0 = -11.64; // Watopia-ish
const LON0 = 166.95;
const toSemicircles = (deg: number) => Math.round((deg * 2 ** 31) / 180);

export function buildRideFit(spec: RideSpec): Uint8Array {
  const {
    start,
    durationS,
    speed = 9,
    power = 200,
    heartRate = 140,
    sport = "cycling",
    subSport = "virtualActivity",
    manufacturer = "zwift",
    laps = 1,
    developerField,
    origin = { lat: LAT0, lon: LON0 },
  } = spec;
  const end = new Date(start.getTime() + durationS * 1000);
  const at = (s: number) => new Date(start.getTime() + s * 1000);

  const encoder = new Encoder();
  // The SDK types messages loosely (`Mesg`); field names are validated at runtime by the encoder.
  const write = (mesgNum: number | undefined, mesg: Record<string, unknown>) => encoder.onMesg(mesgNum!, mesg as Mesg);
  write(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer,
    product: 0,
    serialNumber: 1234567,
    timeCreated: start,
  });
  write(Profile.MesgNum.DEVICE_INFO, {
    timestamp: start,
    deviceIndex: "creator",
    manufacturer,
    product: 0,
    softwareVersion: 5.62,
  });

  if (developerField) {
    const devId = {
      developerDataIndex: developerField.developerDataIndex,
      applicationId: developerField.applicationId,
      applicationVersion: 1,
    };
    const fieldDesc = {
      developerDataIndex: developerField.developerDataIndex,
      fieldDefinitionNumber: 0,
      fitBaseTypeId: 132, // uint16
      fieldName: developerField.name,
      units: "units",
    };
    write(Profile.MesgNum.DEVELOPER_DATA_ID, devId);
    write(Profile.MesgNum.FIELD_DESCRIPTION, fieldDesc);
    encoder.addDeveloperField(0, devId as Mesg, fieldDesc as Mesg);
  }

  write(Profile.MesgNum.EVENT, { timestamp: start, event: "timer", eventType: "start", timerTrigger: "manual" });

  for (let s = 0; s <= durationS; s++) {
    const record: Record<string, unknown> = {
      timestamp: at(s),
      positionLat: toSemicircles(origin.lat + s * 0.00001),
      positionLong: toSemicircles(origin.lon + s * 0.00001),
      distance: s * speed,
      speed,
      power,
      heartRate,
      cadence: 85,
      altitude: 10 + (s % 50),
    };
    if (developerField) record.developerFields = { 0: s % 100 };
    write(Profile.MesgNum.RECORD, record);
  }

  write(Profile.MesgNum.EVENT, { timestamp: end, event: "timer", eventType: "stopAll", timerTrigger: "manual" });

  const lapLen = durationS / laps;
  for (let i = 0; i < laps; i++) {
    const lapStart = at(i * lapLen);
    const lapEnd = at((i + 1) * lapLen);
    write(Profile.MesgNum.LAP, {
      messageIndex: i,
      timestamp: lapEnd,
      startTime: lapStart,
      totalElapsedTime: lapLen,
      totalTimerTime: lapLen,
      totalDistance: lapLen * speed,
      avgPower: power,
      maxPower: power,
      avgHeartRate: heartRate,
      maxHeartRate: heartRate,
      sport,
      subSport,
      event: "lap",
      eventType: "stop",
    });
  }

  write(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    timestamp: end,
    startTime: start,
    totalElapsedTime: durationS,
    totalTimerTime: durationS,
    totalDistance: durationS * speed,
    totalCalories: Math.round((power * durationS) / 1000),
    totalAscent: 100,
    avgSpeed: speed,
    maxSpeed: speed,
    avgPower: power,
    maxPower: power,
    normalizedPower: power,
    avgHeartRate: heartRate,
    maxHeartRate: heartRate,
    avgCadence: 85,
    maxCadence: 85,
    sport,
    subSport,
    firstLapIndex: 0,
    numLaps: laps,
    event: "session",
    eventType: "stop",
    trigger: "activityEnd",
  });

  write(Profile.MesgNum.ACTIVITY, {
    timestamp: end,
    totalTimerTime: durationS,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
    // FIT local_date_time: UTC+1
    localTimestamp: Math.round((end.getTime() - 631065600000) / 1000) + 3600,
  });

  return encoder.close();
}
