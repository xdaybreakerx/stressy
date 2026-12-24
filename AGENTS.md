# Stressy — repository guidance

Stressy is a no-install, browser-based stress test for reproducing intermittent hardware faults. CPU, GPU, memory and video run alone, together or in phases for up to 24 hours. It records what ran; it does not diagnose hardware.

What matters most: real load, truthful reports, responsive controls and long-run reliability.

**Merging to `main` publishes to `stressy.dev`.** Get the owner's approval before merging, and never merge while a long run is using the live site.

## Documents

| Document | Responsibility |
|---|---|
| [README.md](README.md) | What Stressy is and who it is for |
| [docs/GUIDE.md](docs/GUIDE.md) | How to use it |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | What has been tested, measured load, how to test hardware |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Design, interfaces, bounds and known limits |
| [docs/ROADMAP.md](docs/ROADMAP.md) | What comes next |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Workflow, tests, releases |

Each fact has one home; link to it instead of repeating it. Update the owning document when behaviour changes. Roadmap ideas are not permission to build them. Direct user instructions take precedence.

## Design rules

- Follow KISS and YAGNI. Make the smallest change that solves the current problem. No speculative features, frameworks, services or plugin systems.
- Keep engines, controller, persistence, capability checks and presentation separate. Add an abstraction only for a real dependency.
- Keep vanilla TypeScript, Vite and native DOM controls. There is no component library or runtime dependency.
- The build targets Safari 15.6.1. Tailwind 3.4 and Vite 6 are pinned for it; Tailwind 4 needs Safari 16.4. Do not upgrade either major version without checking the target.
- Detect what the browser can do. Never gate on processor, model, browser name or a guessed GPU. Processor counts are hints.
- Keep workloads, allocations and stored records bounded. Do not probe for memory exhaustion or raise limits silently.
- Keep everything on the device: no backend, accounts, analytics, uploads, third-party scripts or remote media.

## Behaviour that must not regress

- **Check that work is real, not just counted.** Browser counters show submissions. Apple GPUs skipped fully covered draws while the draw counter kept rising. When changing a workload, measure its cost on real hardware.
- Outcomes are explicit: initialising, running, paused, completed, stopped, interrupted or failed. Ignore messages from old sessions.
- Resume is always manual after a hidden page, a time gap, missing progress or a failure. Never restart a run automatically.
- Active time excludes paused and uncertain intervals. Wall time and gaps are recorded separately.
- Start is disabled when a selected workload is unavailable or a setting is invalid, with the reason shown.
- Stop takes effect within one second and releases every resource.
- Records save every ten seconds and at key moments. A storage failure stays visible and never blocks export.
- Reports keep the resolved settings, seed, preset version, build ID and errors. Never claim a check that did not run.
- Offline readiness needs every file of the same build. A service-worker update waits until old tabs close.
- GPU and video previews start covered. Their output stays within the assessed brightness bound with no saturated-red transitions. Recheck browser output and every video frame after changing the shader or clip. A warning alone does not establish flash safety.
- Display patterns are static and manually controlled. Automatic cycling would need assessed timing and a Pause control.

## Code map

| Location | Responsibility |
|---|---|
| `src/types.ts`, `src/profiles.ts` | Contracts, bounded settings, versioned presets, seeded phases |
| `src/capabilities.ts` | Browser capability probes |
| `src/controller.ts` | Session state, phases, supervision, active time, gaps |
| `src/evidence.ts` | Samples, baselines, anomalies, outcome |
| `src/engines/`, `src/workers/` | CPU and memory workers, WebGL2, video playback |
| `src/persistence.ts`, `src/ownership.ts` | IndexedDB records, one running tab at a time |
| `src/session-view.ts` | Status wording and derived values. Put new wording here, not in `main.ts` |
| `src/main.ts`, `src/presentation.ts`, `src/timeline.ts`, `src/style.css` | Interface |
| `src/recipes.ts` | Recipes, fingerprint, text report |
| `src/offline.ts`, `scripts/build-sw.mjs` | Offline cache and updates |
| `src/simulation.ts` | Development-only simulation, absent from production builds |
| `display.html`, `src/display.ts`, `src/display.css` | Display inspection page |
| `public/_headers`, `public/media/` | Host headers and the bundled clip |
| `tests/unit/`, `tests/browser/` | Vitest and Playwright tests |

## Finishing a change

- Run `npm run check` for application or build changes. Documentation changes need a link check.
- Add a test that fails without the change. Cover failures and lifecycle, not implementation details.
- Review interface changes by eye, with the keyboard, at high zoom and with reduced motion.
- Automated WebKit is not Safari, and passing tests are not evidence from real hardware. Say what was not checked.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) for branches, commits and pull requests. Do not force-push or bypass branch protection.
