# Architecture

How Stressy works and where its limits are.

## Shape

Stressy is a static TypeScript page built by Vite. It has no framework, backend or runtime dependency. Two HTML pages share a header and theme: the main app and display inspection.

| Part | Files | Job |
|---|---|---|
| Engines | `src/engines/`, `src/workers/` | Do the work and report progress |
| Controller | `src/controller.ts` | Session state, phases, active time, pauses, supervision |
| Evidence | `src/evidence.ts` | Samples, baselines, anomalies, outcome |
| Storage | `src/persistence.ts`, `src/ownership.ts` | IndexedDB records, one running tab at a time |
| Settings | `src/profiles.ts`, `src/recipes.ts` | Presets, bounds, recipes, fingerprint, text report |
| Wording | `src/session-view.ts` | One pure source for status, band colour, tab title, alerts and channel rows |
| Interface | `src/main.ts`, `src/presentation.ts`, `src/timeline.ts` | Setup, Run, Review, help, charts |
| Offline | `src/offline.ts`, `scripts/build-sw.mjs` | Whole-build cache and video byte ranges |
| Display page | `display.html`, `src/display.ts` | Static patterns. Starts no workload |

An engine provides `probe`, `start`, `pause`, `stop`, `dispose` and events. CPU and memory run in workers. GPU submission and video run on the main thread. Every event carries a session ID, so late messages from an old session are ignored. Dynamic and Endurance are controller phases, not engines.

## Workloads

| Engine | Work | Progress evidence |
|---|---|---|
| CPU | Integer and floating-point loops with a checksum | Operations completed |
| GPU | WebGL2 fragment shader drawn into a texture, one to four passes a frame | Draws, plus GPU completion fences |
| Memory | Writes and verifies exact patterns in 4 MiB blocks | Bytes verified |
| Video | One to four copies of a bundled H.264 clip | Playback time and frames per stream |

**GPU passes are blended on purpose.** Apple GPUs shade only visible pixels, so plain repeated draws are skipped. Each pass mixes with the last one, which forces the work and keeps colours inside the assessed brightness bound.

**The graphics name is information only.** It comes from `RENDERER`, or from `WEBGL_debug_renderer_info` where that says only `WebKit WebGL`. It is cut to 200 characters, and a run keeps at most four. Safari hides the card and Firefox names a group of similar ones. It changes no setting, check or fingerprint.

A memory mismatch is an observation about a browser buffer. It is not a RAM verdict.

## Presets

Version 4. Reports always store the resolved settings, and those are authoritative.

| Setting | Low | Medium | High | Extra high | Hard limit |
|---|---|---|---|---|---|
| CPU workers | 1 | up to 4 | up to 8 | twice the hint up to 16, or the hint above 16 up to 32 | 32 |
| CPU duty | 25% | 50% | 100% | 100% | 100% |
| GPU size | 512 px | 768 px | 1024 px | 2048 px | 2048 px |
| Shader iterations | 16 | 48 | 96 | 128 | 128 |
| GPU passes | 1 | 1 | 3 | 4 | 4 |
| Memory | 32 MiB | 64 MiB | 128 MiB | 256 MiB | 256 MiB |
| Video streams | 1 | 1 | 2 | 4 | 4 |

Workers follow the browser's processor hint. Safari reports only 4 or 8, which is why Extra high doubles hints of 16 or less; larger hints use one worker per reported thread up to 32.

## Time and pauses

- Active time counts only intervals where every selected engine showed progress. Wall time is recorded separately.
- The controller checks every 250 ms. A gap, a clock change or five seconds without progress pauses the run. The unconfirmed tail is removed.
- Time when the page itself was blocked is not charged to an engine, so a short page stall is not reported as a failed worker.
- Resume is always manual. Completion waits until every engine confirms progress up to the planned duration.
- Stop releases resources and ends unresponsive workers after 200 ms.

## Evidence and records

- A sample is taken every ten seconds of active time, whether or not it can be saved. Pauses add none.
- The record is saved every ten seconds and at key moments. A failed save is retried ten seconds later, and three failures in a row are critical.
- The baseline for each phase uses active minutes 5 to 15.
- A five-minute median 20% below baseline is a warning and 40% is critical. It clears below 15%. Each engine and phase is tracked separately. **Runs of 15 minutes or less have no baseline, so slowdown is not checked.**
- Limits per run: 9,000 sample points, 1,440 chart buckets, 1,000 log entries, 500 anomalies, 500 gaps, 100 marks and 4,000 note characters. At the anomaly limit, the oldest non-critical one goes first.
- The newest 20 sessions are kept, plus older ones with notes or an observation, up to 100.
- An unfinished record reopens as Interrupted at its last saved time. What happened after that is unknown, and it cannot be resumed. This includes runs left behind by another tab.
- Reports use schema 2. Older schema 1 records can be exported but not changed.

## Offline and updates

The service worker caches the whole build or nothing, and answers video byte-range requests. A new version waits until every Stressy tab closes, so it cannot replace code under a running session. The build ID is a hash of all source and configuration files.

## Known limits

- The browser cannot measure hardware utilisation, temperature, fan speed or which GPU is in use beyond the name it gives.
- Browsers can throttle or suspend a hidden page, so runs need a visible window and an awake computer.
- Browsers can delete local records. Export anything that matters.
- Memory load stays far below installed RAM and cannot show physical coverage.
- GPU load is tied to the display refresh rate. On an M2 Pro, Low is close to idle.
- Some browsers have no wake lock, so sleep must be prevented in the system settings.
