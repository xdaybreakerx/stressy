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

## Repeat the same test

Save the settings as a recipe file and import it on another computer. The recipe holds the workload, intensity, duration, advanced settings and seed. Compare results only between runs of the same recipe and Stressy version.

## After a run

1. Read the outcome and any anomalies. They describe what the browser recorded, not whether the hardware is healthy.
2. Choose Reproduced, Not reproduced or Inconclusive, and add notes.
3. Export the JSON for the full record, or the report for a one-page summary.

**Export anything you need to keep.** Records stay in that browser only, and the browser can delete them.

Runs of 15 minutes or less do not check for slowdown, because the comparison needs the first 15 minutes as a baseline. The result says so.

## If the computer or browser crashes

Open the same address in the same browser. The run appears as Interrupted, with its last saved time. Stressy cannot know the cause. **Copy log window** copies the local time range and a command for checking the system logs around that time: `log show` on macOS, `Get-WinEvent` in PowerShell on Windows, and `journalctl` on Linux.

## Display inspection

This separate page shows full-screen colours and patterns. Lower the brightness first, because some patterns are harsh.
