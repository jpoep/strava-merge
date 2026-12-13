#!/usr/bin/env node
// Thin shim so `bun link` / `bunx strava-merge` work. Node >= 24 runs the
// TypeScript sources directly (type stripping), so there is no build step.
import "../src/cli.ts";
