/**
 * Error types. Every error the user can hit should be one of these, carrying a
 * `hint` that says what to do next (or which file to fix). The CLI prints the
 * message + hint and exits non-zero; anything else is treated as a bug and gets
 * a full stack trace.
 */
export class AppError extends Error {
  readonly hint: string | undefined;
  constructor(message: string, hint?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.hint = hint;
  }
}

/** The stored browser session is missing or Strava no longer accepts it. */
export class NotLoggedInError extends AppError {
  constructor(detail: string) {
    super(`Not logged in to Strava: ${detail}`, "Run `strava-merge login` to (re-)create the session.");
  }
}

/**
 * Strava answered with something we did not expect (status, redirect, HTML
 * instead of JSON, JSON with a different shape, missing CSRF token, …).
 * This almost always means Strava changed its website. `where` should name the
 * source file that encodes the broken assumption so the fix is obvious.
 */
export class StravaChangedError extends AppError {
  constructor(what: string, where: string, options?: ErrorOptions) {
    super(
      `Unexpected response from Strava: ${what}`,
      `Strava probably changed its website. The assumption lives in ${where}. ` +
        "Run `strava-merge capture` and perform the action manually in the browser to record what the site does now.",
      options,
    );
  }
}

/** Strava refused an upload because it thinks the file duplicates an existing activity. */
export class DuplicateUploadError extends AppError {
  /** Id of the activity Strava says this duplicates, if it told us. */
  readonly duplicateOf: string | undefined;
  constructor(stravaMessage: string) {
    super(
      `Strava rejected the merged upload as a duplicate: ${stravaMessage}`,
      "Strava matches duplicates by start time. Make sure all original parts are deleted (also check https://www.strava.com/athlete/training), then retry the upload.",
    );
    this.duplicateOf = /activities\/(\d+)|duplicate of (?:activity )?(\d+)/i.exec(stravaMessage)?.slice(1).find(Boolean);
  }
}

/** The FIT files cannot be merged safely. */
export class MergeError extends AppError {}
