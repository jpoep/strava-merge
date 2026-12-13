import { chmod, mkdtemp, writeFile } from "node:fs/promises";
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
 * Real browser, real processes: Playwright's bundled Chromium is started as a
 * plain process (headless only to run in CI/without a display), "logs in" on a
 * fake site, and the cookies are read via the DevTools port.
 */
describe("harvestCookiesFromBrowser (real Chromium)", () => {
  let fake: FakeStrava;
  let profileDir: string;
  beforeEach(async () => {
    fake = await new FakeStrava().start();
    profileDir = await mkdtemp(join(tmpdir(), "strava-merge-profile-"));
    fake.on("GET /login", (_r, res) =>
      res.writeHead(302, { location: "/dashboard", "set-cookie": "_strava4_session=from-browser; Path=/; HttpOnly" }).end(),
    );
    fake.on("GET /dashboard", (_r, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Dashboard</h1>"));
  });
  afterEach(() => fake.stop());

  const base = () => ({
    browserPath: chromium.executablePath(),
    profileDir,
    startUrl: `${fake.url}/login`,
    extraArgs: ["--headless=new"],
    pollMs: 50,
  });

  it("waits for the logged-in page, reads the (HttpOnly) cookies and closes the browser", { timeout: 30_000 }, async () => {
    const { cookies, userAgent } = await harvestCookiesFromBrowser({ ...base(), isLoggedIn: (u) => u.pathname === "/dashboard" });
    expect(cookies).toContainEqual(expect.objectContaining({ name: "_strava4_session", value: "from-browser", httpOnly: true }));
    expect(userAgent).toMatch(/Chrome\//);
    // Browser is gone: a second run with the same profile must be able to start again.
    await expect(harvestCookiesFromBrowser({ ...base(), isLoggedIn: (u) => u.pathname === "/dashboard" })).resolves.toBeDefined();
  });

  it("can be finished by the user (Enter) when the logged-in page isn't recognised", { timeout: 30_000 }, async () => {
    let done!: () => void;
    const userDone = new Promise<void>((r) => (done = r));
    setTimeout(done, 1500);
    const { cookies } = await harvestCookiesFromBrowser({ ...base(), isLoggedIn: () => false, userDone });
    expect(cookies.map((c) => c.name)).toContain("_strava4_session");
  });

  it("times out loudly", { timeout: 30_000 }, async () => {
    const err = await harvestCookiesFromBrowser({ ...base(), isLoggedIn: () => false, timeoutMs: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.message).toMatch(/Timed out waiting for the login/);
  });

  it("reports a browser that can't be started", async () => {
    await expect(harvestCookiesFromBrowser({ ...base(), browserPath: "/nonexistent/chrome", isLoggedIn: () => true })).rejects.toThrow(
      /Could not start \/nonexistent\/chrome|exited right away/,
    );
  });
});
