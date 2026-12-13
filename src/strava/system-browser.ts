/**
 * Login through the user's own Chromium-family browser. Google refuses sign-in
 * in browsers that are automated or merely have a DevTools debugging port open
 * ("This browser or app may not be secure"), so login happens in two phases:
 *
 *  1. Login: the browser is started as a completely plain process — only a
 *     dedicated profile directory, no debugging port, nothing attached. The
 *     user logs in and closes the window (or presses Enter in the terminal).
 *  2. Harvest: the same profile is reopened headless WITH a debugging port,
 *     the cookies are read via CDP, and the browser is closed again.
 *
 * Two profile settings make cookies survive from phase 1 to phase 2:
 *  - "Continue where you left off" (session.restore_on_startup = 1), otherwise
 *    Chromium drops session cookies like `_strava4_session` on exit.
 *  - `--password-store=basic` in both phases, so both use the same cookie
 *    encryption key (a headless browser may not reach the desktop keyring).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

export interface HarvestOptions {
  browserPath: string;
  /** Dedicated profile directory; kept so the next login is quick. */
  profileDir: string;
  startUrl: string;
  /** Resolves when the user says "I'm done" (pressed Enter) instead of closing the window. */
  userDone?: Promise<void>;
  timeoutMs?: number;
  /** Extra arguments for the login phase (tests use --headless=new). */
  loginArgs?: string[];
}

export interface Harvest {
  cookies: BrowserCookie[];
  userAgent: string;
}

const COMMON_ARGS = (profileDir: string) => [
  `--user-data-dir=${profileDir}`,
  "--password-store=basic",
  "--no-first-run",
  "--no-default-browser-check",
];

export async function harvestCookiesFromBrowser(opts: HarvestOptions): Promise<Harvest> {
  const { browserPath, profileDir, startUrl, timeoutMs = 15 * 60_000 } = opts;
  await prepareProfile(profileDir);

  // Phase 1: a plain browser, exactly like the user starting it themselves.
  const login = startBrowser(browserPath, [...COMMON_ARGS(profileDir), ...(opts.loginArgs ?? []), startUrl]);
  let timer: NodeJS.Timeout | undefined;
  try {
    const timedOut = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)));
    const outcome = await Promise.race([login.exited.then(() => "closed" as const), opts.userDone?.then(() => "done" as const) ?? new Promise<never>(() => {}), timedOut, login.failed]);
    if (outcome === "timeout") throw new AppError("Timed out waiting for the login.", "Run `strava-merge login` again.");
  } finally {
    clearTimeout(timer);
    await stop(login.child); // graceful: the browser writes its cookies on shutdown
  }

  // Phase 2: reopen the same profile invisibly and read the cookies.
  return readCookies(browserPath, profileDir);
}

/** Turns on "continue where you left off" so session cookies are kept on disk between the two phases. */
async function prepareProfile(profileDir: string): Promise<void> {
  const prefsFile = join(profileDir, "Default", "Preferences");
  await mkdir(join(profileDir, "Default"), { recursive: true, mode: 0o700 });
  let prefs: Record<string, unknown> = {};
  try {
    prefs = JSON.parse(await readFile(prefsFile, "utf8"));
  } catch {
    // missing or unreadable: start fresh, the browser fills in the defaults
  }
  const session = (prefs.session ?? {}) as Record<string, unknown>;
  if (session.restore_on_startup === 1) return;
  prefs.session = { ...session, restore_on_startup: 1 };
  await writeFile(prefsFile, JSON.stringify(prefs));
}

async function readCookies(browserPath: string, profileDir: string): Promise<Harvest> {
  const portFile = join(profileDir, "DevToolsActivePort");
  await rm(portFile, { force: true }); // a stale file would point at a dead port
  const harvest = startBrowser(browserPath, [
    ...COMMON_ARGS(profileDir),
    "--headless=new",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "about:blank",
  ]);
  try {
    const port = await Promise.race([waitForPort(portFile, harvest.child, browserPath), harvest.failed]);
    const base = `http://127.0.0.1:${port}`;
    const version = z.object({ "User-Agent": z.string() }).parse(await (await fetch(`${base}/json/version`)).json());
    const browser = await chromium.connectOverCDP(base);
    try {
      const context = browser.contexts()[0];
      if (!context) throw new AppError("The browser profile has no context to read cookies from.");
      // The headless UA says "HeadlessChrome"; Strava should see the normal browser's UA.
      return { cookies: await context.cookies(), userAgent: version["User-Agent"].replace("HeadlessChrome", "Chrome") };
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    await stop(harvest.child);
  }
}

function startBrowser(browserPath: string, args: string[]) {
  const child = spawn(browserPath, args, { stdio: "ignore" });
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  const failed = new Promise<never>((_, reject) =>
    child.once("error", (e) => reject(new AppError(`Could not start ${browserPath}: ${e.message}`, "Set STRAVA_MERGE_BROWSER to a Chrome/Chromium binary."))),
  );
  failed.catch(() => {}); // only observed through races
  return { child, exited, failed };
}

async function waitForPort(portFile: string, child: ChildProcess, browserPath: string): Promise<number> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const content = await readFile(portFile, "utf8").catch(() => "");
    const port = Number(content.split("\n")[0]);
    if (Number.isInteger(port) && port > 0) return port;
    if (child.exitCode !== null || child.signalCode !== null) {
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
  await Promise.race([exited, sleep(10_000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
