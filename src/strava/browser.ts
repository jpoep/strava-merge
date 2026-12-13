/**
 * The only places we drive a real browser:
 *  - `login`: the user logs in by hand (handles captcha, 2FA, Google/Apple SSO),
 *    we just harvest the cookies afterwards.
 *  - `capture`: records a HAR of the user clicking through the website, for
 *    figuring out what changed when Strava breaks one of our endpoints.
 * Everything else is plain HTTP (see web.ts), which is faster and doesn't
 * break when the page layout changes.
 */
import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { chromium, type Browser } from "playwright";
import { AppError } from "../errors.ts";
import { browserCookiesFromJar, jarFromBrowserCookies, type Session } from "./session.ts";
import { STRAVA_BASE_URL } from "./web.ts";

async function launch(): Promise<Browser> {
  const executablePath = process.env.STRAVA_MERGE_BROWSER || undefined;
  try {
    return await chromium.launch({ headless: false, executablePath });
  } catch (e) {
    throw new AppError(
      `Could not start the browser: ${(e as Error).message.split("\n")[0]}`,
      "Run `bunx playwright install chromium`, or point STRAVA_MERGE_BROWSER at a Chromium/Chrome binary (e.g. /usr/bin/chromium).",
      { cause: e },
    );
  }
}

/** Resolves when the user presses Enter in the terminal. */
function enterPressed(): { promise: Promise<void>; close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const promise = rl.question("").then(() => undefined);
  return { promise, close: () => rl.close() };
}

/**
 * Opens a browser on the Strava login page and waits until the user has logged
 * in (detected by Strava redirecting to the dashboard, or the user pressing
 * Enter), then returns the session.
 */
export async function loginInteractively(log: (msg: string) => void): Promise<Session> {
  const browser = await launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${STRAVA_BASE_URL}/login`);
    log("Log in to Strava in the browser window that just opened.");
    log("It is detected automatically when Strava shows your dashboard — or press Enter here once you're logged in.");

    const enter = enterPressed();
    try {
      await Promise.race([
        page.waitForURL((url) => url.hostname === new URL(STRAVA_BASE_URL).hostname && url.pathname.startsWith("/dashboard"), {
          timeout: 15 * 60_000,
        }),
        enter.promise,
      ]);
    } finally {
      enter.close();
    }

    const userAgent = await page.evaluate(() => navigator.userAgent);
    return { jar: jarFromBrowserCookies(await context.cookies()), userAgent };
  } finally {
    await browser.close();
  }
}

/**
 * Opens a logged-in browser that records every strava.com request into a HAR
 * file until the window is closed.
 */
export async function captureHar(session: Session, harPath: string, startUrl: string, log: (msg: string) => void): Promise<void> {
  await mkdir((await import("node:path")).dirname(harPath), { recursive: true, mode: 0o700 });
  const browser = await launch();
  try {
    const context = await browser.newContext({
      userAgent: session.userAgent,
      recordHar: { path: harPath, content: "embed", urlFilter: /strava\.com/ },
    });
    await context.addCookies(await browserCookiesFromJar(session.jar));
    const page = await context.newPage();
    await page.goto(startUrl);
    log(`Recording all strava.com traffic to ${harPath}`);
    log("Perform the action in the browser, then close the browser window (or press Enter here) to finish.");
    const enter = enterPressed();
    try {
      await Promise.race([page.waitForEvent("close", { timeout: 0 }), enter.promise]);
    } finally {
      enter.close();
    }
    await context.close(); // flushes the HAR
  } finally {
    await browser.close();
  }
}
