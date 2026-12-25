# Compatibility and hardware testing

Last updated 25 December 2026.

## What has been tested

| System | Evidence |
|---|---|
| M2 Pro MacBook Pro, macOS 27.3, Safari 27.3 | Load measured at every intensity, below. A 12-hour run completed in October on an earlier version, with two pauses |
| Other Apple Silicon Macs | None yet |
| Intel Macs | One 12-hour run in October on an earlier version and an unsupported browser, Safari 15.3. The current version is untested |
| Windows and Linux | Automated tests only, on virtual machines: Chromium on both, Firefox on Linux. No real hardware |

No system has completed an uninterrupted 24-hour run yet.

The build targets Safari 15.6.1 or later, but that version has not been tested. Playwright's WebKit is not the same as Safari. Stressy checks what the browser can do and never blocks by processor, model or browser name.

## Measured load

M2 Pro (12-core CPU, 19-core GPU), Safari 27.3, December 2026. Each figure is one 16 to 20 second sample for the whole computer.

| Workload | CPU | GPU |
|---|---|---|
| GPU, Low | – | 0%, the same as idle |
| GPU, Medium | – | 21% |
| GPU, High | – | 71% |
| GPU, Extra high | – | 100% |
| CPU, High | 74% | – |
| CPU, Extra high | 100% | – |
| Combined, High | 81% | 72% |
| Combined, Extra high | 100% | 100% |

GPU load returned to 0% after every Stop, and every Stop took under 40 ms. Sustained heat and memory growth have not been measured.

## When a workload is unavailable

| Workload | Needs | If missing |
|---|---|---|
| CPU | A worker that starts and reports work | Start is disabled for profiles using it |
| GPU | A WebGL2 hardware context that draws and reads back | Same. No WebGL1 or software fallback |
| Memory | A worker and bounded arrays | Same. Allocation failures are recorded |
| Video | The bundled H.264 clip decodes and plays | Same. Refused or stalled playback is recorded |
| Saving | IndexedDB | The run and export still work; a warning shows |
| Wake lock | Browser support; Safari 16.4 or later | Prevent sleep in the system settings |
| Offline | Every file of this version is cached | Offline readiness is not claimed |

Safari reports only 4 or 8 processors, so the processor count in a report is a hint.

## Testing on a new computer

Use the production build, mains power and a visible window. Record the model, memory, operating system and browser version. Never record serial numbers.

1. **Load.** Note CPU and GPU use at idle. Run CPU, GPU and Combined for ten minutes each at High. Each should sit clearly above idle and fall after Stop.
2. **Control.** Try Extra high for ten minutes. The page should still respond, and Stop should act within a second.
3. **Memory.** Run Combined at High for two hours. Memory use should level off.
4. **Recovery.** Hide the tab, sleep and wake the computer, close the tab and force-quit the browser during short runs. Time away should not be counted, Resume should be manual, and a killed run should reopen as Interrupted.
5. **Offline.** Wait for "Offline assets verified", reload, disconnect, reload again and run Combined for a minute.
6. **Endurance.** Run Combined at High for 24 hours. A pause means it does not count as uninterrupted.
