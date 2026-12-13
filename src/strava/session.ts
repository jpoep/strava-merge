/**
 * Persistence of the Strava browser session (cookies + the user agent of the
 * browser that logged in). The session is created by `strava-merge login`
 * (a real browser, see browser.ts) and then reused by plain HTTP requests.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Cookie, CookieJar } from "tough-cookie";
import { z } from "zod";
import { NotLoggedInError } from "../errors.ts";

/** Subset of Playwright's cookie type we need (kept local so tests don't need Playwright). */
export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds, -1 for session cookies. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface Session {
  jar: CookieJar;
  userAgent: string;
}

const SessionFile = z.object({
  version: z.literal(1),
  savedAt: z.string(),
  userAgent: z.string(),
  cookies: z.unknown(),
});

const isStravaDomain = (domain: string) => /(^|\.)strava\.com$/.test(domain.replace(/^\./, ""));

/** Converts browser cookies to a cookie jar, keeping only strava.com cookies. */
export function jarFromBrowserCookies(cookies: BrowserCookie[]): CookieJar {
  const jar = new CookieJar();
  for (const c of cookies) {
    if (!isStravaDomain(c.domain)) continue;
    const domain = c.domain.replace(/^\./, "");
    const cookie = new Cookie({
      key: c.name,
      value: c.value,
      domain,
      path: c.path,
      expires: c.expires > 0 ? new Date(c.expires * 1000) : "Infinity",
      httpOnly: c.httpOnly,
      secure: c.secure,
      hostOnly: !c.domain.startsWith("."),
      sameSite: c.sameSite.toLowerCase(),
    });
    jar.setCookieSync(cookie, `https://${domain}${c.path}`);
  }
  return jar;
}

/** Converts a cookie jar back to browser cookies (used to seed the capture browser). */
export async function browserCookiesFromJar(jar: CookieJar): Promise<BrowserCookie[]> {
  const all = await jar.store.getAllCookies();
  return all.map((c) => ({
    name: c.key,
    value: c.value,
    domain: c.hostOnly ? c.domain! : `.${c.domain}`,
    path: c.path ?? "/",
    expires: c.expires instanceof Date ? Math.floor(c.expires.getTime() / 1000) : -1,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: c.sameSite === "strict" ? "Strict" : c.sameSite === "none" ? "None" : "Lax",
  }));
}

/** Used when we never saw the browser (pasted cookies). Any current desktop Chrome UA will do. */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/**
 * Parses a `Cookie` request header ("a=1; b=2", as copied from DevTools) into a
 * jar scoped to strava.com. A leading "Cookie:" is tolerated.
 */
export function jarFromCookieHeader(header: string): CookieJar {
  const jar = new CookieJar();
  const value = header.trim().replace(/^cookie:\s*/i, "");
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const cookie = new Cookie({ key: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim(), domain: "strava.com", path: "/", hostOnly: false, secure: true });
    jar.setCookieSync(cookie, "https://www.strava.com/");
  }
  return jar;
}

export async function saveSession(file: string, session: Session): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const body = {
    version: 1,
    savedAt: new Date().toISOString(),
    userAgent: session.userAgent,
    cookies: session.jar.serializeSync(),
  };
  // Write + rename so a crash mid-write can't leave a corrupt session file behind.
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(body, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

export async function loadSession(file: string): Promise<Session> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new NotLoggedInError(`no saved session at ${file}`);
    throw e;
  }
  try {
    const parsed = SessionFile.parse(JSON.parse(raw));
    return { jar: CookieJar.deserializeSync(parsed.cookies as string), userAgent: parsed.userAgent };
  } catch {
    throw new NotLoggedInError(`session file ${file} is corrupt or has an unknown format`);
  }
}
