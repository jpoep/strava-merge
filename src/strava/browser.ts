/**
 * The only places we use a real browser:
 *  - `login`: the user logs in by hand in their own, NOT automated browser
 *    (Google blocks sign-in in automated ones), we read the cookies afterwards.
 *  - `capture`: records a HAR of the user clicking through the website, for
 *    figuring out what changed when Strava breaks one of our endpoints.
 * Everything else is plain HTTP (see web.ts), which is faster and doesn't
 * break when the page layout changes.
 */
import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { chromium, type Browser } from "playwright";
import { AppError } from "../errors.ts";
import { paths } from "../paths.ts";
import { browserCookiesFromJar, DEFAULT_USER_AGENT, jarFromBrowserCookies, jarFromCookieHeader, type Session } from "./session.ts";
import { findBrowser, harvestCookiesFromBrowser } from "./system-browser.ts";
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
 * Opens the user's own Chromium-family browser as a plain process (no
 * automation, no debugging port, so Google sign-in works) on the Strava login
 * page, waits until the user closes it (or presses Enter), then reads the
 * cookies. See system-browser.ts for the details.
 */
export async function loginInteractively(log: (msg: string) => void): Promise<Session> {
  const browserPath = await findBrowser();
  log(`Opening ${browserPath} — log in to Strava there (Google sign-in works).`);
  log("When Strava shows your dashboard, close the browser window (or press Enter here).");
  const enter = enterPressed();
  try {
    const { cookies, userAgent } = await harvestCookiesFromBrowser({
      browserPath,
      profileDir: paths.browserProfileDir,
      startUrl: `${STRAVA_BASE_URL}/login`,
      userDone: enter.promise,
    });
    const jar = jarFromBrowserCookies(cookies);
    // `_strava4_session` may be gone if the browser dropped session cookies; the remember-me cookie can re-create it.
    const names = new Set((await jar.store.getAllCookies()).map((c) => c.key));
    if (!names.has("_strava4_session") && !names.has("strava_remember_token")) {
      throw new AppError("No Strava login cookies found in the browser.", "Make sure Strava showed your dashboard before you closed the window.");
    }
    return { jar, userAgent };
  } finally {
    enter.close();
  }
}

/**
 * Fallback without any browser automation: the user pastes the `Cookie`
 * request header from their own browser's DevTools.
 */
export function sessionFromCookieHeader(header: string, userAgent = DEFAULT_USER_AGENT): Session {
  const jar = jarFromCookieHeader(header);
  const names = jar.getCookieStringSync(STRAVA_BASE_URL);
  if (!/(^|; )_strava4_session=/.test(names)) {
    throw new AppError(
      "The pasted cookies don't contain `_strava4_session`.",
      "Copy the whole `Cookie` request header of a strava.com page request (DevTools → Network → reload → first request → Request Headers). " +
        "`document.cookie` doesn't work: the session cookie is HttpOnly.",
    );
  }
  return { jar, userAgent };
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
