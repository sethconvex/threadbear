# Cross-platform UI stories

`catalog.json` is the declarative list of core Threadbear screens and states
used to capture real screenshots across Mac, iPhone, Android, and Web and view
them side by side.

All captures are opt-in dev commands. Nothing here runs in `./check.sh` or CI,
and generated PNGs, baselines and manifests go into the git-ignored `.stories/`
folder so repositories and forks stay small.

## Quick start

```bash
# Capture all four platforms (Mac, iPhone, Android, Web) in dark + light mode
node scripts/stories/capture.mjs

# Capture a single platform or subset of stories
node scripts/stories/capture-desktop.mjs --themes dark
node scripts/stories/capture-ios.mjs --themes dark,light
node scripts/stories/capture-android.mjs --story thread/
node scripts/stories/capture-web.mjs --themes dark,light

# Open the side-by-side viewer (or export a single-file bundle)
node scripts/stories/serve.mjs
node scripts/stories/bundle.mjs --max-px 1280
```

## Baselines and visual diffs

Save the current captures as a local baseline in `.stories/baseline/`:

```bash
node scripts/stories/capture.mjs --save-baseline
```

Subsequent captures compare each PNG's SHA-256 hash against the saved baseline
and mark changed shots in `.stories/manifest.json`. The viewer offers a
draggable before/after curtain and pixel-difference overlay for any changed shot.

## How each platform captures

- **Mac (`desktop`):** Drives the headless GPUI build through
  `desktop/scripts/dev-app.sh --mock` (using `mock-runner/fixtures/`), so it
  never touches your real data folder or pulls a window over your screen. If
  `runner.json` configures a Mac in `updateBuildHosts`, builds offload there
  automatically.
- **iPhone (`ios`):** Builds the Debug simulator app and runs `FakeBackend`
  launch flags on the worktree's simulator (`ios/scripts/sim.sh`). If
  `runner.json` has a Mac in `updateBuildHosts` (or `--host <ssh-host>` is
  given), the Xcode build and simulator run offload there and PNGs copy back to
  `.stories/shots/ios/`; pass `--local` to run on this Mac instead. The bundle
  ID is read from `ios/Threadbear.xcodeproj/project.pbxproj`, so forks work
  without editing scripts.
- **Android (`android`):** Boots a throwaway local Convex backend seeded via
  `scripts/stories/seed-convex.ts`, builds `:app:assembleFdroidDebug`, runs a
  per-checkout headless Android emulator, and captures every supported Compose
  screen in dark and light mode. Offloads to a configured `updateBuildHosts`
  host with an Android SDK + `convex-local-backend` when set (pass `--local` to
  run locally). The package ID is read from `android-native/app/build.gradle.kts`,
  so forks work as-is.
- **Web (`web`):** Starts the same throwaway local Convex backend, builds `web/`
  with Vite, serves it on loopback, and drives headless Chrome over Node's
  built-in WebSocket CDP in dark and light mode (zero Playwright/Puppeteer deps).
