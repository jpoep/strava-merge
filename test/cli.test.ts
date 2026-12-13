import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { decodeFit } from "../src/fit/merge.ts";
import { buildRideFit } from "./helpers/fit-fixtures.ts";

const run = promisify(execFile);
const cli = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, ["bin/strava-merge.js", ...args], { env: { ...process.env, NO_COLOR: "1", ...env } }).then(
    (r) => ({ code: 0, ...r }),
    (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }),
  );

describe("cli", () => {
  it("merge-files merges local FIT files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strava-merge-cli-"));
    await writeFile(join(dir, "b.fit"), buildRideFit({ start: new Date("2026-12-13T09:00:00Z"), durationS: 60 }));
    await writeFile(join(dir, "a.fit"), buildRideFit({ start: new Date("2026-12-13T08:00:00Z"), durationS: 60 }));
    const out = join(dir, "out.fit");
    const r = await cli(["merge-files", join(dir, "b.fit"), join(dir, "a.fit"), "-o", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Merged 2 parts \(cycling\/virtualActivity\)/);
    expect(r.stdout).toMatch(/pauses between parts: 0:59:00/);
    expect(decodeFit({ label: "out", bytes: new Uint8Array(await readFile(out)) }).recordCount).toBe(122);
  });

  it("fails loudly with a hint when not logged in", async () => {
    const home = await mkdtemp(join(tmpdir(), "strava-merge-home-"));
    const r = await cli(["merge", "--dry-run"], { STRAVA_MERGE_HOME: home });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Not logged in to Strava: no saved session/);
    expect(r.stderr).toMatch(/strava-merge login/);
  });

  it("rejects a non-positive --pages instead of silently scanning nothing", async () => {
    const r = await cli(["merge", "--pages", "0"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--pages.*must be a positive integer/);
  });

  it("login --paste-cookie reads piped input and explains a missing session cookie", async () => {
    const home = await mkdtemp(join(tmpdir(), "strava-merge-home-"));
    const child = execFile(process.execPath, ["bin/strava-merge.js", "login", "--paste-cookie"], {
      env: { ...process.env, NO_COLOR: "1", STRAVA_MERGE_HOME: home },
    });
    child.stdin!.end("GET / HTTP/2\nHost: www.strava.com\nCookie: sp=1; _ga=2\n");
    const stderr = await new Promise<string>((resolve) => {
      let err = "";
      child.stderr!.on("data", (d) => (err += d));
      child.on("close", () => resolve(err));
    });
    expect(child.exitCode).toBe(1);
    expect(stderr).toMatch(/recognised as: request headers\) has no `_strava4_session` cookie\. Cookies found: sp, _ga/);
  });

  it("reports merge errors without a stack trace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strava-merge-cli-"));
    await writeFile(join(dir, "a.fit"), buildRideFit({ start: new Date("2026-12-13T08:00:00Z"), durationS: 600 }));
    await writeFile(join(dir, "b.fit"), buildRideFit({ start: new Date("2026-12-13T08:05:00Z"), durationS: 600 }));
    const r = await cli(["merge-files", join(dir, "a.fit"), join(dir, "b.fit"), "-o", join(dir, "o.fit")]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/✗ a\.fit .* overlaps b\.fit/);
    expect(r.stderr).not.toMatch(/at .*\.ts:\d+/);
  });
});
