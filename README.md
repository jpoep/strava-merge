# strava-merge

Merges Zwift / virtual rides from the same day into one Strava activity: it
downloads the original FIT files, merges them locally, and (after you confirm)
deletes the separate activities and uploads the merged one.

```
$ strava-merge
? Activities to merge (space toggles, enter confirms)
 ◉ 2026-12-13 18:02  Zwift - Volcano Circuit in Watopia   9.6 km 0:19:04 VirtualRide #16012345678
 ◉ 2026-12-13 18:23  Zwift - Greater London Flat in London   9.3 km 0:16:12 VirtualRide #16012349999
 …
Merged 5 parts (cycling/virtualActivity): …
? Name of the merged activity  Zwift - Volcano Circuit in Watopia
? Delete activities 16012345678, … on Strava and upload the merged ride as "…"? (y/N)
```

## Setup

Requires Node ≥ 24 (it runs the TypeScript sources directly, no build step).

```sh
bun install
bunx playwright install chromium  # used by tests and `capture`
bun link                          # puts `strava-merge` on your PATH (see the note at the end)
strava-merge login                # log in (Google sign-in works) in the browser window that opens
```

## Usage

| Command | What it does |
| --- | --- |
| `strava-merge` / `strava-merge merge` | Latest day with ≥ 2 virtual rides → select → merge → confirm → replace on Strava |
| `merge --dry-run` | Download and merge only; nothing changes on Strava |
| `merge --date 2026-12-13` | A specific (local) day instead of the latest |
| `merge --name "…"` / `--yes` | Non-interactive use |
| `merge --drop-gps` / `--keep-gps` | What to do with GPS when parts are in different Zwift worlds (asked otherwise). Keeping it only draws lines between the worlds on the map; the distance stays correct |
| `edit <id> --name … [--description …] [--sport-type …]` | Set the details of an activity (e.g. when a merge failed after the upload) |
| `merge --types VirtualRide,VirtualRun` | Which Strava sport types count |
| `list` | Recent activities as the tool sees them |
| `doctor` | Read-only self test of every Strava endpoint the tool uses |
| `upload <file> --name "…" [--sport-type …] [--description …]` | Upload a FIT file (recovery if a merge failed half-way; failed merges print the exact command) |
| `merge-files a.fit b.fit -o out.fit` | Merge local files, no Strava involved |
| `capture [url]` | Logged-in browser that records all strava.com traffic to a HAR file |

### Logging in

`strava-merge login` opens your own Chrome/Chromium/Brave/Edge with a separate
profile, started exactly as if you had launched it yourself: no automation and
no debugging port, so Google sign-in works. Log in, and once Strava shows your
dashboard, close the window (or press Enter in the terminal). The tool then
reopens that profile invisibly for a moment to read the cookies. The profile is
kept in `~/.local/share/strava-merge/browser-profile`, so the next login is
usually one click. Set `STRAVA_MERGE_BROWSER=/path/to/browser` to pick a
specific browser.

If that doesn't work, run `strava-merge login --paste-cookie`. In a browser
where you're logged in to Strava, open DevTools → Network, reload, select the
first `www.strava.com` request and copy its request headers. The Cookie header
alone, the Cookies tab, "Copy as cURL" or the bare `_strava4_session` value from
the Storage tab work too. Paste into the terminal; the input is hidden and read
as soon as the paste is complete. Piping works as well:
`wl-paste | strava-merge login --paste-cookie`. `document.cookie` won't work
because the session cookie is HttpOnly.

State lives in `~/.config/strava-merge/session.json` (cookies, mode 0600) and
`~/.local/share/strava-merge/` (backups, captures). `STRAVA_MERGE_HOME=/some/dir`
overrides both.

## Safety

- Every run writes the original files, the merged file and the activity list to
  `~/.local/share/strava-merge/backups/<date>_<timestamp>/` **before** anything
  is deleted.
- Originals are deleted first, then the merged file is uploaded. Strava rejects
  files whose start time matches an existing activity, so this order is
  required. If a delete fails, nothing is uploaded. If the upload fails, the
  error prints the exact `strava-merge upload …` command to finish by hand.
- The merged file is re-read and checked (integrity, record count, timestamp
  order) before anything is deleted. Each activity must be visible before it is
  deleted and must 404 afterwards. Name and sport type are read back after
  being set.
- If Strava rejects the upload as a duplicate of a part the tool just deleted,
  the tool retries once with all timestamps shifted by 1 s.
- If an activity was cropped on Strava, the tool warns: the original file
  still contains the cropped part, so the merge brings it back.
- With `--yes`, the tool never falls back silently to an older day. If the
  latest ride day has a single ride, it asks for `--date`.
- Deleted activities can be restored on strava.com for 30 days.
- **Lost in the merge:** kudos, comments, photos, gear, privacy settings of the
  originals. The name, description and sport type are carried over.

## How it works

The official Strava API can't delete activities or download original files, so
the tool uses the website's own endpoints with your browser session:

| Step | Request | Code |
| --- | --- | --- |
| Login | Your own browser, started plainly (Google blocks automated ones and ones with a debugging port); afterwards the profile is reopened headless to read the cookies | `src/strava/system-browser.ts` |
| List | `GET /athlete/training_activities?page=N` (XHR, JSON) | `StravaWeb.listRecentActivities` |
| Download | `GET /activities/{id}/export_original` | `StravaWeb.downloadOriginal` |
| CSRF | `<meta name="csrf-token">` from `GET /upload/select` | `StravaWeb.csrfToken` |
| Delete | `POST /activities/{id}` with `_method=delete`, then verifies a 404 | `StravaWeb.deleteActivity` |
| Upload | `POST /upload/files` (multipart `files[]`), poll `GET /upload/progress.json?ids[]=` | `StravaWeb.uploadFit` |
| Rename | `GET /activities/{id}/edit` → `POST /activities/{id}` with `_method=patch`, then verifies | `StravaWeb.updateActivity` |

Why HTTP rather than clicking through the UI with Playwright: these Rails
endpoints have been stable for years, while the page markup changes all the
time. A browser is only used where it's genuinely needed (login, with captcha,
2FA and SSO).

The FIT merge (`src/fit/merge.ts`, Garmin's official `@garmin/fitsdk`) orders
the parts by time and copies all records. It shifts distance so it continues
across parts and keeps every lap, renumbered. It then writes one recomputed
session/activity and keeps the first file's identity (`manufacturer: zwift`), so
Strava still treats the result as a Zwift ride. Pauses between parts are kept as
timer stop/start, so they don't count as moving time. It refuses overlapping
rides, mixed sports, multi-session files and conflicting developer fields
instead of guessing.

## When it breaks

It is built to fail loudly. Every Strava response is checked for status code,
content type and JSON shape (zod). Deletes and renames are verified by reading
the activity back afterwards. An unexpected answer becomes a `StravaChangedError`
that names the method holding the broken assumption.

1. `strava-merge doctor`: shows which endpoint broke (read-only).
2. Logged out? `strava-merge login`.
3. `strava-merge capture`: do the failing action by hand in the browser window,
   close it, then open the HAR (e.g. in Chrome DevTools → Network → import) and
   compare it with the method named in the error. All endpoint knowledge lives in
   `src/strava/web.ts`, one method per endpoint. The HAR contains your session
   cookies, so don't share it unredacted.
4. Update the method and the matching test in `test/web.test.ts` (it runs
   against a fake Strava server, `test/helpers/fake-strava.ts`).

## Development

```sh
bun run check      # tsc + vitest
bun run test
DEBUG=1 strava-merge …   # also print the cause of errors
```

| Path | Purpose |
| --- | --- |
| `src/cli.ts` | Commands (commander) |
| `src/merge-flow.ts` | The workflow; talks to Strava/the user only via interfaces → fully tested with fakes |
| `src/select.ts` | Which activities to merge (pure) |
| `src/fit/merge.ts` | FIT merge (pure) |
| `src/strava/web.ts` | All Strava website endpoints |
| `src/strava/session.ts` | Cookie persistence |
| `src/strava/browser.ts` | Login entry points + HAR capture (Playwright) |
| `src/strava/system-browser.ts` | Starting your browser and reading its cookies |
| `src/doctor.ts` | Self test |
| `test/fixtures/` | A real (public) Zwift FIT file, see its README |

A regular global install won't work because Node refuses to strip TypeScript
types inside `node_modules`. `bun link` symlinks the repo instead, which is fine.

## License

MIT, see [LICENSE](LICENSE). `test/fixtures/zwift-turbo.fit` is from FITfileR (Artistic-2.0), see `test/fixtures/README.md`.
