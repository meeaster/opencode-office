# Office evaluations viewer

This mobile Rune client reads the same origin as `office-eval serve`. The bundle
contains no evaluation data. **Questions** groups decisions by area. Tap a
question to see the answer, pre-registered criteria, comparisons, missing
evidence and the runs that contributed. Evidence links request the question’s
first selected panel and indicate when it is unavailable. **Runs** lists all
runs, newest first.

**Models** compares efforts within a role. Select **Reviewer** or **Judge**,
then choose a measure. Tap a model × effort cell for its profile and the
questions and runs behind it. The all-run calibration table is under
**Models → Judge**. In compact labels, L, M and H stand for low, medium
and high effort.

Effort questions show one verdict per model. Tap a row to see paired
values at each effort, or **Decision rule** to inspect the thresholds.
Pending means there is too little evidence to choose. Provisional
results include early leanings and comparisons using a draft reference key.
Confidence applies to the comparison. Profiles show observed values, including
reviews or votes that have no matching result at the other effort.

**Running** appears above the questions while evaluations are active.
Tap a job for progress, elapsed times, spend against budget and the latest
event. The same view shows the outcome and links to questions and runs.
**Runs → Recent jobs** reopens finished jobs while the server lists them.
A stale job has stopped reporting and its process is gone.

Confidence is the weakest criterion’s score out of 100. The bars show its
history, oldest first. Both screens show the question direction supplied
by the API alongside the overall score. The home page fetches details for
insufficient questions to resolve model names in headlines.
**Next step** previews the estimated cost including grading and the number
of reviews. It does not start a run.

Drag across the values to reveal more columns. The first column stays
fixed. Tap an arm, judge, case or metric header for its full name or
definition. Tap **i** for confidence limits, **Criterion** for a single
rule, or the gap count for the missing evidence and individual costs.
A dash in a skill header means no skill.

The URL fragment identifies the page. Use browser Back or the **Back** button
to retrace a question and its evidence. On linked detail screens, a swipe
right from the left gutter also goes back. **Refresh** updates the current page
without reloading WASM. Changing panels uses the grades already loaded.
A failed refresh keeps the previous results visible.

Costs for subscription usage are API-equivalent estimates. Per-review
costs combine subject and judge costs only when both are recorded. An
asterisk marks partial estimates. Bugs caught is the percentage of known
defects found; false alarms are counted per clean case. A dash means the
measure was not recorded.

## Build and serve

Use Bash, GNU coreutils and findutils, gzip, Rust with `wasm32-unknown-unknown`, and `wasm-bindgen` CLI
0.2.129 (matching `Cargo.lock`). Tested with Rust 1.100.1 and
[anomalyco/rune](https://github.com/anomalyco/rune) at `e323a403d`.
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
with links to the local Rune checkout and the viewer source under
`CARGO_TARGET_DIR` (default `.build`). It emits the HTML, WASM, JavaScript,
snippets, font licenses and gzip sidecars. Serve the whole output directory.
No Trunk or Node runtime is needed. The OpenCode theme follows system
appearance. Browsers without a WebGPU adapter use Rune's CPU canvas.

## Updating an open viewer

Run the same build command again while the server is running. Each content
hash gets its own immutable `assets/<hash>/` directory, including nested
imports and compressed files. The build replaces `index.html` by rename,
then publishes `build.json` last. Earlier bundles remain available to open
tabs. Unversioned files revalidate with an ETag.

The viewer listens to `./api/events` (Server-Sent Events). A `version` event
arrives on connection and after publication. **Update available** offers
**Reload** without interrupting the current view. Returning to a visible tab
also checks `./api/version` once. Both endpoints bypass caches. The server
sends a heartbeat comment every 25 seconds. Changes to runs and questions
refresh the visible page. The question watcher needs the questions directory
at connection time. Run and job watchers also detect newly created directories.
On Home, Runs and job pages, a `jobs` event refreshes `./api/jobs`.
Elapsed times advance locally while a running job is open.
Reconnecting also requests fresh data. The last disconnect releases the
shared watchers and timer.

## Check a build

- In a mobile browser, check that `app.<hash>.wasm` is `application/wasm` with
  `Content-Encoding: gzip`. Open a question, follow an evidence run, then
  use browser Back twice. Check that `./api/questions`, `./api/questions/<id>`,
  `./api/runs`, `./api/runs/<id>` and `./api/audit` return JSON on their screens.
- Change panels and compare scores with the selected run report. Each case
  averages all panel votes across repetitions. Green marks the highest means,
  including ties. In a six-variant run, drag across the values at 375px.
  Check that the scores move with their headers and the labels stay fixed.
  Missing values appear as dashes. The judge table uses
  `meanScore`, `leniencyDelta` and `meanPeerMae` across all runs.
- Refresh and switch runs. Each action should fetch fresh data without a
  second WASM request. Disconnect the server to check retry behavior.
