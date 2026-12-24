# Stressy

Repeatable hardware stress testing in a browser tab. Nothing to install.

**[Open Stressy](https://stressy.dev)**

## The problem

Some faults only show up under load: a computer that freezes after an hour, restarts when it gets hot, or glitches while playing video. Quick diagnostics often pass.

Reproducing these faults usually means installing several tools, each with its own settings and no shared record of what ran. That is slow on a computer you are repairing for someone else, and impossible on one you cannot install software on. It is also hard to repeat the same test on a second machine, or after a repair.

## What Stressy does

- **Loads the hardware from a web page.** CPU, GPU, memory and video run alone, together or in phases, for up to 24 hours.
- **Repeats the same test.** Four presets, fixed seeds and shareable recipe files give the next machine the same settings.
- **Records what happened.** It logs pauses, slowdowns, failed memory checks and lost graphics contexts with their times, then exports a JSON file or a one-page report.
- **Survives a crash.** The record is saved every ten seconds, so a run that takes the computer down can usually be reopened.
- **Works offline and stays private.** After the first visit it runs without a connection. There are no accounts, analytics or uploads.
- **Checks the display.** A separate page shows full-screen colours and patterns for finding dead pixels and uneven backlights.

## What it cannot tell you

A completed run shows that the work ran. It does not prove the hardware is healthy, and a fault during a run does not say which part failed. A browser cannot read temperatures, fan speeds or real utilisation, and it can only reach a small part of memory.

Stress testing makes a computer hot and slow, and can trigger the fault you are looking for. **Save your work first.**

## Where it works

| System | Status |
|---|---|
| Apple Silicon Mac, Safari | Main target. Load measured on an M2 Pro |
| Intel Mac, Safari | Should run. Current version untested |
| Windows and Linux | Planned. The page may run, but load is unmeasured and some help text is for Macs only |

Details are in [compatibility](docs/COMPATIBILITY.md) and the [roadmap](docs/ROADMAP.md).

## Use it

1. Open [stressy.dev](https://stressy.dev), connect power and keep the window visible.
2. Choose a workload, a duration and an intensity, then press **Start**.
3. When it finishes, read the outcome and export the report.

The [guide](docs/GUIDE.md) covers long runs, crashes and offline use.

## Report a problem

Open a GitHub issue, say what you did and what happened, and attach the exported JSON. **Issues are public.** The file contains your notes and job reference, so remove names, job numbers and other private details first.

## Develop

Use Node.js 24.

```sh
npm ci
npm run dev                        # development server
npm run build && npm run preview   # production build, with offline support
```

Run the tests:

```sh
npx playwright install chromium webkit
npm run check
```

[CONTRIBUTING.md](CONTRIBUTING.md) explains the workflow and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) how it works. To host your own copy, serve `dist/` from the root of any HTTPS static host, with the headers in `public/_headers`.

## Licence

[MIT](LICENSE)
