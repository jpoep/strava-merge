/**
 * Login through the user's own Chromium-family browser, started as a plain
 * process (no automation flags, nothing attached to the page while the user
 * logs in). Google refuses sign-in in automated browsers ("This browser or app
 * may not be secure"), so Playwright can't be in control during login.
 *
 * How:
 *  1. Start the browser with a dedicated profile (kept between logins) and
 *     `--remote-debugging-port=0`; the browser writes the chosen port to
 *     `<profile>/DevToolsActivePort`.
 *  2. Poll `http://127.0.0.1:<port>/json/list` — the browser's own tab list.
 *     This does NOT attach to any page, so the login page can't tell.
 *  3. Once a tab shows the logged-in page (or the user presses Enter), attach
 *     via CDP just long enough to read the cookies, then close the browser.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, mkdir, readFile, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { chromium } from "playwright";
import { z } from "zod";
import { AppError } from "../errors.ts";
import type { BrowserCookie } from "./session.ts";

/** Browsers tried in this order (first one on PATH wins) unless STRAVA_MERGE_BROWSER is set. */
export const BROWSER_CANDIDATES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "brave-browser",
  "brave",
  "microsoft-edge-stable",
  "vivaldi-stable",
];

async function isExecutable(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}

/** Finds a Chromium-family browser: STRAVA_MERGE_BROWSER, then BROWSER_CANDIDATES on PATH, then Playwright's Chromium. */
export async function findBrowser(env: NodeJS.ProcessEnv = process.env, candidates = BROWSER_CANDIDATES): Promise<string> {
  if (env.STRAVA_MERGE_BROWSER) {
    if (await isExecutable(env.STRAVA_MERGE_BROWSER)) return env.STRAVA_MERGE_BROWSER;
    throw new AppError(`STRAVA_MERGE_BROWSER=${env.STRAVA_MERGE_BROWSER} is not an executable file.`);
  }
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const name of candidates) {
    for (const dir of dirs) {
      if (await isExecutable(join(dir, name))) return join(dir, name);
    }
  }
  const bundled = chromium.executablePath();
  if (await isExecutable(bundled)) return bundled;
  throw new AppError(
    "No Chromium-based browser found.",
    `Install Chrome or Chromium, or set STRAVA_MERGE_BROWSER to one (tried: ${candidates.join(", ")}). ` +
      "Alternatively run `strava-merge login --paste-cookie`.",
  );
}

const TabList = z.array(z.object({ type: z.string(), url: z.string() }));
const VersionInfo = z.object({ "User-Agent": z.string() });

async function getJson<S extends z.ZodType>(url: string, schema: S): Promise<z.output<S>> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return schema.parse(await res.json());
}

export interface HarvestOptions {
  browserPath: string;
  /** Dedicated profile directory; kept so the next login is quick. */
  profileDir: string;
  startUrl: string;
  /** True once a tab's URL shows the user is logged in. */
  isLoggedIn: (url: URL) => boolean;
  /** Resolves when the user says "I'm done" (e.g. pressed Enter). */
  userDone?: Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  /** Extra browser arguments (tests use --headless=new). */
  extraArgs?: string[];
}

export interface Harvest {
  cookies: BrowserCookie[];
  userAgent: string;
}

export async function harvestCookiesFromBrowser(opts: HarvestOptions): Promise<Harvest> {
  const { browserPath, profileDir, startUrl, isLoggedIn, timeoutMs = 15 * 60_000, pollMs = 500 } = opts;
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const portFile = join(profileDir, "DevToolsActivePort");
  await rm(portFile, { force: true }); // stale file from a previous run would point at a dead port

  const child = spawn(
    browserPath,
    [
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      ...(opts.extraArgs ?? []),
      startUrl,
    ],
    { stdio: "ignore" },
  );
  let exited = false;
  child.once("exit", () => (exited = true));
  const spawnError = new Promise<never>((_, reject) => child.once("error", (e) => reject(new AppError(`Could not start ${browserPath}: ${e.message}`))));
  spawnError.catch(() => {}); // only observed via race below

  try {
    const port = await Promise.race([waitForPort(portFile, () => exited, browserPath), spawnError]);
    const base = `http://127.0.0.1:${port}`;

    let done = false;
    opts.userDone?.then(() => (done = true));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (done) break;
      if (exited) throw new AppError("The browser was closed before the login was detected.", "Run `strava-merge login` again and keep the window open until it closes by itself.");
      if (Date.now() > deadline) throw new AppError("Timed out waiting for the login.");
      const tabs = await getJson(`${base}/json/list`, TabList).catch(() => []);
      if (tabs.some((t) => t.type === "page" && safeUrl(t.url) && isLoggedIn(safeUrl(t.url)!))) break;
      await sleep(pollMs);
    }

    const { "User-Agent": userAgent } = await getJson(`${base}/json/version`, VersionInfo);
    const browser = await chromium.connectOverCDP(base);
    try {
      const context = browser.contexts()[0];
      if (!context) throw new AppError("The browser has no open window to read cookies from.");
      return { cookies: await context.cookies(), userAgent };
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    await stop(child);
  }
}

async function waitForPort(portFile: string, hasExited: () => boolean, browserPath: string): Promise<number> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const content = await readFile(portFile, "utf8").catch(() => "");
    const port = Number(content.split("\n")[0]);
    if (Number.isInteger(port) && port > 0) return port;
    if (hasExited()) {
      throw new AppError(
        `${browserPath} exited right away.`,
        "Is a window from a previous `strava-merge login` still open? Close it and try again.",
      );
    }
    await sleep(100);
  }
  throw new AppError(`${browserPath} did not open its debugging port.`, "Set STRAVA_MERGE_BROWSER to a Chrome/Chromium binary, or use `strava-merge login --paste-cookie`.");
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

const safeUrl = (u: string): URL | undefined => {
  try {
    return new URL(u);
  } catch {
    return undefined;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
