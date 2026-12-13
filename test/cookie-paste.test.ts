import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { sessionFromPaste } from "../src/strava/browser.ts";
import { parsePastedCookies, readPaste, type PasteInput } from "../src/strava/cookie-paste.ts";

const FF_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0";
const EXPECTED = [
  ["_strava4_session", "abc123"],
  ["sp", "x=y"],
  ["strava_remember_id", "42"],
];

describe("parsePastedCookies: everything DevTools can copy", () => {
  it("Firefox 'Copy Request Headers' (multi-line, with User-Agent)", () => {
    const text = [
      "GET /dashboard HTTP/2",
      "Host: www.strava.com",
      `User-Agent: ${FF_UA}`,
      "Accept: text/html,application/xhtml+xml",
      "Cookie: _strava4_session=abc123; sp=x=y; strava_remember_id=42",
      "Sec-Fetch-Mode: navigate",
    ].join("\r\n");
    expect(parsePastedCookies(text)).toEqual({ cookies: EXPECTED, userAgent: FF_UA, format: "request headers" });
  });

  it("a single Cookie header line", () => {
    expect(parsePastedCookies("Cookie: _strava4_session=abc123; sp=x=y; strava_remember_id=42")).toMatchObject({ cookies: EXPECTED });
  });

  it("just the Cookie header value", () => {
    expect(parsePastedCookies("_strava4_session=abc123; sp=x=y; strava_remember_id=42 \n")).toMatchObject({
      cookies: EXPECTED,
      format: "Cookie header value",
    });
  });

  it("Firefox Cookies tab 'Copy All' (JSON, pretty-printed or not)", () => {
    const json = { "Request Cookies": { _strava4_session: "abc123", sp: "x=y", strava_remember_id: "42" }, "Response Cookies": { other: "1" } };
    for (const text of [JSON.stringify(json), JSON.stringify(json, null, 2)]) {
      expect(parsePastedCookies(text)).toEqual({ cookies: EXPECTED, format: "Firefox Cookies tab (JSON)" });
    }
  });

  it("Firefox 'Copy as cURL'", () => {
    const text = `curl 'https://www.strava.com/dashboard' --compressed -H 'User-Agent: ${FF_UA}' -H 'Accept: text/html' -H 'Cookie: _strava4_session=abc123; sp=x=y; strava_remember_id=42'`;
    expect(parsePastedCookies(text)).toEqual({ cookies: EXPECTED, userAgent: FF_UA, format: "cURL command" });
  });

  it("Chrome 'Copy as cURL (bash)' with -b and line continuations", () => {
    const text = [
      "curl 'https://www.strava.com/dashboard' \\",
      "  -H 'accept: text/html' \\",
      "  -b '_strava4_session=abc123; sp=x=y; strava_remember_id=42' \\",
      "  -H 'user-agent: Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36'",
    ].join("\n");
    expect(parsePastedCookies(text)).toEqual({ cookies: EXPECTED, userAgent: "Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36", format: "cURL command" });
  });

  it("a bare value from the Storage tab is taken as _strava4_session", () => {
    expect(parsePastedCookies("abc123")).toEqual({ cookies: [["_strava4_session", "abc123"]], format: "bare cookie value (used as _strava4_session)" });
  });

  it("ignores leftover bracketed-paste markers", () => {
    expect(parsePastedCookies("\x1b[200~_strava4_session=abc123\x1b[201~")).toMatchObject({ cookies: [["_strava4_session", "abc123"]] });
  });

  it("explains what it couldn't parse", () => {
    expect(() => parsePastedCookies("hello world\nfoo bar")).toThrow(/Couldn't find cookies in what was pasted \(2 lines\)/);
    expect(() => parsePastedCookies("   ")).toThrow(/Nothing was pasted/);
  });
});

describe("sessionFromPaste", () => {
  it("builds a session with the browser's user agent", () => {
    const { session, format, names } = sessionFromPaste(`User-Agent: ${FF_UA}\nCookie: _strava4_session=abc123; sp=1`);
    expect(format).toBe("request headers");
    expect(names).toEqual(["_strava4_session", "sp"]);
    expect(session.userAgent).toBe(FF_UA);
    expect(session.jar.getCookieStringSync("https://www.strava.com/athlete/training")).toBe("_strava4_session=abc123; sp=1");
  });

  it("says which format and cookie names it saw when the session cookie is missing (never the values)", () => {
    const err = (() => {
      try {
        sessionFromPaste("Cookie: sp=secret1; _ga=secret2");
      } catch (e) {
        return e as Error & { hint?: string };
      }
    })()!;
    expect(err.message).toMatch(/recognised as: Cookie header line.*Cookies found: sp, _ga/);
    expect(err.message).not.toMatch(/secret/);
    expect(err.hint).toMatch(/HttpOnly/);
  });
});

describe("readPaste", () => {
  const fakeTty = () => {
    const input = new PassThrough() as PassThrough & PasteInput;
    input.isTTY = true;
    const modes: boolean[] = [];
    input.setRawMode = (m: boolean) => modes.push(m);
    const output = new PassThrough();
    let written = "";
    output.on("data", (d) => (written += d.toString()));
    return { input, output, modes, written: () => written };
  };

  it("reads a multi-line bracketed paste in one go, without Enter, and restores the terminal", async () => {
    const t = fakeTty();
    const pasted = readPaste(t.input, t.output);
    t.input.write("\x1b[200~GET / HTTP/2\r\nCookie: _strava4_session=abc\r\n");
    t.input.write("Accept: */*\x1b[201~");
    const text = await pasted;
    expect(parsePastedCookies(text).cookies).toEqual([["_strava4_session", "abc"]]);
    expect(t.modes).toEqual([true, false]);
    expect(t.written()).toBe("\x1b[?2004h\x1b[?2004l");
  });

  it("without bracketed paste, finishes after a newline and a quiet moment", async () => {
    const t = fakeTty();
    const pasted = readPaste(t.input, t.output, 20);
    t.input.write("GET / HTTP/2\nCookie: _strava4_session=abc\n");
    expect(parsePastedCookies(await pasted).cookies).toEqual([["_strava4_session", "abc"]]);
  });

  it("Ctrl+C cancels", async () => {
    const t = fakeTty();
    const pasted = readPaste(t.input, t.output);
    t.input.write("\x03");
    await expect(pasted).rejects.toThrow(/Cancelled/);
    expect(t.modes).toEqual([true, false]);
  });

  it("reads piped (non-TTY) input to the end", async () => {
    const input = new PassThrough();
    const pasted = readPaste(input, new PassThrough());
    input.end("Cookie: _strava4_session=abc\n");
    expect(await pasted).toBe("Cookie: _strava4_session=abc\n");
  });
});
