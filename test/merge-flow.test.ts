import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import { AppError, DuplicateUploadError } from "../src/errors.ts";
import { decodeFit } from "../src/fit/merge.ts";
import { runMerge, type ActivityDetails, type StravaClient, type Ui } from "../src/merge-flow.ts";
import type { ActivitySummary } from "../src/select.ts";
import { buildRideFit } from "./helpers/fit-fixtures.ts";

const activity = (id: string, startLocal: string, sportType = "VirtualRide"): ActivitySummary => ({
  id,
  name: `Zwift ride ${id}`,
  sportType,
  startLocal,
  elapsedS: 600,
  movingS: 600,
  distanceM: 6000,
});

class FakeStrava implements StravaClient {
  calls: string[] = [];
  files = new Map<string, Uint8Array>();
  failDeleteOf?: string;
  failUpload = false;
  uploadErrors: Error[] = [];
  uploaded?: { bytes: Uint8Array };
  details?: ActivityDetails;
  uploadedActivityId = "999";
  failUpdate = false;
  activities: ActivitySummary[];
  constructor(activities: ActivitySummary[]) {
    this.activities = activities;
  }
  async listRecentActivities() {
    this.calls.push("list");
    return this.activities;
  }
  async downloadOriginal(id: string) {
    this.calls.push(`download ${id}`);
    const f = this.files.get(id);
    if (!f) throw new Error(`no file for ${id}`);
    return f;
  }
  async deleteActivity(id: string) {
    this.calls.push(`delete ${id}`);
    if (id === this.failDeleteOf) throw new Error("HTTP 500");
  }
  async uploadFit(bytes: Uint8Array) {
    this.calls.push("upload");
    if (this.failUpload) throw new AppError("Upload 555 was not processed within 180s.", "Check the training page — the activity may still appear.");
    const queued = this.uploadErrors.shift();
    if (queued) throw queued;
    this.uploaded = { bytes };
    return { activityId: this.uploadedActivityId };
  }
  async updateActivity(id: string, details: ActivityDetails) {
    this.calls.push(`update ${id} ${details.name}`);
    if (this.failUpdate) throw new Error("name did not stick");
    this.details = details;
  }
  activityUrl(id: string) {
    return `https://www.strava.com/activities/${id}`;
  }
}

class FakeUi implements Ui {
  log: string[] = [];
  confirmAnswer = true;
  deselect: string[] = [];
  info = (m: string) => void this.log.push(m);
  warn = (m: string) => void this.log.push(`WARN ${m}`);
  async chooseActivities(c: ActivitySummary[]) {
    return c.filter((a) => !this.deselect.includes(a.id));
  }
  questions: string[] = [];
  answers: Record<string, boolean> = {};
  nameAnswer?: string;
  async confirm(q: string) {
    this.questions.push(q);
    return this.answers[q] ?? this.confirmAnswer;
  }
  async askName(defaultName: string) {
    return this.nameAnswer ?? defaultName;
  }
}

let backupsDir: string;
let strava: FakeStrava;
let ui: FakeUi;
const opts = () => ({ backupsDir, now: () => new Date("2026-12-13T20:00:00Z") });

beforeEach(async () => {
  backupsDir = await mkdtemp(join(tmpdir(), "strava-merge-flow-"));
  strava = new FakeStrava([
    activity("3", "2026-12-13T09:15:00"),
    activity("2", "2026-12-13T08:00:00"),
    activity("1", "2026-12-12T08:00:00"),
  ]);
  strava.files.set("2", buildRideFit({ start: new Date("2026-12-13T07:00:00Z"), durationS: 600 }));
  strava.files.set("3", buildRideFit({ start: new Date("2026-12-13T08:15:00Z"), durationS: 600 }));
  ui = new FakeUi();
});

describe("runMerge", () => {
  it("backs up, deletes the parts and uploads the merged ride, in that order", async () => {
    const out = await runMerge(strava, ui, opts());
    expect(strava.calls).toEqual(["list", "download 2", "download 3", "delete 2", "delete 3", "upload", "update 999 Zwift ride 2"]);
    expect(strava.details).toEqual({ name: "Zwift ride 2", description: undefined, sportType: "VirtualRide" });
    expect(out).toMatchObject({ status: "merged", activityId: "999", deleted: ["2", "3"] });
    if (out.status !== "merged") throw new Error();
    expect(await readdir(out.backupDir)).toEqual(["activities.json", "merged.fit", "original-2.fit", "original-3.fit"].sort());
    expect(out.backupDir).toBe(join(backupsDir, "2026-12-13_2026-12-13T20-00-00-000"));
    expect(new Uint8Array(await readFile(out.mergedFile))).toEqual(strava.uploaded!.bytes);
  });

  it("does not touch Strava when the user declines", async () => {
    ui.confirmAnswer = false;
    const out = await runMerge(strava, ui, opts());
    expect(out.status).toBe("aborted");
    expect(strava.calls).toEqual(["list", "download 2", "download 3"]);
  });

  it("dry run stops after writing the merged file", async () => {
    const out = await runMerge(strava, ui, { ...opts(), dryRun: true });
    expect(out.status).toBe("dry-run");
    expect(strava.calls.some((c) => c.startsWith("delete") || c.startsWith("upload"))).toBe(false);
  });

  it("reports nothing to merge when no day has two virtual rides", async () => {
    strava.activities = [activity("4", "2026-12-14T08:00:00"), activity("1", "2026-12-12T08:00:00")];
    expect(await runMerge(strava, ui, opts())).toEqual({ status: "nothing-to-merge", reason: "Only 1 matching activity on 2026-12-14." });
    expect(strava.calls).toEqual(["list"]);
  });

  it("offers an earlier day when the latest has a single ride, and says so", async () => {
    strava.activities = [activity("4", "2026-12-14T08:00:00"), ...strava.activities];
    const out = await runMerge(strava, ui, opts());
    expect(out.status).toBe("merged");
    expect(ui.log.join("\n")).toMatch(/latest ride day \(2026-12-14\) has a single ride; offering 2026-12-13/);
  });

  it("with --yes, refuses to fall back to an earlier day without --date", async () => {
    strava.activities = [activity("4", "2026-12-14T08:00:00"), ...strava.activities];
    const out = await runMerge(strava, ui, { ...opts(), yes: true });
    expect(out).toEqual({
      status: "nothing-to-merge",
      reason: "Your latest ride day (2026-12-14) has a single ride. Pass --date 2026-12-13 to merge the rides of 2026-12-13.",
    });
    expect((await runMerge(strava, ui, { ...opts(), yes: true, date: "2026-12-13" })).status).toBe("merged");
  });

  it("warns when an original file is longer than the activity on Strava (cropped)", async () => {
    strava.activities = strava.activities.map((a) => (a.id === "3" ? { ...a, elapsedS: 300 } : a));
    await runMerge(strava, ui, { ...opts(), dryRun: true });
    expect(ui.log.join("\n")).toMatch(/WARN Activity 3 lasts 0:05:00 on Strava but its original file covers 0:10:00/);
  });

  it("warns when --date may not be fully covered by the scanned pages", async () => {
    await runMerge(strava, ui, { ...opts(), dryRun: true, date: "2026-12-12" });
    expect(ui.log.join("\n")).toMatch(/don't reach back before 2026-12-12/);
  });

  it("reports nothing to merge when the user deselects down to one", async () => {
    ui.deselect = ["3"];
    expect((await runMerge(strava, ui, opts())).status).toBe("nothing-to-merge");
  });

  it("uses --name and skips prompts with --yes", async () => {
    ui.confirmAnswer = false; // must not be asked
    const out = await runMerge(strava, ui, { ...opts(), yes: true, name: "Watopia (merged)" });
    expect(out.status).toBe("merged");
    expect(strava.details!.name).toBe("Watopia (merged)");
  });

  it("stops before uploading when a delete fails", async () => {
    strava.failDeleteOf = "3";
    await expect(runMerge(strava, ui, opts())).rejects.toThrow(/Deleting activity 3 failed after deleting \[2\]\. Nothing was uploaded/);
    expect(strava.calls.some((c) => c.startsWith("upload"))).toBe(false);
  });

  it("tells the user how to recover when the upload fails after deleting", async () => {
    strava.failUpload = true;
    const err = await runMerge(strava, ui, opts()).catch((e) => e);
    expect(err.message).toMatch(/originals were deleted, but uploading the merged ride failed: Upload 555 was not processed/);
    expect(err.hint).toMatch(/may still appear/); // inner hint kept
    expect(err.hint).toMatch(/^FIRST check https:\/\/www\.strava\.com\/athlete\/training — the upload may have gone through/);
    expect(err.hint).toMatch(/strava-merge edit <activity id> --name 'Zwift ride 2' --sport-type VirtualRide/);
    expect(err.hint).toMatch(/Only if it's missing, upload it again with: strava-merge upload \S*merged\.fit --name 'Zwift ride 2' --sport-type VirtualRide/);
  });

  it("accepts gzipped originals", async () => {
    strava.files.set("3", gzipSync(strava.files.get("3")!));
    expect((await runMerge(strava, ui, { ...opts(), dryRun: true })).status).toBe("dry-run");
  });

  it("fails loudly on non-FIT originals before deleting anything", async () => {
    strava.files.set("3", new TextEncoder().encode("<?xml version='1.0'?><TrainingCenterDatabase/>"));
    await expect(runMerge(strava, ui, opts())).rejects.toThrow(/activity 3 is not a FIT file/);
    expect(strava.calls.some((c) => c.startsWith("delete"))).toBe(false);
  });

  it("uses the name the user typed", async () => {
    ui.nameAnswer = "Zwift (5 worlds)";
    await runMerge(strava, ui, opts());
    expect(strava.details!.name).toBe("Zwift (5 worlds)");
  });

  describe("parts in different Zwift worlds", () => {
    beforeEach(() => {
      strava.files.set("2", buildRideFit({ start: new Date("2026-12-13T07:00:00Z"), durationS: 600, origin: { lat: 37.54, lon: -77.43 } }));
      strava.files.set("3", buildRideFit({ start: new Date("2026-12-13T08:15:00Z"), durationS: 600, origin: { lat: 47.26, lon: 11.39 } }));
    });

    it("asks whether to drop GPS and honours yes", async () => {
      ui.answers["Drop GPS from the merged ride?"] = true;
      const out = await runMerge(strava, ui, opts());
      expect(ui.questions[0]).toBe("Drop GPS from the merged ride?");
      expect(out.status === "merged" && out.summary.gpsDropped).toBe(true);
    });

    it("keeps GPS when the user says no, and shows the jump", async () => {
      ui.answers["Drop GPS from the merged ride?"] = false;
      const out = await runMerge(strava, ui, opts());
      expect(out.status === "merged" && out.summary.gpsDropped).toBe(false);
      expect(ui.log.join("\n")).toMatch(/GPS jumps between parts: 6972 km/);
    });

    it("does not ask when --drop-gps/--keep-gps or --yes is given", async () => {
      await runMerge(strava, ui, { ...opts(), dropGps: false });
      await runMerge(strava, ui, { ...opts(), yes: true });
      expect(ui.questions.filter((q) => q.includes("GPS"))).toEqual([]);
    });
  });

  it("does not ask about GPS when all parts are in the same world", async () => {
    await runMerge(strava, ui, opts());
    expect(ui.questions.filter((q) => q.includes("GPS"))).toEqual([]);
  });

  it("retries once with a 1 s shift when Strava still matches a deleted part", async () => {
    strava.uploadErrors = [new DuplicateUploadError("merged-2026-12-13.fit duplicate of <a href='/activities/2'>activity</a>")];
    const out = await runMerge(strava, ui, opts());
    expect(out.status).toBe("merged");
    expect(strava.calls.filter((c) => c.startsWith("upload"))).toHaveLength(2);
    const first = decodeFit({ label: "x", bytes: strava.uploaded!.bytes });
    expect(first.start).toEqual(new Date("2026-12-13T07:00:01Z"));
    expect(ui.log.join("\n")).toMatch(/still matches the deleted activity 2/);
  });

  it("does not retry duplicates of activities it did not delete", async () => {
    strava.uploadErrors = [new DuplicateUploadError("duplicate of activity 12345")];
    await expect(runMerge(strava, ui, opts())).rejects.toThrow(/uploading the merged ride failed: Strava rejected the merged upload as a duplicate/);
    expect(strava.calls.filter((c) => c.startsWith("upload"))).toHaveLength(1);
  });

  it("does not call a successful upload a failure when only setting the name fails", async () => {
    strava.failUpdate = true;
    const err = await runMerge(strava, ui, opts()).catch((e) => e);
    expect(err.message).toMatch(/merged ride was uploaded \(https:\/\/www\.strava\.com\/activities\/999\), but setting its name/);
    expect(err.hint).toMatch(/Do NOT upload it again\. Set the details with: strava-merge edit 999 --name 'Zwift ride 2'/);
  });

  it("refuses an upload result that points at a deleted part", async () => {
    strava.uploadedActivityId = "2";
    await expect(runMerge(strava, ui, opts())).rejects.toThrow(/reported the upload as activity 2, which is one of the parts/);
    expect(strava.calls.some((c) => c.startsWith("update"))).toBe(false);
  });

  it("points recovery at the shifted file if the retry fails too", async () => {
    strava.uploadErrors = [new DuplicateUploadError("duplicate of activity 2"), new DuplicateUploadError("duplicate of activity 2")];
    const err = await runMerge(strava, ui, opts()).catch((e) => e);
    expect(err.hint).toMatch(/strava-merge upload \S*merged-shifted\.fit/);
  });

  it("quotes names safely for the shell", async () => {
    strava.failUpload = true;
    const err = await runMerge(strava, ui, { ...opts(), name: "It's $HOME `rm`" }).catch((e) => e);
    expect(err.hint).toContain(`--name 'It'\\''s $HOME \`rm\`'`);
  });
});
