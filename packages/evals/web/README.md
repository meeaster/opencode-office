# Office Evals viewer

This mobile Rune client reads the same origin as `office-eval serve`. The bundle
contains no evaluation data. **Questions** groups reviewer reports by area. Read each answer, confidence
and summary together. Tap a report for model comparisons and measured prices.
Open **What counts as a win?** for the current rule and archived rules with their recorded outcomes.
For ordinary reviewer questions, read the setup columns across **Per review**.
Review and judging time and prices are separate. Tap a column header for its
full name or open **The numbers → Definitions and sample sizes** for the basis
of each value. Each target shows its own sample. A grade total already
shown in the last sample appears only once. A dash means unavailable,
including when a price is unknown.

Tap **Coverage** for the minimum, completed cases and remaining work. A
matched rep counts one fully graded repetition on each side of the same case.
Only the bar and its fraction stop at the minimum. Case counts include every
represented case, even after the minimum is met. Extra repetitions cannot
replace another case. Gaps on current cases and additional cases are listed
separately. A budgeted preview determines what will run next.

Open **Cases and source runs**, then a case. **Full run** opens the whole batch,
including setups outside the question. Each **Review** opens the saved output
for that setup and repetition.

Expand a review pair to read either review. **Case and source runs** opens the case, its ordinary answer key and source runs. Each run lists checks and expandable judge grades. [Reference records and split assignments remain private](../seed/FORMATS.md#evidence-visible-in-the-viewer).

**Experiments** lists the definitions. Open an experiment for its process and cases, then
tap a step or case to inspect the task, checks and grading. **Coverage** shows
completed repetitions per case and setup (model, effort and skill). Tap a
setup header for its full name. **Questions** links to reports using this experiment. **History** lists runs, newest first.

History counts cells (distinct case and setup combinations) separately
from trials. History and run headers show completed trials over planned
trials. Failed and unfinished trials count only toward the planned total.
Screen readers identify each **Read review** link in a run by case, model,
setup and repetition.
Each run is a batch of trials. A trial covers one case, setup and repetition.
A grade assesses the trial’s output. A question applies its decision rule to
eligible evidence across runs of one experiment.

A run opened from History uses the experiment's default judge panel. The **Judges**
selector also offers **All judges**. If the requested panel is unavailable,
the viewer indicates that it is showing all judges.

**Used by** links a run back to reviewer questions that select its completed
reviews. When more than two questions use the run, tap **Used by** to
see them. Each question applies its own panel and eligibility rules. A selected
review can have zero eligible grades. Pair votes appear separately on preference
questions. The panel chooser changes the run table only. Private calibration
membership stays hidden.

The [offline review fixture](../fixture/README.md) adds a simulation notice and
**Saved work** disclosures to its isolated report. The normal viewer never loads
fixture archives.

**Models** compares efforts within a role. Select **Reviewers** or **Judges**,
then choose a measure. Tap a model × effort cell for its profile and the
questions and runs behind it. The all-run calibration table is under
**Models → Judges → All-run audit**. An invalid-rate chip marks judge efforts with invalid
requests across all runs. Tap the effort for the counts.
In **All-run audit**, tap a judge's response counts for development checks
and agreement with peers. Valid and invalid count answered requests across
scores and pair votes. Requests that failed without an answer are excluded.
Each check shows its own draws, which may repeat the same control. The
number of distinct controls is unavailable. Passes use structured answers.
Prose-only catches and pending reviews stay separate from misses.
Agreement counts matching choices, including ties, over comparable pair
votes. Judges can agree and still be wrong.

Tap a model pill for the full name, effort and model ID where supplied.
Model cells and linked judge rows open their profiles or votes; the pill
on that page has the full identity.

**Audits** shows unrecorded rule changes and unexplained losses of reviews
or votes above the investigations and their participant costs. The list
shows the current audit team. A configuration error replaces only the team, leaving the history readable. Open a date for the team that ran that audit.
The bar divides decided proposals in proportion to the counts below it.
Votes kept and questions needing evidence are snapshots at completion.
Tap any proposal for its rationale, trigger, challenge, citations and originators.
**Changes** groups applications by day. Tap a change for the claim, impact
and latest check. These pages are read-only.

**Models → Judges → Reference checks** shows the selected development
pass by model and effort. Counts are observations, including repeat draws
on the same examples. “In prose” marks a catch confirmed by independent
review while structured grading remained unresolved. Small samples are
unsuitable for ranking judges.

### Shared visual vocabulary

Use the OpenCode theme in both appearances. Pair colour with a shape or
label. Model pills use a family mark, name and compact effort (L low, M medium,
H high, XH extra high, Max maximum, ? unspecified). Other effort names
stay as supplied. Teal identifies GPT, terracotta Claude. Unknown families
and ambiguous codenames without a model ID use a neutral pill.
In Models, tap a compact column heading such as **M**
or **H** to read the full effort name. Question headlines retain the
original text when the server supplies a model name only in prose.

Provider marks come from the pinned Rune OpenCode theme’s
`provider_icons` catalog (derived from `@opencode/ui` provider artwork).
Rune is MIT licensed, © 2026 Anomaly. The bundle includes
`Rune-LICENSE.txt` and `Rune-THIRD-PARTY-NOTICES.txt`. Marks belong to
their respective owners. All vectors ship locally.
Neutral chips also identify kind and area. A chevron opens one row.

| Mark | Meaning |
| --- | --- |
| Green check | Applied, verified or claim held |
| Blue clock | Scheduled; the blue chip gives the trigger |
| Red cross | Rejected, wrong, failed check or missed control |
| Amber triangle | Evidence overstated |
| Neutral ring | Interpretive evidence |
| Amber hourglass | Awaiting check, pending or **Too early** |
| Neutral bold lean | Direction reported by the server; may vary by matchup |
| Blue circle / blue segment | Left choice |
| Hatched mark / segment | Tie |
| Ink square / ink segment | Right choice |
| Price and time under a choice | Per-review context, independent of the verdict |
| Back arrow | Reverted |
| Filled and hollow dots beside “Raised by” | Auditors who raised the proposal, out of all auditors |
| Green dot / amber ring in the grid | Pass / caught in prose only |

Grid marks count observations by category, in no particular draw order.
Show one mark per observation for individual votes and small samples.
Keep confidence to one value per result. Reserve green on question pages
for a passed test. Vote leads and provisional leans stay neutral.
Invalid answers use a separate fraction of attempts. Tap a column heading
for the full model and effort. Row labels stay pinned during horizontal drag.

### Reading question results

**Too early** means the
evidence requirement is unmet. A blind comparison leans toward a side if
it currently clears both the preference and false-alarm bars. A narrow
vote lead can still be **no lean**. A final **No** means the challenger
failed its test. A best model must beat every rival.

On a pairwise report, open **Why too early?**, **Why no winner?** or
the corresponding result explanation. Read each side's vote share against
the threshold. A tie in the totals means the two sides received equal
numbers of votes. The **Tie** count on the bar counts explicit votes for
neither side. A missing vote contributes to neither count.

Open a reported false alarm for the judge's finding, both reviews and the
vote. The hypothetical result clears all serious reports against that
side in that matchup alone. Votes and coverage stay fixed. For the best
model, winning that matchup can still leave a rival unbeaten or coverage
short. Open **Split votes** to compare opposing choices on one review pair,
including choices from different draws.

Complete pairs include extra repetitions. Only repetitions up to each
case's minimum can fill required slots. A partially judged pair can have
votes without counting as complete. Missing votes refer to existing pairs,
including extra pairs.

Open **Supporting assessments** to compare each pair vote with rubric scores
and, for a three-model comparison, a ranking of the same reviews. The pairwise
rule decides the answer. These checks add no cases or confidence.

- **Matched** counts comparable results over eligible pair votes, keeping
  judge, effort and draw fixed. **Agree** counts identical choices over
  matched results. Two ties agree. **Ties** counts ties from that supporting
  method. A dash means unavailable. Gap counts are pair comparisons: one
  ranking blocked by quota can leave three comparisons unavailable.
  **Not comparable** means a current score used a different process reference
  from the pair vote. **Stale** means the saved evidence is out of date.
- Under each judge, compare the marks beside **Vote**, **Scores** and
  **Ranking** with the two sides. Tap the comparison for the original
  **Pair vote**, scores out of ten and the judge's reasons. Tap a score or
  ranked review for its saved text. **Case and source runs** opens the case.
- One ranking can supply three comparisons. Read tiers from the top;
  reviews in the same tier tied. Candidate letters belong to that blind
  ranking. Its time and price apply to the whole ranking, even when it
  appears under more than one pair.

Tap the vote bar to open a matchup, then **How each judge voted** or
**The numbers**. Open a judge to inspect votes by case, differences and
full reasons. Judge pills include effort. Compare efforts under **Models → Judges**.
For ordinary grades, use **How each judge scored** and **The numbers**.
Tap a review pair and then the vote beside a judge to open **What’s different** and **Full reason**.
Each **Vote** button names the judge and preferred side or tie for screen readers.
The agreement disclosure explains the comparison against other judges.
In **The numbers**, each column is a setup. Open **Definitions and sample sizes**
for the denominator behind each average. A dash means unavailable; zero
is an observation. Pair progress counts completed repetitions up to the
requirement per case. **What counts as a win?** gives distinct-case coverage.
Routine review shows each target with its observed result. Clean cases under
**Still needed** require confirmation.

**Running** appears across the viewer while evaluations are active.
Tap a job for progress, elapsed times and spend against budget.
The same view shows the outcome and links to questions and runs.
**Experiments → Recent jobs** reopens finished jobs while the server lists them.
The detail includes the reason for waiting or stopping when recorded. A lost worker appears as failed.

Reference jobs show anonymous requests with model, effort, token counts,
cost and outcome. **Invalid response** means the judge finished but its
answer failed validation. These rows have no detail link or server CPU mean.
Older jobs can show only the captured session status when no development
attempt is available.

Running and queued sessions come first. Issues stay visible. Tap **Completed**
to show or hide finished sessions. Its header totals local session costs and
averages CPU seconds across measured process trees, counting each shared
judge server once. The group starts closed
even on finished jobs, and keeps its state while the job refreshes.

Finished jobs show the outcome and server-reported elapsed time from their recorded start
and end, or an unknown duration when the end is missing. Tap **Concurrency limits**
for their last recorded limits. While a job runs and a forecast is available,
the solid bar tracks elapsed time. The shaded
band marks the likely total duration (p10–p90), with a tick at p50. Overrun
means the job crossed a p90 estimate. Without a forecast the bar tracks
completed requests. Tap a session for token counts, ordered tool calls and
direct subagents. Timelines share a scale from the first to last tool timestamp
in that session. A cross marks an error. “not captured” means tool history was
unavailable, while zero calls means capture was active. Counts and costs are
local to each session. Older jobs may have no snapshot.

Jobs show running requests, current limits and configured limits by kind
and provider when available. Pressure pauses new work. CPU and RAM bars show
host usage. Temp and worktree may share a volume. Session peak RSS, CPU time and disk
include the root process tree. A **Shared server** heading identifies
server-wide measurements. Session elapsed time uses the recorded wall time.

**Models → Room → Machine** shows current headroom and how many requests
might fit per model, effort and task kind. Reviews need footprint samples.
Judge counts show provider capacity even without samples. The server marks
confidence low for fewer than five samples.

**Models → Room → Subscriptions** shows provider usage and reserve ceilings for each window.
The tick marks the ceiling. The remaining allowance for experiments is shaded.
Daily adds an allowance at each reset-relative day boundary. Flat uses a fixed
ceiling; none uses provider quota.
Reading, next step and reset times use local month/day and time. A missing reading is shown separately.

On Questions, tap a title to open the report. Tap the ring and score for
**How confidence works**. Confidence is an index out of 100.
Each criterion takes the lower of coverage and stability
under resampling. The lowest criterion sets the overall score. A score
of 80 does not mean an 80% chance of being right. Open **What counts as
a win?** for thresholds.
Swipe across table values to reveal columns. Row labels stay pinned.

A dash in a skill header means no skill. Coverage uses defined cases × tested setups as its denominator. A repeated combination counts once. The API supplies coverage, spend, run scores and answer-key versions.

The URL fragment identifies the page, the selected judge panel and the question a build
was opened from. Use browser Back or the **Back** button
to retrace a question and its evidence. On linked detail screens, a swipe
right from the left gutter also goes back. **Refresh** updates the current page
without reloading WASM. Changing panels requests a fresh run report.
A failed refresh keeps the previous results visible.

Costs for subscription usage are API-equivalent estimates. Review and judging time and cost are separate. A judge request is split across its scores or equally across the two reviews of a pair. Open definitions for sample sizes and billing. On builds, tap **Per build** for what a price leaves out or assumes. Partial estimates can omit unmeasured reviews. Matchups show paired averages; profiles
use all observed reviews. An
asterisk marks partial estimates. Bugs caught uses the threshold’s judge calls, averaging repeat draws first. Majority recall averages strict-majority results across scored defect reviews. An unscored required target prevents an overall lean. Each target shows its own review and observation counts; false alarms are counted per clean case. A dash means the
measure was not recorded.

### Reading builds

A question about feature builds counts the builds that passed every essential
check. Tap a model for each of its builds, including failed and unresolved
ones. A build page lists the essential checks, then the others. Tap a check
for failed tests and output. Under **Patch**, tap a file to read its changes.
**Request** holds the task. **Run details** gives how the build ended, the
billing basis and the models requested and answering. **Model unknown** means
the answering model wasn't recorded.

**Reviews** compares the models on each lens, with every judge's own score.
With many setups on a narrow screen, swipe the scores sideways. Lens names stay in
place. Tap a heading for the full models and efforts.
Tap a lens for reasons and quoted code. **Would merge** shows
which judges picked that model: a check, an empty tile if not, a count once a judge
has reviewed it several times, and a dash if it has no review. Tap it for the reasons,
and for what a failed session had written, marked **Not counted**. **Proven problems** opens every reported
problem. Tap one for who it affects and what the rerun showed.

Questions can share a build. Opened from a question, a build shows only that question's
scores and problems, and Back, **Refresh** and automatic reloads keep it. A run of builds
links to the same pages from **Experiments → History**, without a question: the page
then shows reviews only if one question asks about that experiment's builds.

A question's pages list a running judge only if its job is for that question. **Would
merge** marks its row **Judging now**.

An unexpected value in this data reads as missing. The rest of the page stays.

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
arrives on connection and after publication, and returning to a visible tab
checks `./api/version` once. Both endpoints bypass caches.

When the version differs from the page's own build, the page reloads itself:
at once in a hidden tab, or after two seconds without touching, scrolling or
typing in a visible one. It waits while an editable field has text or the
server doesn't answer. The reload keeps the route, vertical scroll and open
sections in `sessionStorage`, for that route only and used once. Sideways table
scroll is not kept.

Each build gets one automatic reload per tab. If the page comes back without
reaching that build, or `sessionStorage` is unavailable, **Update available**
offers **Reload** instead. A newer build reloads automatically again.

The server sends a heartbeat comment every 25 seconds. Run changes (including judge attempts),
experiment changes and question changes refresh the visible page. An `audits` event refreshes the ledger and changes. A `jobs` event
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
  including ties. In a run with six setups, drag across the values at 375px.
  Check that the scores move with their headers and the labels stay fixed.
  Missing values appear as dashes. The judge table uses
  `meanScore`, `leniencyDelta` and `meanPeerMae` across all runs.
- Refresh and switch runs. Each action should fetch fresh data without a
  second WASM request. Disconnect the server to check retry behavior.

The viewer directory must be disjoint from `evals/references/` and `evals/audits/`. The server checks resolved roots and asset paths, including compressed assets.

### Check the evidence trail on a phone

Use a completed ordinary review in a judged pair, with an answer key. Check both themes at 320 and 375 CSS pixels.

1. Expand **Answer key** on the case. Compare the description or clean
   expectation and provisional status with the case definition.
2. Open the run. Match a check result and the judge names, efforts and scores
   to the trial. Tap the score beside a judge and compare its reason, findings and false
   alarms. Historical grades must remain readable when the mean is empty.
3. Open **Read review**. Match the first and last paragraphs with the filtered
   trial response. Check wrapping, inline emphasis, code, nested lists and fenced code.
   Historical reviews can include narration in the judge packet. Keep it visible
   and separate a joined bold verdict from the preceding sentence. Return to the matchup,
   expand the pair and open both reviews. Verify the case and setup on each
   side and compare the text with the corresponding run.
