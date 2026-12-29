# Contributing

Bug reports, test results from other computers and focused fixes are welcome. Open an issue before starting a large change. Read the design rules in [AGENTS.md](AGENTS.md); they apply to people as well as coding agents.

## Set up

Use Node.js 24.

```sh
npm ci
npx playwright install chromium firefox webkit
npm run dev
```

| Command | Purpose |
|---|---|
| `npm run dev` | Development server, without the offline cache |
| `npm run build` | Type-check, build and generate the service worker |
| `npm run preview` | Serve the production build locally |
| `npm test` | Unit tests |
| `npm run test:e2e` | Browser tests against the production build |
| `npm run check` | All of the above checks |
| `npm run format` | Format `src/` and `tests/` |

Set `STRESSY_TEST_PORT=4289` to run browser tests on another port. Playwright will not reuse a running server.

### Simulate a long run

Add `?sim=1&timescale=600` to the development address. It uses virtual time and fake counters, and starts no load. In the console, `window.__stressy.inject(type, engine?)` accepts `stall`, `rate_drop`, `context_loss`, `gap`, `verification_failure` and `clear`. `window.__stressy.crash()` imitates a crash for testing recovery. Reports are labelled as simulated.

## Tests

- **Unit tests** cover logic, timing and failure paths, using fake timers.
- **Browser tests** have one file per area. Shared steps live in `helpers.ts`, and preview pixel checks in `previews.ts`.
- Wait for visible state, not a fixed time. Use `waitForTimeout` only to prove that something does not happen, with a `Deliberate:` comment.
- Measure latency inside the page, not from the test runner.
- Tests run in parallel. Do not rely on order, a fixed port or another test's data. Use `testOrigin()` or `devServer()` for a server of your own, and `--workers=1` to check whether a failure needs parallel load.
- Give a run that the test stops itself `OPEN_ENDED` seconds. A short run can finish first on a slow machine.
- A regression test should fail without the fix. Check that before committing.
- On Linux without a graphics card, headless Firefox has no WebGL2. Run it as CI does: `xvfb-run -a npm run test:e2e -- --project=firefox --headed`.

### Optional secret scanning hook

Install Gitleaks separately, then enable the tracked staged-file hook in this checkout:

```sh
git config core.hooksPath .githooks
```

The hook scans staged changes with redacted output. To opt out again, run `git config --unset core.hooksPath`.
CI also scans changes with Gitleaks. If a real secret is detected, treat it as exposed and rotate it; do not paste it into an issue or pull request.

Pull requests run the unit tests and build, then the browser tests in Chromium on Linux and Windows, Firefox on Linux and WebKit on macOS. These are virtual machines, so passing is not evidence from real hardware. Failed runs keep traces for seven days, so use made-up data in tests.

## Pull requests

1. Branch from `main` with a short name, such as `fix/media-resume`.
2. Use conventional commits, such as `fix: preserve media progress after resume`. Keep unrelated cleanup out.
3. Describe the problem, the new behaviour, what you checked and what you did not.
4. Pull requests are squash-merged once checks pass and the owner approves.

## Bundled video

`public/media/stress-pattern.mp4` is generated from FFmpeg's `testsrc2` source, with muted colour and bounded brightness. It contains no third-party footage. To regenerate it with an FFmpeg build that includes libx264:

```sh
ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=1280x720:rate=30 -vf 'format=rgb24,lutrgb=r=45+25*val/255:g=45+25*val/255:b=45+25*val/255,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709' -t 6 -an -c:v libx264 -profile:v baseline -level 3.1 -pix_fmt yuv420p -crf 12 -movflags +faststart+write_colr public/media/stress-pattern.mp4
node scripts/check-preview-video.mjs
```

The second command checks every frame against the brightness and red limits. Changing the clip also changes the decoding load.

## Releases

**Merging to `main` publishes to `stressy.dev`** through Netlify. Only the owner releases or rolls back.

1. Check that the pull request passed and that no long run is using the live site.
2. Merge, then open `/build.json` on the live site and note the build ID.
3. In Safari, wait for "Offline assets verified", run Combined for a minute and export the report. Its build ID should match.
4. Check the page source for `/.netlify/`. A match means the Netlify badge is on; turn it off under Project configuration > General.

To roll back, publish the last good deploy in Netlify. Open tabs keep their old version until every Stressy tab is closed. Do not clear site data, because that deletes local reports.
