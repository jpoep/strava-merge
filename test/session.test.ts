import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NotLoggedInError } from "../src/errors.ts";
import { browserCookiesFromJar, jarFromBrowserCookies, loadSession, saveSession, type BrowserCookie } from "../src/strava/session.ts";

const cookie = (over: Partial<BrowserCookie>): BrowserCookie => ({
  name: "_strava4_session",
  value: "abc",
  domain: ".strava.com",
  path: "/",
  expires: Math.floor(Date.now() / 1000) + 3600,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
  ...over,
});

describe("session cookies", () => {
  it("keeps only strava.com cookies and sends them to www.strava.com", () => {
    const jar = jarFromBrowserCookies([
      cookie({}),
      cookie({ name: "host_only", value: "h", domain: "www.strava.com", expires: -1 }),
      cookie({ name: "SID", value: "google", domain: ".google.com" }),
    ]);
    const header = jar.getCookieStringSync("https://www.strava.com/athlete/training");
    expect(header).toContain("_strava4_session=abc");
    expect(header).toContain("host_only=h");
    expect(header).not.toContain("google");
  });

  it("round-trips through the browser cookie format", async () => {
    const original = [cookie({}), cookie({ name: "host_only", value: "h", domain: "www.strava.com", expires: -1, sameSite: "Strict" })];
    const back = await browserCookiesFromJar(jarFromBrowserCookies(original));
    expect(back.sort((a, b) => a.name.localeCompare(b.name))).toEqual(original.sort((a, b) => a.name.localeCompare(b.name)));
  });

  it("saves with 0600 permissions and loads back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strava-merge-"));
    const file = join(dir, "nested", "session.json");
    await saveSession(file, { jar: jarFromBrowserCookies([cookie({})]), userAgent: "UA/1" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(1);
    expect(await readdir(join(dir, "nested"))).toEqual(["session.json"]); // no temp file left behind

    const loaded = await loadSession(file);
    expect(loaded.userAgent).toBe("UA/1");
    expect(loaded.jar.getCookieStringSync("https://www.strava.com/")).toBe("_strava4_session=abc");
  });

  it("reports a corrupt session file as not logged in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strava-merge-"));
    const file = join(dir, "session.json");
    await writeFile(file, '{"version": 1, "cookies": ');
    await expect(loadSession(file)).rejects.toThrow(/corrupt or has an unknown format/);
  });

  it("reports a missing session as not logged in", async () => {
    await expect(loadSession("/nonexistent/session.json")).rejects.toThrow(NotLoggedInError);
  });
});

describe("pasted Cookie header", () => {
  it("parses a DevTools Cookie header into strava.com cookies", async () => {
    const { jarFromCookieHeader } = await import("../src/strava/session.ts");
    const jar = jarFromCookieHeader("Cookie: _strava4_session=abc; strava_remember_id=42; strava_remember_token=ey.J=x; sp=1");
    expect(jar.getCookieStringSync("https://www.strava.com/athlete/training")).toBe(
      "_strava4_session=abc; strava_remember_id=42; strava_remember_token=ey.J=x; sp=1",
    );
    expect(jar.getCookieStringSync("https://example.com/")).toBe("");
  });

  it("rejects a header without the session cookie, explaining where to copy it from", async () => {
    const { sessionFromCookieHeader } = await import("../src/strava/browser.ts");
    const err = (() => {
      try {
        sessionFromCookieHeader("sp=1; _ga=2");
      } catch (e) {
        return e as Error & { hint?: string };
      }
    })();
    expect(err?.message).toMatch(/don't contain `_strava4_session`/);
    expect(err?.hint).toMatch(/HttpOnly/);
  });
});
