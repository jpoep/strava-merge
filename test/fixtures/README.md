# Test fixtures

- `zwift-turbo.fit` — a real Zwift ride (New York world, 2021-07-22, 3168 records,
  16 laps) taken from the FITfileR R package
  (https://github.com/grimbough/FITfileR, `inst/extdata/Activities/zwift-turbo.fit`),
  licensed under the Artistic License 2.0. Used to check the merge against a
  real Zwift file structure (12-byte header, `localTimestamp: 0`, bogus 2015
  `device_info` timestamp, …).

If Zwift changes its file format, drop a fresh (non-private) Zwift FIT here and
add it to `test/real-zwift.test.ts`.
