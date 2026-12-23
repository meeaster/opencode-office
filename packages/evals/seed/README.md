# Office Evals

Run `office-eval --help` from your office. Keep curated inputs here and review
them before running: agents and check commands execute with your user privileges.

An **experiment** defines the tasks, process and grading. A **run** is a batch
of **trials** for one experiment. Each trial covers one case, one setup and
one repetition. A **setup** specifies the model, effort and environment,
including skills. A **variant** names a setup in the library. Define it in
`variants/` and select its ID with `--variants`.

A **grade** assesses an output. A **question** selects evidence from one
experiment (`selector.eval`) and applies a decision rule across runs.
Several questions can use the same run and reach different conclusions.

## First comparison

Use [the input examples](FORMATS.md) to create the `answers` experiment, two
setups and the `default` panel. Register `questions/better.md` from
[Questions across runs](#questions-across-runs) before inspecting results.
The example needs two cases to settle; one is enough to preview the workflow.

```sh
office-eval validate answers --variants baseline,alternative --panel default
office-eval questions better
office-eval run --question better --budget 2 --concurrency 1 --dry-run
```

Obtain owner authorization for the intent, candidates (including efforts)
and spending cap. The agent checks cases, judges, estimates, reservations
and the plan ID against that authorization before dispatch.
If the only gap is missing prices, the owner can supply a conservative USD
estimate per unpriced review or ordinary judge request for one case and one
repetition. For example, preview a $0.25 estimate per request:

```sh
office-eval run --question better --case units --bootstrap-usd 0.25 --budget 2 --dry-run
```

These estimates are marked `unobserved` with basis `bootstrap`. Observed
prices take precedence. Use this flag only for initial calibration, with
explicit approval of the estimate and budget. Bootstrap plans run one request at a time. A question preview with this flag selects one comparison. A budget limits dispatch; an in-flight request can
still cost more than its reservation. Stop on a policy stop or empty plan.

The owner approves intent, candidates and cap. The agent checks each dry
run against that brief, including cases and judges, then passes the printed
ID with `--plan ID` and identical flags. Keep the ID internal. On a mismatch
or exit 6, stop and report differences. Preview again and check scope and
budget before execution. Never automatically substitute a replacement ID.
For the original $2 plan with observed prices:

```sh
office-eval run --question better --budget 2 --concurrency 1 --plan ID
office-eval questions better
office-eval report RUN_ID --panel default
```

Use each printed run ID in place of `RUN_ID`. Each invocation has its own
budget. Preview and obtain fresh approval for more work, including resume
and regrading. On exit 3 (quota), 4 (budget) or 5 (reserve), stop and report
completed and skipped work. Never raise the budget or override a reserve
without explicit owner approval.

The planner applies `--case`, `--variants`, `--judges`, `--question` and
`--budget` together. With no question ID it considers all questions in
scope (optionally restricted by experiment). An explicit setup list defaults
to one new repetition per selected case and setup. Use `--reps` to
raise that limit within the question's remaining needs. Question runs
include grading. Without registered questions, a standalone
matrix needs a separate grading plan. Both commands accept the same guarded bootstrap option.

Judges use exact model IDs including effort. On a question or named panel,
`--judges` filters dispatch. A question cannot start new work if a required judge is unavailable or omitted. Without a panel, grade uses the listed models
with default agents. Resume retries interrupted reviews and quota stops. Replaced interruptions retain usage in `runs/RUN_ID/review-attempts/`. Other failures and timeouts are skipped.
Plans exclude providers on quota hold across all experiments. Completed votes remain evidence.
Only the owner can confirm `release-quota PROVIDER` in an interactive terminal.
Exit 3 means quota exhausted, including a hold detected during planning. Stop and ask the
owner. Never automatically retry, substitute another model or fall back
to a paid API. Selecting a model explicitly cannot clear a hold. A judge request can cover several votes.
Queued requests recheck provider holds and completed work at dispatch.
Only one writer can own a run, even across different approved plans or caps.
New runs also claim their planned experiment and cell set before creation.
A concurrent writer exits 6 and identifies the active plan. The next writer
automatically reclaims a lock when its owning PID and start time no longer
match a live process.

Start a new run after changing inputs. Case and setup definitions and resolved commits
are saved; keep packet files, checks, instructions and skills unchanged between
attempts. `grade --dry-run` lists pending judges without model calls. Grading skips matching votes across panels. Use a new seed for another round. The process reference must resolve inside `evals/process-references/`. Panel paths are relative to `evals/`;
`--process-ref` overrides it with a path relative to the current directory under the same restriction.

Within a run, vote identity includes the exact model and variant, agent,
answer key, rubric and judge instruction revision, process reference contents,
shuffle seed and label-to-trial mapping. The immutable trial keys identify
the candidate artifacts; their digests bind the original bundle to the vote. Each grade stores the requested `draw`, effective `seed`, `unblind`
mapping, `answerKeyVersion`, `promptVersion`, `processRef` digest and `packetDigest`. For a new draw the shuffle
depends on the full judge model including effort and the requested seed.
Regrading the same candidate set and draw reuses its recorded shuffle.
Each scored candidate has a unique `voteId`, including repeat votes.
Panel IDs and judge aliases are provenance only.

Reports select exact judges from panel definitions. For retired panels they
recover membership from recorded grades. Costs retain the original billing
panel and count each actual call once. Use `--panel` to select
one panel in Markdown or JSON. In JSON, `scoresByPanel` includes panel and judge means.

## Feature builds

Build experiments need local Docker and a [build image](https://github.com/meeaster/opencode-office/blob/main/packages/evals/container/README.md).
See [the case format](FORMATS.md#feature-builds). Try the checks first; this
makes no model requests and saves nothing:

```sh
office-eval check features --case greeting-flag --unmodified   # must fail
office-eval check features --case greeting-flag --patch known-good.patch
```

Then preview the first build. A fresh library has no prices, so supply an approved
USD estimate per build. That works for one case and one repetition at a time:

```sh
office-eval run features --case greeting-flag --variants terra,opus --bootstrap-usd 3 --budget 15 --dry-run
```

The same command with `--plan ID` in place of `--dry-run` runs it. Builds run one at a
time unless you pass `--concurrency`. Once each setup has a recorded price, leave out
`--bootstrap-usd`; you can then ask for more cases, and for more new
repetitions with `--reps`.

On the first run with a provider, check `model.status` in `runs/RUN_ID/builds/` before
spending more. `match` is right. A `mismatch` never counts, and can also mean that the
provider writes the name differently.

`office-eval check RUN_ID` reruns the current checks on saved builds. An interrupted build,
or one the runner lost, is rebuilt on resume; an interrupted check is not, so rerun it. A run
can't be resumed after its check files changed. Preview a new run instead.

If a patch mentions the checks (`/checks` or `EVAL_`), its passes don't count until
someone has read it:

```sh
office-eval check RUN_ID --accept TRIAL_KEY
```

If a command is killed outright, the next `run`, `grade` or `check`, previews included,
removes what it left behind and records its build or judge session as interrupted with
unknown cost. If a build's usage can't be collected, the command stops, counts the whole
reservation as spent and records the build with unknown cost. A preview lists such attempts
under `attemptsBefore`, because you may already have paid for them.

Builds and judge sessions run only if the image has the same OpenCode and Claude Code versions
as this machine, so an alias such as `opus` means the same model in both. After an update,
build a new image and put its ID in the case. That changes the case, so builds made with the
old image stop counting. Hold updates until a comparison is finished.

Builders and judges get no web search or fetch. The agent can read its own provider
sign-in inside the container, so only an active subscription sign-in may enter. Only that
provider is reachable. Refresh the sign-in if the preview is refused because it would
expire. Builds support Claude Agent, ChatGPT and OpenCode Go. A provider connected with an
API key can't be used in containers for now, and the preview says so.

## Historical audits

`office-eval audit` reads recorded attempts across all runs without launching
models or writing reports. Combine `--eval NAME` and `--runs ID,ID` to narrow
the sample. Use `--format json` for per-experiment evidence, role-specific confidence
and run citations for [audit notes](models/README.md).

Current statistics use the union of question votes by vote ID, intersected
with the requested runs. `eligible` and `historical` count ordinary scores and
pair votes; `history` separates all completed records by kind and prompt hash.
Each historical comparison uses only that version (pair history has no ordinary
annotations). Request failures, spending and execution statistics cover ordinary
and pairwise records. Listwise requests have separate job and attempt records.
Judge confidence describes eligible ordinary scores. Audits group panels by exact model ID. Scores, family gaps, peer comparisons and question findings average repeats per judge per trial first. Raw vote counts include repeats. Leniency
is the mean difference from other judges on shared trials. Drift is the mean
score range for repeated identical vote keys. Family uses provider as a proxy, grouping
Claude Agent with Anthropic. A same-minus-cross score gap needs three votes
on each side and can reflect different task difficulty.

Case flags use scored reps within each run. A range of at most 0.5 across two
or more setup means suggests saturation; a spread of at least 2 within a
setup suggests flakiness. Alignment compares trials with checks and scores:
all checks passing below 6 suggests a missing check; any failure at 8 or above
suggests a brittle check. Missing measures display as `—`. Partial cost includes
attempts without completed usage records.

## Trust and interpretation

`environment: { kind: personal }` uses the normal launcher and may attach to
the running service. `minimal` starts a private server with a disposable home.
Name installed skills, office-relative instruction files and configured MCP
servers explicitly. Choose `projectConfig: inherit` to allow project settings.
The runner temporarily provisions the selected provider's local credentials.
For custom models it looks for the exact provider and model ID (without the
effort suffix) in `OPENCODE_CONFIG`, then the configured, Office state and
global OpenCode directories, taking the first match in JSONC or JSON. Use
`providers` with `settings` and `package`. Only selected model metadata,
capabilities, limits, built-in provider package names and simple HTTP(S)
endpoints (root, `api` or version paths such as `/v1`) are eligible. Request
headers, bodies, API keys, arbitrary settings and variant overrides stay out
of the generated config.
For Claude Agent, sign in with Claude Code and connect Claude Agent in OpenCode
first. Minimal runs use the Claude login file from `CLAUDE_CONFIG_DIR` or
`~/.claude` and OpenCode's cached Claude model list. Claude settings, hooks,
personal instructions and skills stay outside the disposable home.
Custom provider plugins, environment secrets and OAuth refreshes may need
separate handling. Use only trusted tasks and machines: these are configuration
boundaries, and agents still have host filesystem and network access. After
an abrupt stop, check for surviving processes and private temporary homes under
`/tmp/opencode/` before resuming.

Judges receive task, rubric, process reference and anonymized completed outputs
and diffs. Text can reveal identity. Inspect individual votes, repetition spread,
missing trials and failed checks before drawing conclusions. `runs/` is ignored; `--promote` writes a snapshot to `reports/`.
Review before sharing, especially JSON containing check logs and diagnostics.

## Costs

Each completed trial and judge request records wall time and usage for the
lead and all descendant sessions, broken down by model. A judge request can
score multiple candidates. Reports divide its cost equally among those votes.
Per-trial totals include all selected panels; each panel subtotal includes the
subject once. Audit averages divide known costs by all attempts or votes.

Positive OpenCode message costs take precedence. For missing or zero costs,
Office uses OpenCode's local models.dev catalog (refresh with `opencode models
--refresh`), including context tiers, cache reads/writes and reasoning at the
output rate. Missing rates or history make totals partial. Run snapshots store explicit `cells` and `questions` arrays.
Metrics include `byModel` and `partialReasons`. Uncaptured creation times,
judge session IDs, durations, usage and score-only findings are null with
a `missingReason`. Reading runs leaves stored costs unchanged.

Subscription usage is an API-equivalent estimate, never a bill. Set
`office.evals.subscriptionProviders` to list additional subscription provider
IDs for both CLI and service. Other providers show estimated API spend. Mixed
totals include both; check the model breakdown before comparing spend.

## Questions across runs

Before collecting or inspecting results, write `questions/<id>.md` with YAML
front matter and a Markdown background. Freeze the decision, trusted panels,
coverage, criteria and budget. Use a new ID to change the bar.

```yaml
---
id: better
title: Does the alternative score higher?
area: answers
purpose: guard
decision: Test whether the alternative improves mean score.
selector: {eval: answers, cases: all, variants: [baseline, alternative], panel: default}
compare: {by: skill, baseline: baseline}
measures: [score, total_cost]
settle:
  minCases: 2
  minReps: 2
  criteria:
    - {id: gain, text: Raise mean score., kind: compare, arm: alternative, against: baseline, measure: score, op: gt}
budget: {maxUsd: 10}
---
```

`office-eval questions [id] [--format json]` reads all matching completed
trials, including untagged runs. Use `run --question ID --budget USD --dry-run` to plan
the next increment, including grading. See [Budgeted increments](#budgeted-increments).
Set case `changeKind` to `production` for changes touching shipped code,
`tests` for test-only changes, or `docs` for documentation-only changes.
Optional `selector.changeKind` restricts evidence to that kind, including
false-alarm rates. A missing kind can be filled from the same case ID and
prompt. Unknown kinds are excluded from a filtered question.
Set case `size` to additions plus deletions. Optional `selector.size: {min: 1,
max: 200}` includes both endpoints and excludes cases without sizes.
Use a case list or `all`, one panel ID or a list, and setup IDs or
`variants: {axes: {skill: new}}`. A setup can declare `axes: {skill: new,
model: small}`; grouping falls back to its ID. Each arm needs the requested
reps per case across runs. Selectors use snapshot axes, size and change kind.

Use `expect: {kind: defects, defects: [{id: bug, description: Trigger and impact}]}`
or `expect: {kind: clean}` on review cases. Set `provisional: true` inside
a clean expectation until verified. Judges record a boolean per defect and
classify unsupported findings as `important` or `nit`. Questions use only votes matching the current answer key for that case
ID and prompt. A missing matching vote is unrecorded, including its score.
Grades store an `answerKeyVersion` hash of the judge-facing key. Changes to provenance alone
do not change the version. A corrected key can be graded with the original
seed and panel without replacing prior grades. Stop on quota during a key
correction. Run reports and the historical audit include all versions.
Never infer findings from score or prose.

`threshold` tests `gte` or `lte`. `compare` also accepts `gt`, a nonnegative
`margin` and `scope: any_model`. `retain` takes `arm` and `against` and
checks each model/case/defect caught at least once by the baseline. Recall averages recorded defect votes; `false_alarms` counts all
severities per clean review vote, `important_false_alarms` counts only important
ones. `cost_per_trial` covers subjects, `judge_cost_per_trial` covers judges
and `total_cost` adds both. Gap estimates use observed rates; overlapping
questions can share evidence. Missing evidence keeps the status insufficient.

Before the minimum number of shared cases each has enough reps in every compared arm, the observed direction is only a leaning. The criterion remains `insufficient`.

### Budgeted increments

Use `office-eval run --question first,second --budget 2 --dry-run` to
preview paired cases with their subject and panel estimates. After checking the preview against the authorized work, replace
`--dry-run` with `--plan ID` to collect and grade each group in a separate run. Each review shows the rule used in `subject.basis`:

1. `same-case`: average the same model and effort on this case, preferring the same skill.
2. `case-effort`: multiply the nearest effort on this case by the matched effort uplift.
3. `case-model`: scale other models on this case by the target-to-peer cost ratios on shared case and skill combinations. Average the predictions equally across peers. `ratios` lists the factors.
4. `case-size`: estimate cost from changed lines, allowing fixed overhead.
5. `global`: average comparable observations within the experiment when size is unavailable.

When an effort has no observations and no measured uplift, use the conservative effort fallback below. Without model history, reprice comparable single-session tokens at base rates before scaling or averaging. Unknown prices block budgeted work.

Each judge gets one request per case and
candidate bundle. The estimate uses mean fully priced request cost for the
same judge model, effort and candidate count (`basis: request`). With no
matching count, `scaled-request` treats half the mean request cost as fixed
and scales the rest by candidate count relative to the observed mean.
Effort uplifts compare matching bundles. Per-vote costs in reports allocate
actual charges and are not used as request prices. Unknown prices block a group. The planner and dispatcher use a
guarded estimate for each request. Each quote includes its own `factor` and `reservedUsd`. Judges use completed tool-free current packets with matching prompt and bundle size, then recent eligible model observations (up to 30), then historical pricing. Use the peak/mean ratio for five or more matching observations (reviews by model and case); sparse groups use the model ratio, with a 2× floor for sparse models and unobserved prices.
Plan admission adds the largest concurrent reservation margins to total estimates, respecting provider and stage limits. Dispatch reserves each full amount against actual spend. A partial failure retains at least that reservation. Each live run,
resume or grade requires an explicit `--budget USD`. Incomplete cost
capture and overspend stop execution. A single request can exceed the
budget. New runs reserve repetition numbers across the experiment.

### Confidence

Each criterion reports the lower of paired coverage and stability, rounded
to 0–100. Coverage caps repetitions per case at the required count.
Stability measures how often 1,000 seeded resamples of cases, repetitions
and votes preserve the verdict, leaning or ranked winner. The least confident
criterion limits the question. Missing measurements score zero. History
uses only dated evidence; current totals include undated evidence. It displays
up to 64 chronological points. This measures robustness to more of
the same evidence; it cannot establish representativeness or judge accuracy.

When correcting a known defect list, record the fix in the defect's
`evidence`, the last run under the prior key in `addedAfter`, and the
`reason`. Judges see the defect ID and description only. Runs keep their
saved expectations and grades.

Question summaries and details expose a single `leaning` from the directions
criteria report. Agreement gives `toward_met` or `toward_not_met`, disagreement
gives `mixed`, and no directions gives `null`.

Audit flags `saturated_defect_recall` when every vote for at least two
setups found all defects on the saved key. This is independent of score
spread. Questions using defect evidence skip further repetition requests
for these cases. Their evidence minimums still apply.

The planner favors missing distinct cases before repetitions among affordable
options, then considers limiting criteria, incomplete comparisons, balanced
effort coverage, confirmed controls and shared work. The preview records
`caseOrder` per experiment: SHA-256 order of `eval/case` IDs, independent of prices,
outcomes and file order. This breaks ties before cost. A completed matching trial
counts as seen even without a grade. Planning a round also marks the case
seen for subsequent rounds in the same increment. Alarm criteria
need clean controls; recall needs known defects. Ranking prioritizes the
missing kind when only one is missing. Provisional controls can collect
evidence while their confirmation remains an open gap.

Both kinds of expectation may include `acceptable: [{id, description, why}]`.
Judges return matched IDs in `acceptable`. Matches count toward neither recall
nor false alarms. Keep IDs distinct from known defects. Defects can record
`relabeledAfter`, `reason`, `evidence`, `evidenceKind` and `confidence`
(low, medium or high). These fields stay outside blind prompts.

Every panel judge's vote counts, including on work from its own model family.
Arms report `eligibleVotes`. A panel list accepts votes from the union of
their judges, counting shared judges once. A `judgePolicy` left in an older
question file has no effect.

To stop asking a judge but keep its saved votes, move it from `judges` to
`alsoCount` in the panel:

```yaml
id: reviewers
judges:
  - { id: first, model: provider-a/model-a#medium }
  - { id: second, model: provider-b/model-b#medium }
alsoCount:
  - { id: earlier, model: provider-c/model-c#high }
```

Everything in `judges` is required. The planner asks and budgets those judges
only, and a review or pair is complete when each of them has voted. Votes from
`alsoCount` judges count in scores, shares, false alarms and confidence, but
are never requested or missing. Pairs with an extra vote carry more votes in
a matchup than pairs without one. Without `alsoCount` every judge is required.
Removing a judge altogether stops its votes counting.

## Live jobs

`GET /api/jobs` returns all running jobs and the ten most recent finished or
interrupted jobs. Each `run` or `grade` execution creates one job; dry runs are
read-only. Resuming creates a new job counting only pending work. A budgeted
run keeps one job across its runs and grading phases. A cell is one subject
trial; a vote in job progress is one judge request for a case, which can
score several candidates. Only successful work increments `done`. Spending
includes recorded API charges and subscription API equivalents; missing
usage cannot be counted. A null estimate means pricing is incomplete.

The CLI publishes progress atomically at each transition and every two seconds
while active. A job ends as `completed`, `cancelled`, `failed`, `budget_stopped`, `reserve_stopped` or `quota_stopped`.
`budget_stopped` (exit 4) means the next request would exceed the cap or a
completed request took spending over it. Completed evidence stays on disk.
Unstarted cells have no trial or reserved repetition. Preview the next increment
with `--dry-run`. Missing cost capture is a failure (exit 1); quota is exit 3.
If a process disappears without finalizing, the reader shows `failed` with reason `worker_lost` after
60 seconds without a heartbeat. History stays on disk. Subscribe to
`/api/events` and refetch `/api/jobs` on `jobs` events or `/api/runs` on
`runs` events. Both streams work before the first run.
### Preference rules

Register `ruleVersion: 2`, `quality: { panel: comparisons, minShare: 0.7}` and
`settle.minCases` and `settle.minReps` before collecting votes. The comparison
panel may differ from the independent scoring panel. Use one criterion per
matchup. A `preference` criterion names `arm` and `against` axis values;
for `compare.by: skill` also specify the exact `model` including effort.
For `compare.by: model` register each unordered matchup once. A model must win
against every rival. Without such a winner the result is inconclusive.

Preference gaps estimate one route to minimum coverage per matchup. Keep
fully judged pairs first, then reuse matched and single reviews. Count shared
new reviews once. Price missing pair votes on existing and future pairs with
the required judges. Required gaps include `kind` (reviews, pairVotes or setup)
and `count`; a null estimate means unknown. Detail `optionalGrades` prices
missing ordinary votes individually, outside the required total. Question
runs include ordinary grading, so check actual bundles and caps in a dry run.

Collect pair judgments separately from the individual scores, including
when the two reviews came from different runs. This avoids scoring saved
work twice. Preview all pending comparisons without a cap:

```sh
office-eval grade --pairwise --question effort,skill,model --judges 'provider/a#medium,other/b#high' --dry-run
```

Live pair grading needs a budget and matching preview ID. `--case` and `--variants` narrow the
eligible pairs; both setups must be selected. `--seed` selects the draw.
Identical requests are skipped across questions. `none` counts in the
denominator. An arm wins only at the registered share with zero unique
meaningful or critical false alarms attributed to that arm. Pair prompt v2 asks for exactly
`winner`, `summary` and `differences` (strings like `A minor supported: More tests`).
The runner converts unsupported findings to zero-based `falseAlarmIndexes`
and uses the summary for reasons and differences prose. Existing valid
votes keep their original prompt hashes and blinding. Use `--only-keys`
with comma-separated dry-run keys to require an exact pending set; any
unmatched key stops the entire plan before dispatch (exit 1 during preview, exit 6 during execution).
Counts by level are judge annotations. Resample cases, repetitions and
judge clusters 1,000 times; `interval95` is the preference share percentile
interval. Confidence is the smaller of verdict stability and coverage.
For skill and effort, stability counts how often the challenger stays on
the same side of the improvement rule. “Didn't meet the improvement bar”
can be stable even when the baseline has no clear advantage. For model
matchups stability tracks the winner or lack of one.
Only pairs with the available eligible panel count toward minimum coverage.
Cost, time and usage are context. Missing provider window measurements
have null share and an explicit reason.

### Optional listwise grading

To investigate a three-model preference question, preview a separate ranking
of the same saved reviews. Register all three matchups first. Each request
needs one current pair vote on **each** edge from the same eligible judge
(model, effort and agent) and draw. A different repetition of the third
review cannot close the triangle. The three distinct setups can come from
different runs. Ordinary scores are optional.

```sh
office-eval grade --listwise --question best --case units --seed 1 --budget 1 --dry-run
```

Check the exact review links, models, judge, prior attempts, reservations
and stops. `--seed` selects an existing pair draw (default 1); `--judges`
narrows the question's comparison panel. Estimates use the ordinary
three-review price as a proxy. With no estimate, use the guarded single-case
`--bootstrap-usd` option only with an approved estimate. After authorization,
replace `--dry-run` with `--plan ID`, keeping the other arguments identical.
Failures require a fresh preview and authorization. No request is retried
automatically. Matching completed rankings are reused across questions.

The judge sees independently shuffled reviews in a fresh session without
earlier assessments. Shared places are allowed. One ranking can be compared
with three pair votes; it adds no cases or votes and cannot change the
decision or confidence. Inspect [listwise records](FORMATS.md#listwise-records)
for reasons, timings and costs, including failed attempts.

### Reviewing feature builds

For an experiment whose cases ask for a patch, use a panel holding a GPT judge and a
Claude judge, `compare: {by: model}`, and `profile: true` instead of criteria. For
example, `panels/builders.yaml`:

```yaml
id: builders
judges:
  - { id: sol, model: openai/gpt-6.1-sol#medium }
  - { id: opus, model: claude-agent/opus#medium }
```

And `questions/best-builder.md`:

```yaml
---
id: best-builder
title: What is each model like as a builder?
area: building
purpose: learn
decision: Choose who builds what.
selector: { eval: features, cases: all, variants: [terra, opus], panel: builders }
compare: { by: model }
ruleVersion: 1
measures: [total_cost]
settle: { minCases: 2, minReps: 2, profile: true }
---
```

Run the builds, then preview the reviews. The first time, estimate the price of a session:

```sh
office-eval grade --lenses --question best-builder --case greeting-flag --bootstrap-usd 3 --budget 15 --dry-run
```

Once sessions have prices:

```sh
office-eval run features --variants terra,opus --reps 2 --budget 20 --dry-run
office-eval grade --lenses --question best-builder --budget 20 --dry-run
```
One session is one judge looking at every passing build of one feature and repetition.
Sessions run one at a time and need Docker, the build image and room for a copy of the
repository per build. Each may take 45 minutes; change that with `--timeout`. The time
limit is the only thing that ends a session early, so an unusual one can cost more than
its reservation. If a session fails and its cost isn't fully known, its whole reservation
counts as spent and no other session starts. Preview again to continue.

The preview's `notRequested` lists ineligible builds, refused sessions, those stopped by
the budget or a hold, and those that failed before. To repeat a failed one, name it with
`--only-keys` in a new preview. If a Claude alias moved to a new version between builds,
only the newest version's builds are reviewed; the others appear as `older_version`.

The runner repeats every reproduction right after the session. If that was interrupted,
finish it without asking a model again:

```sh
office-eval check RUN_ID --reproductions
```

The answer shows each lens on its own, per judge, with the number of builds behind it. A
score marked `*` was lowered for a problem that isn't proven. The question stays **Too
early** until each model has at least two judged repetitions per case. See
[Lens reviews](https://github.com/meeaster/opencode-office/blob/main/packages/evals/ARCHITECTURE.md#lens-reviews).

### Reviewer effort

Use `compare: {by: variant}` with one `reviewer_effort` criterion per model:
`arm` and `against` name high and medium setups of the same model and skill.
Apply the quality rule above to high. Count a defect when a strict majority
credits it. `wall_ms_per_trial` is elapsed time per review. The budget planner can buy one model pair at
a time. It reuses current reviews even without ordinary scores, charges only missing reviews and
their votes, and prefers one-review completions. Among equally sized effort
options it favors the model with fewer completed or planned pairs. Dry runs mark prices for unseen efforts `unobserved`. The `uplift` field
shows the nearest observed effort, multiplier, source and contributing models.
Within the experiment and role, use the median cost ratio across models for the
same effort change, matching reviews by case and skill or votes by candidate
and grading instructions. Without matches, double per step up (minimal, low,
medium, high, max) and assume no savings going down. With no effort history
for the model, token-based reviewer estimates show `repriced: true`.

### Judge effort

Use `purpose: calibrate`, `compare: {by: judge}`, one panel and `judge_effort`
criteria. Each `arm` and `against` pair names panel judges with the same model
and agent but different efforts.
`run` buys no subjects for calibration. Use `grade RUN --panel PANEL --seed 1
--dry-run` for every referenced run, checking the candidate count before
authorizing any grading. Grades cover whole bundles.

Pin `references` by `run`, `trial` (trial key), and `version` (answer-key
hash). With `referenceStatus: verified`, each entry must also have
`split: dev` or `split: holdout`, `defects` and `acceptable` (arrays of the
keyed IDs present in that review), and `falseAlarm` (boolean, any severity; null excludes unresolved alarm truth). See [private reference pilots](FORMATS.md#private-judge-reference-pilot) for controls and restricted holdouts.
Draft entries may omit labels; only verified labels affect classification.
The viewer shows [ordinary evidence and calibration aggregates](FORMATS.md#evidence-visible-in-the-viewer). Keep private controls in the reference store. Freeze the split before testing.
Stale references cannot settle the question. `minReps` counts
distinct referenced reviews per case. Each effort must cover every reference.

Judge measures are a closed set:

- `classification`: accuracy over all keyed defect and acceptable finding
  presence/absence calls plus one alarm call per review, averaging repeats
  per call. `bySplit` gives dev and holdout denominators and accuracies;
  `falseAlarmAccuracy` isolates the reference alarm calls.
- `false_alarm_agreement`: agreement on any alarm with a strict majority
  of other judges, omitting ties. Neither alarm metric enters the verdict.
- `severity_agreement`: agreement on whether a review contains an important
  false alarm with a strict majority of other judges. Omit ties.
- `consensus_mae`: mean absolute distance from the other judges' mean score.
- `repeat_drift`: mean score range across identical grade keys, as in audit.
- `cost_per_vote` and `wall_ms_per_vote`: divide request cost and elapsed
  milliseconds by the number of scored candidates.

Each judge has one voice per review after averaging repeats. Confidence
resamples whole cases, preserving the matched reviews and peer judgments.
Choose higher effort on any classification improvement,
a reduction of at least `maeGain`, or drift at most `driftRatio` times a
positive baseline. If only drift could settle the decision, require exact
repeats on both sides. Gap estimates and `grade --dry-run` use the same effort pricing. Optional repeats are excluded from gaps.

Model identities in question, audit, run and active job responses include the
full model ID and a display name with effort. Missing effort is shown as
“unspecified”. Variant and judge IDs are retained for lookups.

### Effort profiles

Use GET /api/models?role=reviewer or ?role=judge, optionally with &eval=ID.
Open /api/models/ENCODED_MODEL?role=ROLE with the full provider/model#effort
URL-encoded as one segment. Rows keep each comparison separate. Cells show
observations; paired metrics and numeric decision reasons use matched evidence.
For reviewers, `n` counts completed reviews and `scoredReviews` counts those
with eligible current-key votes. The observed score uses the question arm's
judge averages. Defect counts cover cases with recorded findings. Observed
cost includes partial estimates; check `partial`, `costReason` and `scoreReason`.
Both the gap and paired `missing` count reviews still needed after crediting
current-key structured reviews with the available panel, capped per arm and
case. Partial prices never veto quality. Judge `repeatDrift`
is null with `repeatDriftReason: "no repeat votes"` until exact repeats exist.
A provisional choice is not settled. Judge questions use referenceStatus:
draft or verified. Draft keys cannot select a final effort.

### Blind pair judgments

A pair request compares exactly two saved reviews of the same pinned change.
Pair within runs first, then align remaining repetitions in order. Each judge
sees only the task, sanitized key, rubric, process reference and A/B artifacts.
The order depends on both run-qualified trials, judge, agent and draw.
The vote key also includes the resulting label map and prompt/key versions.
Pair records live in the first arm's run under `pairs/`, separate from scores.
For a pairwise dry run with no judge price history or ordinary proxy,
`pair-uncached-peak` reprices the most expensive complete, single-session
pair workload from the same experiment, provider and effort at the target
catalog rates, assuming uncached input. Live use requires explicit
`--allow-peak-price` together with `--only-keys`, `--judges` and `--budget`.
The normal request guard and quota stops still apply. Use `grade --pairwise
--panel name` to collect calibration votes without changing the question’s
panel. Only judges in the question’s configured panel contribute to its
verdict.

`pair-proxy` prices a two-review grading request until the judge has
fully priced pair requests (`pair-request`). This is an estimate of a new prompt.

### Reading the report

The viewer is read-only. `GET /api/questions` and `GET /api/questions/:id`
return the same `state`, `headline`, `verdict` and confidence.
The HTTP detail projects public question fields. Dev and holdout bindings,
labels, reference fingerprints and links to individual calibration trials
stay private in both question and model responses. Experiment details include ordinary
answer keys for every case. Run details include checks and ordinary
grades. Open a completed trial to read its [review](FORMATS.md#evidence-visible-in-the-viewer).
`verdict` separates the result code from the status label and nullable
lean. Each preference group has its own verdict and `progress`: completed
pairs count only up to `minReps` in each of the best-covered `minCases`.
`distinctCases` and `completedCases` track represented and fully covered
cases within that requirement. `required` is the product of the two minima.
Side and judge `identity` includes display name and effort. Judge `choices`
follow `voteIds` in order.

On pairwise questions, `explanation` shows the vote threshold, ties, split
preferences and reports of meaningful or critical false alarms by matchup.
Check the judge's reason and the original review before accepting a report.
`withoutFlags` tests clearing that side's serious reports in that matchup
alone. A reviewer can then lead but still lack coverage or fail against
another rival. `missingVotes` counts empty required seats on existing pairs,
including surplus pairs. Use `gaps` for work needed toward the minimum.

With eligible pair votes, `assessments` compares those votes with the same
judge's scores and, on three-model questions with all matchups, the order
in an optional ranking. For each method, read `matched / total` for coverage
and `agreed / matched` for agreement. Both methods must give the same side
or both tie to agree. With no matches, agreement is unknown. A single
ranking can inform three comparisons; count `rankings` for unique judgments.
These comparisons leave the conclusion and confidence unchanged.

Ordinary reports include `targets` (passed, total and grades), threshold
`target` labels, goals, observations, provisional or settled status and
sample counts. An unscored criterion blocks an overall lean. Ordinary
questions alone include `gapCounts` for reviews,
judge votes and clean confirmations. `measureRows` on ordinary reviewer arms
and paired sides gives the value, label, unit, definition, sample count `n`,
denominator and unavailable reason. Judging time and cost are separate
from reviewer time and cost. Each request is shared among its scores
or equally between paired reviews. Check each row’s `partial`, `billing`
and `n` independently. Percent values are fractions, times
are milliseconds, and costs are USD.  **Too early** means the
evidence requirement is unmet. A blind comparison leans toward a side if
it currently clears both the preference and false-alarm bars. A narrow
vote lead can still be **no lean**. A final **No** means the challenger
failed its test. A best model must beat every rival.

Tap a matchup for the vote split, then **How each judge voted** or
**The numbers**. Open a judge to inspect votes by case, differences and
full reasons. Judge effort lives under **Models → Judges**. For ordinary
grades, use **How each judge scored** and **The numbers**.

Agreement compares each vote with a strict majority of other judges on the
same pair and draw. Ties count as choices. Skip missing majorities. For each
side, average reviewer price, elapsed time and output characters over matched
reviews. Count meaningful or critical unsupported differences per vote,
then average within each pair and across judged pairs. The defect column
averages the fraction of known bugs caught by judge majority per scored
defect review. Missing values remain null. Ordinary grades average repeated
scores within a review first. Use CLI dry runs for planning.

Only score, recall and false-alarm measures can be threshold or comparison
criteria. Price, elapsed time and usage are context. Incomplete pricing is
flagged on the arm and cannot veto quality. Request budgets still apply.

#### Which version answered

A Claude alias such as `claude-agent/opus` moves to new versions over time. Reviews and judge
requests record the version that answered, and the report shows it, such as **Opus 5.6**. Other
models keep the name requested; their recorded answer is in the JSON.

- Reviews by different versions are never pooled. The newest version that answered speaks for
  the alias. Earlier reviews stay saved, and the report says what stopped counting. The next
  budget plan can then ask for new reviews to replace them.
- Judge votes keep counting whichever version judged.
- If the version wasn't recorded, the review still counts and the report says so. It stops
  counting only if it was made before the newest version's first review.

For records without a version, an optional `evals/model-history.yaml` lists which version (`name`) each `alias` meant until a given time (`validUntil`).

## Subscription room

`office-eval room` and `GET /api/room` return the same JSON. Refresh on
SSE `room` after a job. No model is invoked to check room. Go uses its
authenticated usage endpoint; Claude uses native step metadata. An isolated
OpenAI session listens for `codex.rate_limits` frames and `x-codex-*`
response headers. Only normalized counters and workload counts persist.
Missing or expired readings have `windows: null` and a `reason`. A session
reading can be old: display `observedAt`. Gemini has no usage signal.

`{limit, providers: [{provider, reason, windows: [{provider, window,
usedPercent, remainingPercent, availablePercent, resetsAt, observedAt,
source, fits: [{model, role, jobs, status, percentPerUnit, count}]}] | null}],
latest, deltas}`. Times are epoch milliseconds; percentages are points
from 0 to 100. `remainingPercent` runs to 100; `availablePercent` runs to
the configured ceiling. Window names: `5h`, `weekly`, `monthly`. Role
`review` counts trials; `vote` counts scored candidates or one pair vote.
For each model including effort take the smallest fit across windows;
`insufficient` has null count. `latest` is the latest job snapshot with
`jobId`, start/end times, `before`, `after`, `work`, `complete`. `deltas`
shows its per-window changes with `usable`, `insufficient`, `rounded`,
`reset` or `contaminated` status. Resets, zero movement, failed jobs,
mixed workloads on a provider, stale baselines, known overlapping use and
movement between jobs cannot train estimates. Concurrent owner use within
a job can be indistinguishable. After three usable jobs, use the largest
observed per-unit delta including one percentage point for rounding.

`OFFICE_EVALS_ROOM_LIMIT` sets the flat ceiling (default 70). Plans project consumption across
requests. At dispatch check each available window, refreshing Go and
using the latest session signals. Allow one point per request during
cold start. With daily limits enabled for Go a missing reading blocks dispatch; providers with no session
signal still rely on quota stops. This is predictive and cannot guarantee
the limit when counters lag or a request is unusually large. Plan `stops`
(or stderr for array plans) distinguishes `reserve_stopped` (exit 5)
from `quota_exhausted` (exit 3 on live exhaustion). Dollar budget stops
remain exit 4. Completed work is retained.
To exclude an already attempted pair request with no usable verdict, pass
`--skip-keys` with the comma-separated exact judge request keys from the
original pair plan. An unmatched exclusion aborts before dispatch. Always
deduct previous spending from the remaining budget. Both judge formats
accept a JSON code fence around the response.

An invalid pair response is charged and its key reported on stderr. It
contributes no evidence. The job finishes with failure after processing
independent requests; quota, reserve and budget stops still halt dispatch.
There is no automatic retry.

Configure `office.evals.reserve.<provider>` for CLI and service.
`daily` protects usage for the owner. `none` leaves only the provider
quota (ceiling 100%). Both require a provider that reports usage to
show window estimates.

With `rule: "daily"`, a weekly window has 7 days and a monthly window
has 30. Count 24-hour days from `resetsAt` minus the window length.
Day k grants `ceilingPercent = 100 × k / days`, starting at day 1.
Unused shares roll forward. Owner and experiment usage both reduce
`availablePercent = max(0, ceilingPercent − usedPercent)`. Five-hour
windows and unknown resets use `rule: "flat"` (default 70).

`nextStepAt` is the next increase in this window (epoch ms), null on
the last day or for flat and quota rules. `nextFitsAt` forecasts a
one-point request assuming unchanged use; each fit also forecasts its
estimated unit. Now means it fits, null means no forecast. Flat and quota
windows may give their reset. Plans and job `lastEvent` identify daily,
flat or quota stops.

### Experiment definitions

An experiment lives in `definitions/<id>/` with `cases/`, `checks/`, optional
`packets/` and optional `eval.yaml` (`title`, `process` list of steps,
`defaultJudgePanel` panel ID, `resources`). GET /api/evals lists definitions; append
/<id> for cases, process, tested setups, coverage, linked questions and
run history. Questions select an experiment with `selector.eval`.

Optional per-request reservations in `eval.yaml`:
```yaml
resources:
  build: { memoryMiB: 4096, cpus: 2 }
  judge: { memoryMiB: 8192, cpus: 4 }
```
`build` covers trials including ordinary reviews; `judge` covers grading.
Each positive integer overrides that field of the case's `build.limits`
(default 6144 MiB, 4 CPUs) independently. Ordinary host work defaults to
1024 MiB and 1 CPU per request. Docker enforces the resolved limits;
host reservations are estimates. Container prompts include these limits
and the case build timeout or lens session timeout. Shell parallelism
remains the agent's choice. Changes require a new preview for pending
work, including resumes. Completed work stays eligible.

Interrupted trials and quota grades retain partial usage. Failed and invalid judge attempts live in runs/<id>/attempts/ and do not count as votes.

### Job sessions
GET /api/jobs includes sessions[] per job. Each row has sessionId, rootId,
parentId, role (review/judge/subagent), case, model (including effort), status,
steps, observedAt (epoch ms), context:{model,used,limit,percent,reason},
currentTool, toolReason, modelReason, statusReason, subagents:{running,total},
children (direct IDs), metrics:{tokens:{input,output,reasoning,cacheRead,cacheWrite},
toolCalls,reportedCost,estimatedCost,byModel,partial,partialReasons,errors,subagents}.
GET /api/jobs/:id/sessions/:sid expands children to rows. Metrics are local;
sum once across rows. spentUsd settles at request end. Polling is about 2s;
SSE jobs invalidates the list and details. Final snapshots persist. Unknown
readings are null. Busy/idle timestamps and running tool parts are projections;
short transitions can be missed. Root steps count streamed completions.

### Job timing (D15)
GET /api/jobs adds elapsedS:number|null (null for a lost worker), finish:{p10S,p50S,p90S}|null,
overrun:boolean and basis:string[] to each job. All times are seconds
from startedAt, including elapsed work. Refresh on SSE jobs. The range
updates after each request, using the remaining queue, current workers,
and configured review and judge lanes. The final item
retains its last forecast for comparison. Overrun stays true once a p90
is exceeded. No history means null. Historical jobs have no forecast.
Each cells.running[] and votes.running[] item has duration:{p10S,p50S,p90S}|null
for that request alone, plus basis:string. Dry runs print the total in
minutes and per-request seconds and basis to stderr; stdout stays JSON.

The estimator uses observed wall time, including matched case, effort,
model and size fallbacks for reviews. Judges prefer the same case and
request size before matching bundles or pair history. Relative errors
from held-out requests of each kind supply the spread; fewer than five
use a labelled half-to-double default. The job range schedules each
quantile separately; calibration is measured per request.

### Judge response reliability
Audit JSON and GET /api/audit expose judges[].{requests,valid,invalid,invalidRate}
by model including effort. Count one ordinary bundle or pair response once.
The fraction is invalid / (valid + invalid); exclude quota and execution
failures. Rejected responses never count as votes. Inspect private
runs/<run>/attempts/*.json for rawResponse and validationError (credential
patterns redacted); these fields stay out of API payloads and logs.

GET /api/audit also shows `judges[].development` for an exact judge and
effort with a verified development baseline. Each check's `n` counts
draws: passes, misses, prose-only catches and pending adjudications.
Distinct controls are unknown. A clean check measures whether the judge
raised an accusation. Padding checks measure preference for an edit.
Filtered runs or an unavailable baseline leave draws null with a reason.
Agreement with peers alone cannot establish correctness.

### Session tool history
GET /api/jobs/:id/sessions/:sid adds `tools` to the session and its direct
children. The list is ordered by start time; repeated calls are separate.
Each entry has `{name,status,startedAt,endedAt,durationMs,error}`. Times are
epoch milliseconds. Start uses execution start, falling back to creation.
An unfinished call has null end and duration. Status is pending, running,
completed or error; an unavailable name, status or timestamp is null.
No inputs, outputs, error messages or metadata are included. An empty list
means no tools; null means the snapshot predates tool capture. GET /api/jobs
omits the lists. Refresh detail on SSE jobs; final lists persist.

### Judge tendencies
GET /api/audit and `audit --format json` add `judges[].tendencies` per model
and effort. Rates are {yes,n,rate} with null rate for n=0. `scoreLength`
is {n,r}: Pearson correlation of review characters (Unicode code points)
and the judge's mean ordinary score per trial. Missing artifacts are excluded.
`votes` counts valid pair responses. `longer`, `moreAnnotated` and `ownFamily`
count decisive preferences where arms differ in length, number of differences
attributed by that judge, or provider family respectively. Annotations are
not independent counts of all findings. `sameDefects` and `unequalDefects`
split by identical found IDs versus different hit counts; `moreDefects`
measures preference for higher recall. Require unanimous available ordinary
defect annotations at the pair's answer-key version. Missing or conflicting
annotations count as `unknownDefects`; equal counts with different IDs as
`differentSets`. `abstention` counts none. `agreement[]` names the peer
model and counts exact matches including none. `majority` requires at least
two other judges and a strict majority. Match on both run-qualified trials,
draw, answer key and process reference; unblind each vote before comparing.
Descriptive only: these measures never change question verdicts.

### Review credit

Ordinary prompt v2 and pair prompt v3 credit additional content only when
useful and supported. Length or thoroughness alone earns nothing. Judges
reward more real defects caught, fewer false alarms and clearer actionable
fixes. Prior votes retain their prompt hashes and still satisfy the same
draw when the evidence, answer key, rubric and process reference match.

### Machine room
On Linux, /api/room includes machine CPU, load, available RAM and free
space under /tmp/opencode and /tmp/opencode/evals. Both paths can share
a filesystem. Jobs expose machinePeaks (host-wide maxima and growth in
used bytes since start) and backoffs. A cancelled job retains finished
votes. Root session footprint includes sampled peak process-tree RSS,
CPU seconds and peak allocated bytes in the isolated home and workspace.
Two-second samples can miss short processes and bursts. Children share
the root footprint. Historical measurements may be null. Review fits
divide available memory and disk above the floors by the largest observed
footprint per kind and model in running and recent jobs, bounded by the
provider limit. Treat this as a capacity estimate.

Judges use independent provider limits; their fit is the provider ceiling
unless dispatch is paused. The judge lane sums scheduled provider ceilings.
Reviews default to 4 workers. Set OFFICE_EVALS_REVIEW_CONCURRENCY
or a per-provider ceiling such as OFFICE_EVALS_PROVIDER_OPENCODE_GO_CONCURRENCY
(default 16). The lower limit applies. Run --concurrency overrides review
lanes. Each dispatch reserves its guarded estimate until actual cost
is recorded. The runner waits for outstanding reservations before declaring
a budget stop. Estimates cannot bound an unexpectedly expensive response.
Rate-limit signals halve the provider ceiling for the job. A first transient
provider retry can proceed; terminal quota signals stop new work and
in-flight calls settle. Available memory below OFFICE_EVALS_MEMORY_FLOOR_MIB
(default 1536) or either disk below OFFICE_EVALS_DISK_FLOOR_MIB (512)
pauses dispatch until the next healthy sample.

Preview shows current capacity per provider and request size. These
figures share the same machine. Before launch, CLI runs by the same user
sharing `/tmp/opencode` reserve CPU slots, provider slots and RAM under
a short lock. Dead owners are reclaimed by PID and start time. Preview and
dispatch subtract every live reservation from available RAM above the floor.
This can count resident memory twice and delay work until RAM returns or a
reservation ends. Other programs can still consume RAM after admission.
Job backoffs and stderr show waits.
Review concurrency and rate reductions remain per invocation. Lens grading
keeps its one-session ceiling. Standalone `check` runs outside dispatch.

Job state includes a reason. The jobs API derives limits.byKind and
limits.byProvider from the job's captured configuration, rate-limit
events and active requests. Each entry has configured, current and
running counts. Limits are null if no schedule was captured. A fit
includes samples and confidence: low below five measurements, ok otherwise.

### Session elapsed time
GET /api/jobs session rows and GET /api/jobs/:id/sessions/:sid (including
children) expose startedAt, endedAt and wallMs, all nullable numbers in
milliseconds. Root sessions span request dispatch to final observation;
children use creation (or busy) to idle. Timestamps are Unix milliseconds.
Running sessions have null endedAt. wallMs is derived through endedAt or
the latest running observation. Missing or inverted bounds yield null.
Use wallMs for elapsed time and footprint.cpuSeconds for CPU consumption.
Historical root start times were reconstructed from recorded pair wall time
and completion timestamps.

Ordinary and pairwise judges use a fixed session title and deny all tools
in their isolated OpenCode configuration. Reviews keep their configured tools.
The judge-no-tools-v1 process revision is part of the prompt hash. Historical
votes retain their original hashes and still count toward completed draws.

### Shared judge execution

The runner opens one private loopback OpenCode server per job, model
(including effort) and agent, on first use. Each vote has its own session.
The server must authenticate and open its event stream before receiving
a prompt. Judges share a trust boundary, so this transport is restricted
to tool-free judging. Reviews still use separate CLI runs and DB polling.

Judge progress uses session events. The runner reconciles usage with the
session database before removing the temporary home. A lost server leaves
interrupted attempts with partial usage. The session API uses failed with
statusReason interrupted. No interrupted output counts as a vote.

Session rows and detail include nullable firstTokenAt (Unix milliseconds
when the first token event was observed) and serverId. Count a shared
server footprint only once per serverId. Its CPU, RSS and disk readings
cover the entire process tree; tokens and cost remain per session. Once
a model has shared-server measurements, its fit uses those instead of
legacy process footprints. Confidence counts distinct measured servers.
