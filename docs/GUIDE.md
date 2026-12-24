# Using Stressy

## Before a run

1. Save your work. The computer will get hot and slow, and may crash if it has a fault.
2. Open [stressy.dev](https://stressy.dev).
3. Connect power, keep a laptop's lid open, and keep the Stressy window visible. Browsers slow down or suspend hidden pages.
4. Stop the computer sleeping while plugged in:
   - **macOS:** change the sleep settings, or run `caffeinate -dims` in Terminal and leave it open (Control-C stops it).
   - **Windows:** open **Settings > System > Power & battery** (or **Power & sleep** on Windows 10) and set screen and sleep to Never while plugged in.
   - **Linux:** change the power settings, or run `systemd-inhibit --what=sleep:idle sleep infinity` in a terminal and leave it open (Control-C stops it). The command does not keep the screen on.
5. To work offline, wait for "Offline assets verified", then reload once before you disconnect.

## Run

1. Choose a workload, a duration and an intensity. **High** suits most fault-finding. Try **Extra high** briefly before a long run, because it can make the computer slow to respond.
2. Add a job reference if it helps. Do not enter customer names or serial numbers.
3. Press **Start** and leave the computer alone. If Start is disabled, the reason is beside it.
4. Use **Mark moment** to record the time of anything you notice.
5. If the run pauses, read the reason before you press **Resume**. Paused time is not counted.

## Choose the graphics card (Windows and Linux)

A computer with two graphics chips may run the GPU workload on either one. Stressy asks for the faster one, but the browser and operating system decide. **Pre-flight > Details** shows the name the browser gives, and the exported report records the name used by the run.

**Windows 11:** open Settings > System > Display > Graphics, select your browser, choose **Options**, then **High performance**, then **Save** ([Microsoft](https://support.microsoft.com/en-us/windows/optimizations-for-windowed-games-in-windows-11-3f006843-2c7e-4ed0-9a5e-f9389e535952)). If the browser is not listed, add its `.exe` file first ([Intel's steps](https://www.intel.com/content/www/us/en/support/articles/000090168/graphics.html), which also cover Windows 10).

**Linux:** close every browser window, then start the browser from a terminal. Replace `firefox` with your browser's command.

- Mesa drivers ([documentation](https://docs.mesa3d.org/envvars.html)): `DRI_PRIME=1 firefox`
- NVIDIA's own driver ([documentation](https://download.nvidia.com/XFree86/Linux-x86_64/595.84/README/primerenderoffload.html)): `__NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia firefox`

Then restart the browser and check the name. These steps have not been tested with Stressy on real hardware. Some browsers hide or shorten the name, so it may not tell two cards apart. In that case, check the operating system's GPU monitor during a short run.

## Repeat the same test

Save the settings as a recipe file and import it on another computer. The recipe holds the workload, intensity, duration, advanced settings and seed. Compare results only between runs of the same recipe and Stressy version.

## After a run

1. Read the outcome and any anomalies. They describe what the browser recorded, not whether the hardware is healthy.
2. Choose Reproduced, Not reproduced or Inconclusive, and add notes.
3. Export the JSON for the full record, or the report for a one-page summary. Both include the graphics name the browser gave, which describes your computer.

**Export anything you need to keep.** Records stay in that browser only, and the browser can delete them.

Runs of 15 minutes or less do not check for slowdown, because the comparison needs the first 15 minutes as a baseline. The result says so.

## If the computer or browser crashes

Open the same address in the same browser. The run appears as Interrupted, with its last saved time. Stressy cannot know the cause. **Copy log window** copies the local time range and a command for checking the system logs around that time: `log show` on macOS, `Get-WinEvent` in PowerShell on Windows, and `journalctl` on Linux.

## Display inspection

This separate page shows full-screen colours and patterns. Lower the brightness first, because some patterns are harsh.
