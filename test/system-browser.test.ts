import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../src/errors.ts";
import { findBrowser, harvestCookiesFromBrowser } from "../src/strava/system-browser.ts";
import { FakeStrava } from "./helpers/fake-strava.ts";

describe("findBrowser", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strava-merge-bin-"));
  });
  const fakeExe = async (name: string) => {
    await writeFile(join(dir, name), "#!/bin/sh\n");
    await chmod(join(dir, name), 0o755);
    return join(dir, name);
  };

  it("prefers STRAVA_MERGE_BROWSER", async () => {
    const exe = await fakeExe("mybrowser");
    expect(await findBrowser({ STRAVA_MERGE_BROWSER: exe, PATH: dir })).toBe(exe);
  });

  it("rejects a STRAVA_MERGE_BROWSER that isn't executable", async () => {
    await expect(findBrowser({ STRAVA_MERGE_BROWSER: join(dir, "nope") })).rejects.toThrow(/is not an executable/);
  });

  it("takes the first candidate found on PATH", async () => {
    await fakeExe("chromium");
    const chrome = await fakeExe("google-chrome");
    expect(await findBrowser({ PATH: `/nonexistent:${dir}` })).toBe(chrome);
  });
});

/**
 * Real browser, real processes: Playwright's bundled Chromium plays the user's
 * browser (headless only so this runs without a display). Phase 1 "logs in" on
 * a fake site, the "user" presses Enter, phase 2 reads the cookies.
 */
describe("harvestCookiesFromBrowser (real Chromium)", () => {
  let fake: FakeStrava;
  let profileDir: string;
  beforeEach(async () => {
    fake = await new FakeStrava().start();
    profileDir = await mkdtemp(join(tmpdir(), "strava-merge-profile-"));
    fake.on("GET /login", (_r, res) =>
      res
        .writeHead(302, {
          location: "/dashboard",
          // a session cookie (dropped on exit unless the profile restores sessions) and a persistent one
          "set-cookie": ["_strava4_session=from-browser; Path=/; HttpOnly", "strava_remember_id=42; Path=/; Max-Age=86400"],
        })
        .end(),
    );
    fake.on("GET /dashboard", (_r, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Dashboard</h1>"));
  });
  afterEach(() => fake.stop());

  /** Resolves once the fake site saw the dashboard request, plus a moment for the browser to store cookies. */
  const userPressesEnterAfterLogin = async () => {
    while (!fake.requests.some((r) => r.path === "/dashboard")) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
  };

  const base = () => ({
    browserPath: chromium.executablePath(),
    profileDir,
    startUrl: `${fake.url}/login`,
    loginArgs: ["--headless=new"],
  });

  it("keeps even session cookies from the login phase and reads them in the harvest phase", { timeout: 60_000 }, async () => {
    const { cookies, userAgent } = await harvestCookiesFromBrowser({ ...base(), userDone: userPressesEnterAfterLogin() });
    expect(cookies).toContainEqual(expect.objectContaining({ name: "_strava4_session", value: "from-browser", httpOnly: true }));
    expect(cookies).toContainEqual(expect.objectContaining({ name: "strava_remember_id", value: "42" }));
    expect(userAgent).toMatch(/Chrome\//);
    expect(userAgent).not.toMatch(/Headless/);
  });

  it("never opens a debugging port while the user logs in", { timeout: 60_000 }, async () => {
    let sawPortDuringLogin = false;
    const userDone = (async () => {
      await userPressesEnterAfterLogin();
      sawPortDuringLogin = await readFile(join(profileDir, "DevToolsActivePort"), "utf8").then(
        () => true,
        () => false,
      );
    })();
    await harvestCookiesFromBrowser({ ...base(), userDone });
    expect(sawPortDuringLogin).toBe(false);
  });

  it("works again with the same profile (browser fully closed in between)", { timeout: 60_000 }, async () => {
    await harvestCookiesFromBrowser({ ...base(), userDone: userPressesEnterAfterLogin() });
    const again = await harvestCookiesFromBrowser({ ...base(), userDone: userPressesEnterAfterLogin() });
    expect(again.cookies.map((c) => c.name)).toContain("_strava4_session");
  });

  it("times out loudly", { timeout: 60_000 }, async () => {
    const err = await harvestCookiesFromBrowser({ ...base(), timeoutMs: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.message).toMatch(/Timed out waiting for the login/);
  });

  it("reports a browser that can't be started", async () => {
    await expect(harvestCookiesFromBrowser({ ...base(), browserPath: "/nonexistent/chrome" })).rejects.toThrow(/Could not start \/nonexistent\/chrome/);
  });
});
