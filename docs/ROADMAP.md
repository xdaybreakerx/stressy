# Roadmap

Stressy is an early, informal tool. It works, but little of it has been proven on real hardware yet.

## Now: confirm it on Macs

- Load, recovery and offline checks on an entry-level Apple Silicon Mac, such as an M1 MacBook Air, and on an M2 Pro.
- One uninterrupted 24-hour run on each.
- A person's review of previews, display patterns, keyboard use and zoom in Safari.

The steps are in [compatibility](COMPATIBILITY.md#testing-on-a-new-computer).

## Next: Windows and Linux

The workloads use standard web features, so most of the code should carry over. Known work:

- Measure real load in Chrome, Edge and Firefox. GPU work that looks busy can be skipped by the graphics driver, as happened on Apple Silicon.
- Check presets on computers with many more cores, and on ones with weak graphics.
- Replace the Mac-only help: `caffeinate`, `log show` and the sleep-settings text.
- Run the automated tests in Firefox and on Windows.

## Later, if people need it

- Comparing two reports.
- Saved custom presets.
- WebGPU workloads.

## Not planned

Accounts, analytics, uploads and hardware diagnosis. Integration with manufacturers' private diagnostic tools is also out.
