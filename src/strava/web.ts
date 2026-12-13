/**
 * Strava website client: the same HTTP requests the strava.com web UI makes,
 * authenticated with the browser session cookies from `strava-merge login`.
 *
 * Why not the official API? It can't delete activities or download original
 * files. Why not click through the UI with Playwright? Page layouts change far
 * more often than these (Rails-era) endpoints, which have been stable for years.
 *
 * Maintenance notes:
 *  - Every assumption about an endpoint lives in exactly one method below.
 *    When Strava changes something, the error names the method (`where`).
 *  - Every response is checked: status code, content type, and JSON shape (zod).
 *    Nothing is "best effort"; surprises throw StravaChangedError.
 *  - Destructive calls are verified afterwards (deleted activity must 404,
 *    renamed activity must have the new name).
 *  - `strava-merge capture` records a HAR of the real website doing the action,
 *    which is the quickest way to see what changed.
 *
 * Endpoint knowledge as of 2026-12 (see README "How it works"):
 *  - JSON endpoints need `X-Requested-With: XMLHttpRequest`, else they serve HTML.
 *  - Logged out: XHR → 401, page → 302 to /login (or /session, /onboarding).
 *  - CSRF: `<meta name="csrf-token">` on Rails pages; sent as form field
 *    `authenticity_token` and/or `X-CSRF-Token` header.
 */
import ky, { type KyInstance } from "ky";
import { z } from "zod";
import { AppError, DuplicateUploadError, NotLoggedInError, StravaChangedError } from "../errors.ts";
import type { ActivityDetails, StravaClient, UploadResult } from "../merge-flow.ts";
import type { ActivitySummary } from "../select.ts";
import { inputValue, metaContent } from "./html.ts";
import type { Session } from "./session.ts";

export const STRAVA_BASE_URL = "https://www.strava.com";

const XHR = { "x-requested-with": "XMLHttpRequest", accept: "application/json, text/javascript, */*; q=0.01" };
const LOGGED_OUT_PATHS = /^\/(login|session|onboarding)\b/;
const where = (method: string) => `src/strava/web.ts → StravaWeb.${method}()`;

// ---- response schemas (only the fields we use; extra fields are ignored) ----

const Id = z.union([z.number(), z.string()]).transform(String);

/** One entry of GET /athlete/training_activities (also GET /athlete/training_activities/{id}). */
const TrainingActivity = z.object({
  id: Id,
  name: z.string(),
  sport_type: z.string(),
  /** Local wall-clock start time encoded as if it were UTC epoch seconds. */
  start_date_local_raw: z.number(),
  elapsed_time_raw: z.number(),
  moving_time_raw: z.number().nullish(),
  distance_raw: z.number().nullish(),
  description: z.string().nullish(),
});
type TrainingActivity = z.infer<typeof TrainingActivity>;

const TrainingActivitiesPage = z.object({ models: z.array(TrainingActivity) });

/** Element of POST /upload/files and GET /upload/progress.json responses. */
const UploadStatus = z.object({
  id: Id,
  workflow: z.string().nullish(),
  error: z.string().nullish(),
  activity: z.object({ id: Id }).nullish(),
  activity_id: Id.nullish(),
});
type UploadStatus = z.infer<typeof UploadStatus>;
const UploadProgress = z.union([z.array(UploadStatus), z.object({ progress: z.array(UploadStatus) }).transform((o) => o.progress)]);

export function toActivitySummary(a: TrainingActivity): ActivitySummary {
  return {
    id: a.id,
    name: a.name,
    sportType: a.sport_type,
    startLocal: new Date(a.start_date_local_raw * 1000).toISOString().slice(0, 19),
    elapsedS: a.elapsed_time_raw,
    movingS: a.moving_time_raw ?? undefined,
    distanceM: a.distance_raw ?? undefined,
    description: a.description || undefined,
  };
}

export interface StravaWebOptions {
  session: Session;
  baseUrl?: string;
  /** How many pages (20 activities each) `listRecentActivities` fetches. */
  pages?: number;
  pollIntervalMs?: number;
  uploadTimeoutMs?: number;
  log?: (msg: string) => void;
}

export class StravaWeb implements StravaClient {
  readonly session: Session;
  readonly baseUrl: string;
  readonly #http: KyInstance;
  readonly #pages: number;
  readonly #pollIntervalMs: number;
  readonly #uploadTimeoutMs: number;
  readonly #log: (msg: string) => void;
  #csrf: string | undefined;
  #refreshedSession = false;

  constructor(opts: StravaWebOptions) {
    this.session = opts.session;
    this.baseUrl = opts.baseUrl ?? STRAVA_BASE_URL;
    this.#pages = opts.pages ?? 2;
    this.#pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.#uploadTimeoutMs = opts.uploadTimeoutMs ?? 180_000;
    this.#log = opts.log ?? (() => {});
    const jar = this.session.jar;

    this.#http = ky.create({
      baseUrl: this.baseUrl,
      // We check every status ourselves, and we never follow redirects silently:
      // a redirect to /login means "logged out", anything else is unexpected.
      throwHttpErrors: false,
      redirect: "manual",
      timeout: 60_000,
      retry: { limit: 2, methods: ["get"] },
      headers: { "user-agent": this.session.userAgent, "accept-language": "en-US,en;q=0.9" },
      hooks: {
        beforeRequest: [
          ({ request }) => {
            const cookie = jar.getCookieStringSync(request.url);
            if (cookie) request.headers.set("cookie", cookie);
          },
        ],
        afterResponse: [
          ({ request, response }) => {
            for (const c of response.headers.getSetCookie()) jar.setCookieSync(c, request.url, { ignoreError: true });
            if (response.status === 401) throw new NotLoggedInError(`${request.method} ${new URL(request.url).pathname} answered 401`);
            const location = response.headers.get("location");
            if (response.status >= 300 && response.status < 400 && location) {
              const target = new URL(location, request.url);
              if (LOGGED_OUT_PATHS.test(target.pathname)) {
                throw new NotLoggedInError(`${request.method} ${new URL(request.url).pathname} redirected to ${target.pathname}`);
              }
            }
          },
        ],
      },
    });
  }

  activityUrl(activityId: string): string {
    return `${this.baseUrl}/activities/${activityId}`;
  }

  // ---- reading ----------------------------------------------------------------

  async listRecentActivities(): Promise<ActivitySummary[]> {
    const out: ActivitySummary[] = [];
    for (let page = 1; page <= this.#pages; page++) {
      const models = await this.#withSessionRefresh(() => this.#trainingActivitiesPage(page));
      out.push(...models.map(toActivitySummary));
      if (models.length === 0) break;
    }
    return out;
  }

  async #trainingActivitiesPage(page: number): Promise<TrainingActivity[]> {
    const what = `GET /athlete/training_activities?page=${page}`;
    const res = await this.#http.get("athlete/training_activities", {
      searchParams: { new_activity_only: "false", page },
      headers: XHR,
    });
    await expectStatus(res, [200], what, where("listRecentActivities"));
    return (await parseJson(res, TrainingActivitiesPage, what, where("listRecentActivities"))).models;
  }

  /** Returns undefined if the activity doesn't exist (404). */
  async getActivity(activityId: string): Promise<ActivitySummary | undefined> {
    const what = `GET /athlete/training_activities/${activityId}`;
    const res = await this.#http.get(`athlete/training_activities/${activityId}`, { headers: XHR });
    if (res.status === 404) return undefined;
    await expectStatus(res, [200], what, where("getActivity"));
    return toActivitySummary(await parseJson(res, TrainingActivity, what, where("getActivity")));
  }

  async downloadOriginal(activityId: string): Promise<Uint8Array> {
    const what = `GET /activities/${activityId}/export_original`;
    const res = await this.#http.get(`activities/${activityId}/export_original`);
    const noOriginal = (why: string) =>
      new AppError(
        `Activity ${activityId} has no downloadable original file (${why}).`,
        "Only activities that were uploaded as files (like Zwift rides) can be merged. Check the activity at " + this.activityUrl(activityId),
      );
    // Strava redirects to an HTML page when there is no original file (manual entries, app recordings).
    if (res.status >= 300 && res.status < 400) throw noOriginal(`Strava redirected to ${res.headers.get("location")}`);
    await expectStatus(res, [200], what, where("downloadOriginal"));
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/html")) throw noOriginal("Strava answered with a web page");
    return new Uint8Array(await res.arrayBuffer());
  }

  // ---- writing ----------------------------------------------------------------

  /**
   * Deletes via the Rails form the activity page's "Delete" menu item submits.
   * Deleted activities can be restored on strava.com for 30 days.
   */
  async deleteActivity(activityId: string): Promise<void> {
    const what = `POST /activities/${activityId} (_method=delete)`;
    // The 404 check afterwards only proves something if the activity was visible through the same endpoint before.
    if ((await this.getActivity(activityId)) === undefined) {
      throw new StravaChangedError(
        `GET /athlete/training_activities/${activityId} answered 404 before deleting, so deletion could not be verified`,
        where("deleteActivity"),
      );
    }
    const res = await this.#http.post(`activities/${activityId}`, {
      body: new URLSearchParams({ _method: "delete", authenticity_token: await this.csrfToken() }),
      headers: { referer: this.activityUrl(activityId) },
    });
    await expectStatus(res, [200, 204, 302, 303], what, where("deleteActivity"));
    if ((await this.getActivity(activityId)) !== undefined) {
      throw new StravaChangedError(
        `${what} answered HTTP ${res.status} (location: ${res.headers.get("location")}) but the activity still exists`,
        where("deleteActivity"),
      );
    }
  }

  /** Uploads like the web uploader (strava.com/upload/select) does and waits until Strava created the activity. */
  async uploadFit(bytes: Uint8Array, meta: { filename: string }): Promise<UploadResult> {
    const what = "POST /upload/files";
    const token = await this.csrfToken();
    const form = new FormData();
    form.append("_method", "post");
    form.append("authenticity_token", token);
    form.append("files[]", new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }), meta.filename);
    const res = await this.#http.post("upload/files", {
      body: form,
      headers: { ...XHR, "x-csrf-token": token, referer: `${this.baseUrl}/upload/select` },
    });
    if (res.status === 429) throw new AppError("Strava refused the upload: too many uploads (HTTP 429).", "Wait a while and retry.");
    await expectStatus(res, [200, 201], what, where("uploadFit"));
    const started = await parseJson(res, z.array(UploadStatus).length(1), what, where("uploadFit"), { allowTextPlain: true });
    const uploadId = started[0]!.id;
    this.#log(`Upload ${uploadId} accepted, waiting for Strava to process it…`);

    return { activityId: await this.#waitForUpload(started[0]!) };
  }

  async #waitForUpload(initial: UploadStatus): Promise<string> {
    const deadline = Date.now() + this.#uploadTimeoutMs;
    let status = initial;
    for (;;) {
      // Errors first: a duplicate status might carry the id of the EXISTING activity.
      if (status.error || status.workflow === "error" || status.workflow === "duplicate") throw uploadFailed(status);
      const activityId = status.activity?.id ?? status.activity_id ?? undefined;
      if (activityId) return activityId;
      if (Date.now() > deadline) {
        throw new AppError(
          `Upload ${status.id} was not processed within ${this.#uploadTimeoutMs / 1000}s (last state: ${status.workflow ?? "unknown"}).`,
          `Check ${this.baseUrl}/athlete/training — the activity may still appear. If not, retry the upload.`,
        );
      }
      await sleep(this.#pollIntervalMs);
      const what = `GET /upload/progress.json?ids[]=${status.id}`;
      const res = await this.#http.get("upload/progress.json", { searchParams: { "ids[]": status.id }, headers: XHR });
      await expectStatus(res, [200], what, where("uploadFit"));
      const progress = await parseJson(res, UploadProgress, what, where("uploadFit"), { allowTextPlain: true });
      const mine = progress.find((p) => p.id === status.id);
      if (!mine) throw new StravaChangedError(`${what} did not contain upload ${status.id}`, where("uploadFit"));
      status = mine;
    }
  }

  /** Same form the activity's "Edit" page submits. Only the given fields are sent/changed. */
  async updateActivity(activityId: string, details: ActivityDetails): Promise<void> {
    const token = await this.editFormToken(activityId);
    const body = new URLSearchParams({ utf8: "✓", _method: "patch", authenticity_token: token });
    if (details.name !== undefined) body.set("activity[name]", details.name);
    if (details.description !== undefined) body.set("activity[description]", details.description);
    if (details.sportType !== undefined) body.set("activity[sport_type]", details.sportType);

    const what = `POST /activities/${activityId} (_method=patch)`;
    const res = await this.#http.post(`activities/${activityId}`, { body, headers: { referer: `${this.baseUrl}/activities/${activityId}/edit` } });
    await expectStatus(res, [200, 302, 303], what, where("updateActivity"));

    const after = await this.getActivity(activityId);
    const problems: string[] = [];
    if (!after) problems.push("activity not found afterwards");
    else {
      if (details.name !== undefined && after.name !== details.name) problems.push(`name is "${after.name}"`);
      if (details.sportType !== undefined && after.sportType !== details.sportType) problems.push(`sport type is ${after.sportType}`);
      if (details.description !== undefined && (after.description ?? "") !== details.description) problems.push("description differs");
    }
    if (problems.length) throw new StravaChangedError(`${what} answered HTTP ${res.status} but ${problems.join(", ")}`, where("updateActivity"));
  }

  // ---- session & CSRF -------------------------------------------------------------

  /** The authenticity_token of the activity's edit form (read-only; also used by `doctor`). */
  async editFormToken(activityId: string): Promise<string> {
    const what = `GET /activities/${activityId}/edit`;
    const res = await this.#http.get(`activities/${activityId}/edit`);
    await expectStatus(res, [200], what, where("editFormToken"));
    const html = await res.text();
    const token = inputValue(html, "authenticity_token") ?? metaContent(html, "csrf-token");
    if (!token) throw new StravaChangedError(`${what}: no authenticity_token in the edit form`, where("editFormToken"));
    return token;
  }

  /** Page-level CSRF token for XHR/form posts (read-only; also used by `doctor`). */
  async csrfToken(): Promise<string> {
    if (this.#csrf) return this.#csrf;
    const what = "GET /upload/select";
    const res = await this.#http.get("upload/select");
    await expectStatus(res, [200], what, where("csrfToken"));
    const token = metaContent(await res.text(), "csrf-token");
    if (!token) throw new StravaChangedError(`${what}: no <meta name="csrf-token"> on the page`, where("csrfToken"));
    this.#csrf = token;
    return token;
  }

  /**
   * The short-lived `_strava4_session` cookie can be re-minted from the long-lived
   * "remember me" cookies by loading any page. Try that once before giving up.
   */
  async #withSessionRefresh<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof NotLoggedInError) || this.#refreshedSession) throw e;
      this.#refreshedSession = true;
      this.#log("Session expired, trying to refresh it…");
      await this.#http.get("dashboard"); // throws NotLoggedInError if the remember cookies are gone too
      return await fn();
    }
  }
}

function uploadFailed(status: UploadStatus): AppError {
  const msg = status.error || `workflow "${status.workflow}"`;
  if (/duplicate/i.test(msg) || status.workflow === "duplicate") return new DuplicateUploadError(msg);
  return new AppError(`Strava could not process the upload: ${msg}`);
}

async function expectStatus(res: Response, allowed: number[], what: string, at: string): Promise<void> {
  if (allowed.includes(res.status)) return;
  const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
  const location = res.headers.get("location");
  const detail = `${what} answered HTTP ${res.status}${location ? ` → ${location}` : ""}${body ? `: ${body}` : ""}`;
  if (res.status >= 500) throw new AppError(`Strava server error: ${detail}`, "This may be temporary; try again in a few minutes.");
  throw new StravaChangedError(detail, at);
}

/**
 * @param opts.allowTextPlain Strava's uploader endpoints answer JSON labelled
 *   `text/plain` (a jQuery-File-Upload convention); allow that there only.
 */
async function parseJson<S extends z.ZodType>(
  res: Response,
  schema: S,
  what: string,
  at: string,
  opts: { allowTextPlain?: boolean } = {},
): Promise<z.output<S>> {
  const type = res.headers.get("content-type") ?? "";
  const text = await res.text();
  const excerpt = () => text.replace(/\s+/g, " ").trim().slice(0, 200) || "(empty body)";
  const jsonLike = type.includes("json") || (opts.allowTextPlain && type.includes("text/plain"));
  if (!jsonLike) throw new StravaChangedError(`${what}: expected JSON but got "${type || "no content type"}": ${excerpt()}`, at);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (e) {
    throw new StravaChangedError(`${what}: invalid JSON: ${excerpt()}`, at, { cause: e });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new StravaChangedError(`${what}: response has a different shape:\n${z.prettifyError(parsed.error)}`, at);
  return parsed.data;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
