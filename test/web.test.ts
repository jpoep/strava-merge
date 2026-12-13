import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError, NotLoggedInError, StravaChangedError } from "../src/errors.ts";
import { jarFromBrowserCookies } from "../src/strava/session.ts";
import { StravaWeb } from "../src/strava/web.ts";
import { FakeStrava, html, json, RAILS_PAGE, redirect, trainingActivity } from "./helpers/fake-strava.ts";

let fake: FakeStrava;
let web: StravaWeb;

beforeEach(async () => {
  fake = await new FakeStrava().start();
  const jar = jarFromBrowserCookies([
    { name: "_strava4_session", value: "sess1", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" },
  ]);
  // jarFromBrowserCookies only keeps strava.com cookies; add the test host's cookie explicitly.
  jar.setCookieSync("_strava4_session=sess1; Path=/", fake.url);
  web = new StravaWeb({ session: { jar, userAgent: "TestUA/1.0" }, baseUrl: fake.url, pollIntervalMs: 1, uploadTimeoutMs: 2000 });
});
afterEach(() => fake.stop());

const req = (method: string, path: string) => fake.requests.filter((r) => r.method === method && r.path === path);

describe("listRecentActivities", () => {
  it("fetches pages as XHR with the session cookie and maps the models", async () => {
    fake.on("GET /athlete/training_activities", (r, res) =>
      json({ models: r.query.get("page") === "1" ? [trainingActivity()] : [], page: 1, perPage: 20, total: 1 })(r, res),
    );
    const list = await web.listRecentActivities();
    expect(list).toEqual([
      {
        id: "16012345678",
        name: "Zwift - Volcano Circuit in Watopia",
        sportType: "VirtualRide",
        startLocal: "2026-12-13T08:00:00",
        elapsedS: 3600,
        movingS: 3550,
        distanceM: 30100.5,
        description: undefined,
      },
    ]);
    const first = req("GET", "/athlete/training_activities")[0]!;
    expect(first.headers["x-requested-with"]).toBe("XMLHttpRequest");
    expect(first.headers.cookie).toContain("_strava4_session=sess1");
    expect(first.headers["user-agent"]).toBe("TestUA/1.0");
    expect(first.query.get("new_activity_only")).toBe("false");
  });

  it("stores rotated cookies", async () => {
    fake.on("GET /athlete/training_activities", (_r, res) =>
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "_strava4_session=sess2; Path=/" }).end('{"models":[]}'),
    );
    await web.listRecentActivities();
    expect(web.session.jar.getCookieStringSync(fake.url)).toBe("_strava4_session=sess2");
  });

  it("fails loudly when the JSON shape changes", async () => {
    fake.on("GET /athlete/training_activities", json({ models: [{ ...trainingActivity(), sport_type: undefined }] }));
    const err = await web.listRecentActivities().catch((e) => e);
    expect(err).toBeInstanceOf(StravaChangedError);
    expect(err.message).toMatch(/different shape[\s\S]*sport_type/);
    expect(err.hint).toMatch(/StravaWeb\.listRecentActivities/);
  });

  it("fails loudly when HTML comes back instead of JSON", async () => {
    fake.on("GET /athlete/training_activities", html("<html></html>"));
    await expect(web.listRecentActivities()).rejects.toThrow(/expected JSON but got "text\/html/);
  });

  it("does not accept text/plain where real JSON is expected", async () => {
    fake.on("GET /athlete/training_activities", (_r, res) => res.writeHead(200, { "content-type": "text/plain" }).end('{"models":[]}'));
    await expect(web.listRecentActivities()).rejects.toThrow(/expected JSON but got "text\/plain/);
  });

  it("treats 401 as logged out after trying to refresh the session once", async () => {
    fake.on("GET /athlete/training_activities", json({}, 401));
    fake.on("GET /dashboard", redirect("/login"));
    await expect(web.listRecentActivities()).rejects.toThrow(NotLoggedInError);
    expect(req("GET", "/dashboard")).toHaveLength(1);
  });

  it("recovers when the dashboard re-mints the session from remember-me cookies", async () => {
    fake.on("GET /athlete/training_activities", (r, res) =>
      r.headers.cookie?.includes("sess-new") ? json({ models: [] })(r, res) : json({}, 401)(r, res),
    );
    fake.on("GET /dashboard", (_r, res) => res.writeHead(200, { "set-cookie": "_strava4_session=sess-new; Path=/", "content-type": "text/html" }).end(""));
    await expect(web.listRecentActivities()).resolves.toEqual([]);
  });

  it("reports server errors as possibly transient, not as a site change", async () => {
    fake.on("GET /athlete/training_activities", html("oops", 503));
    const err = await web.listRecentActivities().catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).not.toBeInstanceOf(StravaChangedError);
    expect(err.message).toMatch(/server error.*HTTP 503/);
  });
});

describe("downloadOriginal", () => {
  it("returns the file bytes", async () => {
    fake.on("GET /activities/42/export_original", (_r, res) =>
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="a.fit"' }).end(Buffer.from([1, 2, 3])),
    );
    expect(await web.downloadOriginal("42")).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("explains when there is no original file", async () => {
    fake.on("GET /activities/42/export_original", redirect("/activities/42"));
    await expect(web.downloadOriginal("42")).rejects.toThrow(/Activity 42 has no downloadable original file/);
  });

  it("treats a redirect to /login as logged out", async () => {
    fake.on("GET /activities/42/export_original", redirect("https://www.strava.com/login"));
    await expect(web.downloadOriginal("42")).rejects.toThrow(NotLoggedInError);
  });
});

describe("deleteActivity", () => {
  beforeEach(() => {
    fake.on("GET /upload/select", html(RAILS_PAGE("csrf-abc")));
  });

  /** Activity exists until the delete form was posted. */
  const existsUntilDeleted = (id: number) => {
    let deleted = false;
    fake.on(`POST /activities/${id}`, (r, res) => {
      deleted = true;
      redirect("/athlete/training")(r, res);
    });
    fake.on(`GET /athlete/training_activities/${id}`, (r, res) => (deleted ? json({}, 404) : json(trainingActivity({ id })))(r, res));
  };

  it("submits the Rails delete form and verifies the activity is gone", async () => {
    existsUntilDeleted(42);
    await web.deleteActivity("42");
    const post = req("POST", "/activities/42")[0]!;
    expect(Object.fromEntries(new URLSearchParams(post.body.toString()))).toEqual({ _method: "delete", authenticity_token: "csrf-abc" });
    expect(post.headers["content-type"]).toMatch(/application\/x-www-form-urlencoded/);
  });

  it("fails loudly if the activity still exists afterwards", async () => {
    fake.on("POST /activities/42", redirect("/athlete/training"));
    fake.on("GET /athlete/training_activities/42", json(trainingActivity({ id: 42 })));
    await expect(web.deleteActivity("42")).rejects.toThrow(/answered HTTP 302 .* but the activity still exists/);
  });

  it("refuses to delete when the activity isn't visible beforehand (the 404 check would prove nothing)", async () => {
    fake.on("POST /activities/42", redirect("/athlete/training"));
    fake.on("GET /athlete/training_activities/42", json({}, 404));
    await expect(web.deleteActivity("42")).rejects.toThrow(/answered 404 before deleting/);
    expect(req("POST", "/activities/42")).toHaveLength(0);
  });

  it("fails loudly without a CSRF token", async () => {
    fake.on("GET /athlete/training_activities/42", json(trainingActivity({ id: 42 })));
    fake.on("GET /upload/select", html("<html><head></head></html>"));
    await expect(web.deleteActivity("42")).rejects.toThrow(/no <meta name="csrf-token">/);
  });

  it("fetches the CSRF token only once", async () => {
    existsUntilDeleted(1);
    existsUntilDeleted(2);
    await web.deleteActivity("1");
    await web.deleteActivity("2");
    expect(req("GET", "/upload/select")).toHaveLength(1);
  });
});

describe("uploadFit", () => {
  const EDIT_PAGE = `<form action="/activities/777" method="post"><input type="hidden" name="authenticity_token" value="edit-tok" autocomplete="off" /></form>`;
  let progressCalls = 0;
  let renamed: Record<string, string> = {};

  beforeEach(() => {
    progressCalls = 0;
    renamed = {};
    fake.on("GET /upload/select", html(RAILS_PAGE("csrf-up")));
    fake.on("POST /upload/files", json([{ id: 555, workflow: "uploading", error: null }]));
    fake.on("GET /upload/progress.json", (r, res) => {
      progressCalls++;
      const done = progressCalls >= 2;
      json([{ id: 555, workflow: done ? "success" : "processing", error: null, activity: done ? { id: 777 } : null }])(r, res);
    });
    fake.on("GET /activities/777/edit", html(EDIT_PAGE));
    fake.on("POST /activities/777", (r, res) => {
      renamed = Object.fromEntries(new URLSearchParams(r.body.toString()));
      redirect("/activities/777")(r, res);
    });
    fake.on("GET /athlete/training_activities/777", (r, res) =>
      json(trainingActivity({ id: 777, name: renamed["activity[name]"] ?? "Morning Ride", sport_type: renamed["activity[sport_type]"] ?? "VirtualRide" }))(r, res),
    );
  });

  it("uploads like the web uploader and polls until the activity exists", async () => {
    const result = await web.uploadFit(new Uint8Array([9, 9, 9]), { filename: "merged.fit" });
    expect(result).toEqual({ activityId: "777" });

    const post = req("POST", "/upload/files")[0]!;
    expect(post.headers["x-csrf-token"]).toBe("csrf-up");
    expect(post.headers["x-requested-with"]).toBe("XMLHttpRequest");
    const body = post.body.toString("latin1");
    expect(body).toMatch(/name="_method"\r\n\r\npost/);
    expect(body).toMatch(/name="authenticity_token"\r\n\r\ncsrf-up/);
    expect(body).toMatch(/name="files\[\]"; filename="merged.fit"/);

    expect(req("GET", "/upload/progress.json")[0]!.query.get("ids[]")).toBe("555");
    expect(progressCalls).toBe(2);
    expect(renamed).toEqual({}); // upload alone doesn't touch the activity
  });

  it("updateActivity submits the edit form and verifies the result", async () => {
    fake.on("GET /athlete/training_activities/777", (r, res) =>
      json(
        trainingActivity({
          id: 777,
          name: renamed["activity[name]"] ?? "Morning Ride",
          sport_type: renamed["activity[sport_type]"] ?? "Ride",
          description: renamed["activity[description]"] ?? null,
        }),
      )(r, res),
    );
    await web.updateActivity("777", { name: "Watopia merged", description: "two parts", sportType: "VirtualRide" });
    expect(renamed).toEqual({
      utf8: "✓",
      _method: "patch",
      authenticity_token: "edit-tok",
      "activity[name]": "Watopia merged",
      "activity[description]": "two parts",
      "activity[sport_type]": "VirtualRide",
    });
  });

  it("accepts the uploader's JSON-labelled-as-text/plain answers (seen live 2026-12-13)", async () => {
    const textPlain = (body: unknown) => (_r: unknown, res: import("node:http").ServerResponse) =>
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(JSON.stringify(body));
    fake.on("POST /upload/files", textPlain([{ id: 555, workflow: "uploading", error: null }]));
    fake.on("GET /upload/progress.json", textPlain([{ id: 555, workflow: "success", error: null, activity: { id: 777 } }]));
    await expect(web.uploadFit(new Uint8Array([1]), { filename: "m.fit" })).resolves.toEqual({ activityId: "777" });
  });

  it("shows what Strava actually answered when it isn't JSON", async () => {
    fake.on("POST /upload/files", (_r, res) => res.writeHead(200, { "content-type": "text/html" }).end("<html><body>  Something   went wrong </body></html>"));
    await expect(web.uploadFit(new Uint8Array([1]), { filename: "m.fit" })).rejects.toThrow(
      /expected JSON but got "text\/html": <html><body> Something went wrong <\/body><\/html>/,
    );
  });

  it("accepts the {progress: [...]} wrapper and activity_id field variants", async () => {
    fake.on("GET /upload/progress.json", json({ progress: [{ id: "555", workflow: "complete", activity_id: "777" }] }));
    await expect(web.uploadFit(new Uint8Array([1]), { filename: "m.fit" })).resolves.toEqual({ activityId: "777" });
  });

  it("explains duplicate rejections", async () => {
    fake.on("GET /upload/progress.json", json([{ id: 555, workflow: "error", error: "merged.fit duplicate of activity 123", activity: null }]));
    const err = await web.uploadFit(new Uint8Array([1]), { filename: "m.fit" }).catch((e) => e);
    expect(err.message).toMatch(/rejected the merged upload as a duplicate: merged.fit duplicate of activity 123/);
    expect(err.hint).toMatch(/start time/);
  });

  it("fails loudly if the rename does not stick", async () => {
    fake.on("POST /activities/777", redirect("/activities/777")); // ignores the form
    await expect(web.updateActivity("777", { name: "Wanted" })).rejects.toThrow(/name is "Morning Ride"/);
  });

  it("checks errors before success: a duplicate status carrying an existing activity id is an error", async () => {
    fake.on("GET /upload/progress.json", json([{ id: 555, workflow: "error", error: "duplicate of activity 123", activity: { id: 123 } }]));
    await expect(web.uploadFit(new Uint8Array([1]), { filename: "m.fit" })).rejects.toThrow(/duplicate of activity 123/);
  });

  it("times out with a pointer to the training page", async () => {
    fake.on("GET /upload/progress.json", json([{ id: 555, workflow: "processing", error: null, activity: null }]));
    web = new StravaWeb({ session: web.session, baseUrl: fake.url, pollIntervalMs: 1, uploadTimeoutMs: 20 });
    await expect(web.uploadFit(new Uint8Array([1]), { filename: "m.fit" })).rejects.toThrow(/was not processed within/);
  });

  it("reports rate limiting", async () => {
    fake.on("POST /upload/files", json({ error: "max uploads exceeded" }, 429));
    await expect(web.uploadFit(new Uint8Array([1]), { filename: "m.fit" })).rejects.toThrow(/too many uploads/);
  });
});

describe("DuplicateUploadError", () => {
  it("extracts the duplicated activity id from Strava's message variants", async () => {
    const { DuplicateUploadError } = await import("../src/errors.ts");
    expect(new DuplicateUploadError("test.fit duplicate of activity 14296882").duplicateOf).toBe("14296882");
    expect(new DuplicateUploadError("duplicate of <a href='/activities/987'>Morning Ride</a>").duplicateOf).toBe("987");
    expect(new DuplicateUploadError("duplicate").duplicateOf).toBeUndefined();
  });
});
