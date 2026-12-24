# Using Stressy

## Before a run

1. Save your work. The computer will get hot and slow, and may crash if it has a fault.
2. Open [stressy.dev](https://stressy.dev).
3. Connect power, keep a laptop's lid open, and keep the Stressy window visible. Browsers slow down or suspend hidden pages.
4. Stop the computer sleeping. On a Mac, change the sleep settings, or run `caffeinate -dims` in Terminal and leave it open.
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

Open the same address in the same browser. The run appears as Interrupted, with its last saved time. Stressy cannot know the cause. On a Mac, **Copy log window** prepares a `log show` command for checking the system logs around that time.

## Display inspection

This separate page shows full-screen colours and patterns. Lower the brightness first, because some patterns are harsh.
