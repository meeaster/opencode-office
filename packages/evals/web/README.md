# Office evaluations viewer

This mobile Rune client reads the same origin as `office-eval serve`. The bundle
contains no evaluation data. **Questions** groups decisions by area. Tap a
question to see the answer, pre-registered criteria, comparisons, missing
evidence and the runs that contributed. Evidence links request the question’s
first selected panel. Tap an evidence case to see the contributing reviews,
vote counts and recorded answer-key versions.

**Evals** lists the definitions. Open an eval for its process and cases, then
tap a step or case to inspect the task, checks and grading. **Coverage** shows
completed repetitions per case and setup (model, effort and skill). Tap a
setup header for its full name. **Questions** links to the decisions this
eval informs. **History** lists runs, newest first.

A run opened from History uses the eval's default judge panel. The **Judges**
selector also offers **All judges**. If the requested panel is unavailable,
the viewer indicates that it is showing all judges.

**Models** compares efforts within a role. Select **Reviewer** or **Judge**,
then choose a measure. Tap a model × effort cell for its profile and the
questions and runs behind it. The all-run calibration table is under
**Models → Judge**. An invalid-rate chip marks judge efforts with invalid
requests across all runs. Tap the effort for the counts. In compact labels, L, M and H stand for low, medium
and high effort.

**Owner decisions** shows the current personal and work choices separately
from the automatic quality result. Record decisions locally. Tap **Rules &
history** for the current rule, earlier verdicts and dated decision notes.
For blind comparisons, each side shows preference share, its 95% range,
meaningful and critical differences and serious false alarms. No-preference
votes count in the denominator. Tap the pair count and a case to see each
judge’s preference, A/B mapping, differences and reasons.

Effort questions show one verdict per model. Tap a row to see paired
values at each effort, or **Rules & history** to inspect the thresholds.
Pending means there is too little evidence to choose. Provisional
results include early leanings and comparisons using a draft reference key.
Confidence applies to the comparison. Profiles show observed values, including
reviews or votes that have no matching result at the other effort.

**Running** appears across the viewer while evaluations are active.
Tap a job for progress, elapsed times, spend against budget and the latest
event. The same view shows the outcome and links to questions and runs.
**Evals → Recent jobs** reopens finished jobs while the server lists them.
The detail includes the reason for stopping and the plan ID when recorded. A lost worker appears as failed.

Running and queued sessions come first. Issues stay visible. Tap **Completed**
to show or hide finished sessions. Its header totals local session costs and
averages CPU seconds across measured process trees, counting each shared
judge server once. The group starts closed
even on finished jobs, and keeps its state while the job refreshes.

When a forecast is available, the solid bar tracks elapsed time. The shaded
band marks the likely total duration (p10–p90), with a tick at p50. Overrun
means the job crossed a p90 estimate. Without a forecast the bar tracks
completed requests. Tap a session for token counts, ordered tool calls and
direct subagents. Timelines share a scale from the first to last tool timestamp
in that session. A cross marks an error. “not captured” means tool history was
unavailable, while zero calls means capture was active. Counts and costs are
local to each session. Older jobs may have no snapshot.

Jobs show running requests, current limits and configured limits by kind
and provider when available. Pressure pauses new work. CPU and RAM bars show
host usage. Peak Δ is the largest increase since the job began. Temp
and worktree may share a volume. Session peak RSS, CPU time and disk
include the root process tree. A **Shared server** heading identifies
server-wide measurements. Session elapsed time uses the recorded wall time.

**Models → Room → Machine** shows current headroom and how many requests
might fit per model, effort and task kind. Reviews need footprint samples.
Judge counts show provider capacity even without samples. The server marks
confidence low for fewer than five samples.

**Models → Room → Subscriptions** shows provider usage and reserve ceilings for each window.
The tick marks the ceiling. The remaining allowance for evals is shaded.
Daily adds an allowance at each reset-relative day boundary. Flat uses a fixed
ceiling; none uses provider quota.
Reading, next step and reset times use local month/day and time. A missing reading is shown separately.

Confidence is the weakest criterion’s score out of 100. The bars show its
history, oldest first. Both screens show the question direction supplied
by the API alongside the overall score. The home page uses question summaries.
**Next step** previews the estimated cost including grading and the number
of reviews. It does not start a run.

Drag across the values to reveal more columns. The first column stays
fixed. Tap an arm, judge, case or metric header for its full name or
definition. Tap **i** for confidence limits, **Criterion** for a single
rule, or the gap count for the missing evidence and individual costs.
A dash in a skill header means no skill. Coverage uses defined cases × tested setups as its denominator. A repeated combination counts once. The API supplies coverage, spend, run scores and answer-key versions.

The URL fragment identifies the page and selected judge panel. Use browser Back or the **Back** button
to retrace a question and its evidence. On linked detail screens, a swipe
right from the left gutter also goes back. **Refresh** updates the current page
without reloading WASM. Changing panels requests a fresh run report.
A failed refresh keeps the previous results visible.

Costs for subscription usage are API-equivalent estimates. Per-review
costs combine subject and judge costs only when both are recorded. An
asterisk marks partial estimates. Bugs caught is the percentage of known
defects found; false alarms are counted per clean case. A dash means the
measure was not recorded.

## Build and serve

Check [viewer admission](../../../docs/nix/services.md#viewer-admission)
before building. The build requires reviewed receipts, `VIEWER_CARGO_HOME`
and `WASM_BINDGEN_ARCHIVE` as described there. Publishing also needs
`flock` (util-linux), gzip, GNU coreutils and findutils.

From this directory, with `OFFICE_DIR` set to the office containing the runs:

```sh
export RUNE_SOURCE=/path/to/rune
./build.sh "$OFFICE_DIR/evals/web"
office-eval serve --port 8789 --web-dir "$OFFICE_DIR/evals/web" --base-path /evals
```

Open `http://127.0.0.1:8789/evals/`. Omit `--base-path /evals` to use `/`.
Keep the server private: run reports can contain sensitive evaluation output.

The first argument overrides `OUT_DIR`, which defaults to `dist` beside the
script. Use a dedicated output directory. The script stages a Cargo project
with the pinned Rune archive and a link to the viewer source under
`CARGO_TARGET_DIR` (default `.build`). It emits the HTML, WASM, JavaScript,
snippets, Rune and font licenses and gzip sidecars. Serve the whole output directory.
No Trunk or Node runtime is needed. The OpenCode theme follows system
appearance. Browsers without a WebGPU adapter use Rune's CPU canvas.

### Local preview only

`OFFICE_EVALS_VIEWER_LOCAL_PREVIEW=1` uses the local Cargo cache and
`wasm-bindgen` 0.2.129 on PATH, and skips collection receipts. It still
checks the pinned Rune revision, the screened lock and each crate checksum.
The 72-hour age floor is waived for the pinned Rune revision in previews only. Missing
local inputs stop the build. No dependencies are fetched. Use Bash, GNU
tools, gzip, flock, Python 3.11+ and Rust 1.100.1 with the WASM target.

From this directory, with `RUNE_SOURCE` pointing at the pinned checkout:

```sh
dir=$(mktemp -d)
OFFICE_EVALS_VIEWER_LOCAL_PREVIEW=1 ./build.sh "$dir/viewer"
office-eval serve --port 8789 --web-dir "$dir/viewer" --base-path /evals
```

Open `http://127.0.0.1:8789/evals/`. Keep it private: reports may contain
sensitive material. A preview requires a new output directory and records
`"admitted": false` and `"unadmitted": ["rune-age-waived-by-owner", "collection-receipts-skipped", "local-toolchain"]`
in `build.json`. Run `bash test-preview.sh` with the same local inputs to check
the refusal paths, compile a temporary preview and verify its publication.
Never deploy a preview to the held service,
Nix packages or releases. The switch is rejected under CI and Nix builds;
release automation must set `OFFICE_EVALS_VIEWER_RELEASE=1`. Start a new
directory for each preview build. To update a dedicated private preview
server, publish that complete directory with its original manifest:

```sh
OFFICE_EVALS_VIEWER_LOCAL_PREVIEW=1 bash publish.sh --local-preview "$dir/viewer" "$preview_root"
```

The tab title identifies an unadmitted preview when the manifest matches
the loaded build. Tap **Preview** in the header for the same status.

## Updating an open viewer

Run the same build command again while the server is running. Each content
hash gets its own immutable `assets/<hash>/` directory, including nested
imports and compressed files. The build replaces `index.html` by rename,
then publishes `build.json` last. Publishes lock the output directory and keep
the latest three bundles, including the active one. Unversioned files revalidate with an ETag.

The viewer listens to `./api/events` (Server-Sent Events). A `version` event
arrives on connection and after publication. **Update available** offers
**Reload** without interrupting the current view. Returning to a visible tab
also checks `./api/version` once. Both endpoints bypass caches. The server
sends a heartbeat comment every 25 seconds. Run changes (including judge attempts),
eval changes and question changes refresh the visible page. A `jobs` event
refreshes `./api/jobs` and any open session. Job detail and Machine refresh
`./api/machine` independently of provider usage. A `room` event refreshes
open subscription readings. Elapsed times advance locally while a job runs.
A closed stream retries after one second, doubling up to 30 seconds.
Reconnecting requests fresh data. The last disconnect releases the
shared watchers and timer.

## Check a build

- In a mobile browser, check that `app.<hash>.wasm` is `application/wasm` with
  `Content-Encoding: gzip`. Open a question, follow an evidence run, then
  use browser Back twice. Check that `./api/questions`, `./api/questions/<id>`,
  `./api/evals`, `./api/evals/<id>`, `./api/machine`, `./api/runs/<id>` and `./api/audit` return JSON on their screens.
- Change panels and compare scores with the selected run report. Each case
  averages repeated scores for each judge and trial before combining them. A check mark and green text identify the highest means,
  including ties. In a six-variant run, drag across the values at 375px.
  Check that the scores move with their headers and the labels stay fixed.
  Missing values appear as dashes. The judge table uses
  `meanScore`, `leniencyDelta` and `meanPeerMae` across all runs.
- Refresh and switch runs. Each action should fetch fresh data without a
  second WASM request. Disconnect the server to check retry behavior.
