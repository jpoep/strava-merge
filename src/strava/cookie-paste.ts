/**
 * `strava-merge login --paste-cookie`: get the Strava cookies from whatever the
 * user copied out of their browser's DevTools. Browsers copy very different
 * things depending on where you click, so accept all of them:
 *
 *  - Cookie header value            `_strava4_session=…; sp=…`
 *  - Cookie header line             `Cookie: _strava4_session=…`
 *  - all request headers            Firefox "Copy Request Headers" / Chrome raw headers (multi-line)
 *  - Firefox Cookies tab            `{"Request Cookies": {"_strava4_session": "…"}}`
 *  - cURL command                   "Copy as cURL" (`-H 'Cookie: …'` or `-b '…'`)
 *  - bare value                     Storage tab → value of `_strava4_session` only
 */
import type { Readable, Writable } from "node:stream";
import { AppError } from "../errors.ts";

export interface PastedCookies {
  cookies: [name: string, value: string][];
  userAgent?: string;
  /** Which of the formats above was recognised (shown to the user). */
  format: string;
}

export function parsePastedCookies(text: string): PastedCookies {
  const t = text.replace(/\x1b\[20[01]~/g, "").replace(/\r\n?/g, "\n").trim();
  if (!t) throw new AppError("Nothing was pasted.");

  const json = tryJson(t);
  if (json !== undefined) return fromJson(json);
  if (/^curl\s/i.test(t)) return fromCurl(t);

  const lines = t.split("\n").map((l) => l.trim());
  const cookieLines = lines.filter((l) => /^cookie:/i.test(l)).map((l) => l.replace(/^cookie:\s*/i, ""));
  if (cookieLines.length > 0) {
    const ua = lines.find((l) => /^user-agent:/i.test(l))?.replace(/^user-agent:\s*/i, "");
    return { cookies: cookieLines.flatMap(parseCookieHeader), userAgent: ua, format: lines.length > 1 ? "request headers" : "Cookie header line" };
  }
  if (lines.length === 1 && t.includes("=")) return { cookies: parseCookieHeader(t), format: "Cookie header value" };
  if (lines.length === 1 && /^[^\s=;]+$/.test(t)) return { cookies: [["_strava4_session", t]], format: "bare cookie value (used as _strava4_session)" };
  throw new AppError(
    `Couldn't find cookies in what was pasted (${lines.length} line${lines.length === 1 ? "" : "s"}).`,
    "Copy the request headers (or just the Cookie header) of a www.strava.com request from DevTools → Network.",
  );
}

export function parseCookieHeader(value: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out.push([part.slice(0, eq).trim(), part.slice(eq + 1).trim()]);
  }
  return out;
}

function tryJson(t: string): unknown {
  if (!t.startsWith("{")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function fromJson(json: unknown): PastedCookies {
  const obj = json as Record<string, unknown>;
  // Firefox: {"Request Cookies": {...}, "Response Cookies": {...}}; also accept a flat {name: value} map.
  const key = Object.keys(obj).find((k) => k.toLowerCase() === "request cookies");
  const map = (key ? obj[key] : obj) as Record<string, unknown>;
  const cookies = Object.entries(map ?? {}).filter((e): e is [string, string] => typeof e[1] === "string");
  return { cookies, format: key ? "Firefox Cookies tab (JSON)" : "JSON cookie map" };
}

function fromCurl(t: string): PastedCookies {
  const args = shellWords(t.replace(/\\\n/g, " "));
  const cookies: [string, string][] = [];
  let userAgent: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = args[i + 1];
    if ((a === "-H" || a === "--header") && next) {
      if (/^cookie:/i.test(next)) cookies.push(...parseCookieHeader(next.replace(/^cookie:\s*/i, "")));
      if (/^user-agent:/i.test(next)) userAgent = next.replace(/^user-agent:\s*/i, "");
      i++;
    } else if ((a === "-b" || a === "--cookie") && next) {
      cookies.push(...parseCookieHeader(next));
      i++;
    } else if ((a === "-A" || a === "--user-agent") && next) {
      userAgent = next;
      i++;
    }
  }
  return { cookies, userAgent, format: "cURL command" };
}

/** Minimal POSIX-ish word splitting: '…', "…", $'…' and backslash escapes. Enough for "Copy as cURL". */
function shellWords(s: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (/\s/.test(c)) {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
      continue;
    }
    inWord = true;
    if (c === "'" || (c === "$" && s[i + 1] === "'")) {
      if (c === "$") i++;
      const end = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, end === -1 ? undefined : end);
      i = end === -1 ? s.length : end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) cur += s[j] === "\\" && j + 1 < s.length ? s[++j] : s[j];
      i = j;
    } else if (c === "\\" && i + 1 < s.length) {
      cur += s[++i];
    } else {
      cur += c;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

// ---- reading the paste from the terminal --------------------------------------

export interface PasteInput extends Readable {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

/**
 * Reads one paste without echoing it. Uses bracketed paste mode, so multi-line
 * pastes arrive in one piece and the paste ends by itself (no Enter needed).
 * Terminals without bracketed paste: the paste ends at a newline followed by a
 * short quiet period. Non-TTY stdin (e.g. `wl-paste | strava-merge login
 * --paste-cookie`) is read to the end.
 */
export async function readPaste(input: PasteInput, output: Writable, quietMs = 300): Promise<string> {
  if (!input.isTTY || !input.setRawMode) {
    let text = "";
    for await (const chunk of input) text += chunk.toString();
    return text;
  }
  input.setRawMode(true);
  output.write("\x1b[?2004h");
  input.resume();
  return new Promise<string>((resolve, reject) => {
    let buf = "";
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      input.off("data", onData);
      output.write("\x1b[?2004l");
      input.setRawMode?.(false);
      input.pause();
    };
    const finish = () => {
      cleanup();
      resolve(buf);
    };
    const onData = (chunk: Buffer | string) => {
      const s = chunk.toString();
      if (s.includes("\x03") && !buf.includes("\x1b[200~")) {
        cleanup();
        reject(new AppError("Cancelled."));
        return;
      }
      buf += s;
      clearTimeout(timer);
      if (buf.includes("\x1b[200~")) {
        if (buf.includes("\x1b[201~")) finish(); // bracketed paste complete
        return;
      }
      if (/[\r\n]/.test(buf) && buf.replace(/[\r\n]/g, "").trim()) timer = setTimeout(finish, quietMs);
    };
    input.on("data", onData);
  });
}
