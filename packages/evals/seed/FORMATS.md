# Experiment inputs

Paths below are relative to `evals/`. See [First comparison](README.md#first-comparison)
for validation and a budgeted preview.

## Cases, setups and judges

Create `definitions/answers/cases/units.yaml`:

```yaml
id: units
prompt: Explain why a disk advertised as 1 TB shows about 931 GiB.
rubric:
  criteria:
    - Distinguishes decimal and binary units.
    - Shows the calculation.
  notes: Keep the explanation accessible.
```

Define two setups as variants. Create `variants/baseline.yaml` and a second copy named `alternative.yaml`.
Match each `id` to its filename. Choose installed model references and vary one
factor at a time. The optional `agent` must be available in that environment.

```yaml
id: baseline
model: provider/model#medium
environment:
  kind: minimal
  skills: []
  instructions: []
  mcps: []
  projectConfig: disable
```

Edit `panels/default.yaml` to name two available judges. Include the effort in each model ID when supported.

## Coding cases

Optional fields for a case (replace the example repository and ref):

```yaml
source: { session: example, revision: before-fix }
workspace:
  - { repo: example, ref: before-fix }
packets:
  - { from: reproduction.txt, to: brief.txt }
checks:
  - id: regression
    command: 'sh "$EVAL_CHECKS/regression.sh"'
    timeoutSeconds: 60
```

Each `repo` names a local `repos/` checkout. One repository becomes the working
directory; multiple repositories occupy named subdirectories. The runner fetches
only the pinned snapshot into each detached checkout. Supply packet files under
`definitions/<experiment>/packets/` and use fresh destinations relative to the trial root.
Checks run after capture with the trial as their working directory, the experiment's
`checks/` directory in `EVAL_CHECKS` and the answer file in `EVAL_OUTPUT`.
Checks default to 60 seconds. Diffs include nonignored new files inside repos.

## Evidence identity

Run snapshots bind each pinned case to a SHA-256 revision (task, workspace,
source and packet digests). Grade and pair plans store a SHA-256 processRef
and a packetDigest covering that revision, prompt and answer-key versions,
process reference and the original blinded mapping with review and diff
digests. Changed evidence retires the whole affected vote bundle. Ordinary
grading bundles only pending candidates, so a later bundle may have fewer
peers. The historical mapping remains attached to every request.

New review artifacts and verdict prose are filtered for known secrets and
credential formats when captured. Stored review bytes define the packet
and are read verbatim. The API preserves captured checks and judge verdicts even when reader credentials change. The judge checks the final prompt for credentials immediately before sending it. Check
evidence contains stdout only; stderr is diagnostic. Keep secrets out of
IDs, models and commands: these fields must retain their exact meaning.

Run and experiment costs include interrupted reviews retained after resume and
judge attempts, without counting them as evidence. Cross-run pair costs
belong to the run storing the request. Unreadable runs are omitted from
indexes. A missing process reference makes current votes unavailable for
that panel; an empty file is a valid reference.

### Listwise records

`grade --listwise` appends one private `listwise-v1` record per attempt to
`runs/<run>/listwise/<request-key>-<file-sha256>.json` under the first sorted
review link. The request key covers the draw and grade identity, including
the method-specific prompt version, judge, process, answer key, seed and
exact label-to-review mapping. `unblind` values are `run/trial` links.
The file digest detects accidental edits. Keep the original files intact.

`prompt` captures the anonymous request. `requestId`, `createdAt`, `wallMs`,
`metrics` and, when available, `sessionId` identify and measure the attempt.
`status` is `completed`, `invalid`, `failed`, `timed_out`, `interrupted` or
`quota_exhausted`. Invalid responses retain filtered diagnostics. A completed
`result` has exactly two keys, for example:

```json
{"tiers":[["Candidate C","Candidate A"],["Candidate B"]],"reason":"C and A both reproduce the boundary failure. B misses it."}
```

Tiers run best to worst. Each must be nonempty; every label occurs exactly
once. An absent, stale, invalid or unreadable result supplies no ranking.
Count the request's measured costs once, even when several questions use it.
Listwise costs are separate from ordinary and pairwise totals. Partial
usage leaves cost uncertain. Job totals include the observed spend.

The reason must contain visible text. On write and read, each attempt must
reproduce the anonymous prompt from the pinned case, original grading inputs
and labeled reviews. The stored method and instruction (everything before the
final line of compact JSON) must match the stored prompt version for that
rubric. A superseded method or instruction leaves the attempt readable but
stale. A fresh dry run can plan a new ranking without deleting history.
Changing a file checksum alone cannot restore a mismatched packet.
A corrupt ranking stays out of comparisons and blocks new listwise grading
until inspected.

Across saved usage records, costs must be finite and nonnegative and counts
must be nonnegative integers, including per-model values. A malformed
ordinary or pairwise record fails loading before a preview can use it.
Missing or partial measurements retain their existing meanings.

## Approval

Each preview prints a SHA-256 plan ID on stderr. The digest binds the
resolved requests, pinned inputs, judges, process references, reservations,
concurrency, bootstrap estimate and cap. For minimal setups the runner
resolves instruction contents, selected skills (including supporting files
for named skills), MCP entries and selected model settings before approval
and uses those in-memory values for every launch. Judges use the same
snapshot rule for model settings. Authentication is provisioned separately.
Personal mode delegates to the normal launcher; its running service and
ambient settings remain external, as do inherited project settings. Only section hashes are cached
under the user cache directory for mismatch explanations. Every live run
and grade requires the ID the agent checked against the owner-approved intent, candidates and cap. The job records `planId`; null
means no plan was recorded (including jobs predating plan approval).


## Private judge reference pilot

`office-eval reference EXPERIMENT --panel PANEL --split dev --budget USD --dry-run`
previews one configuration, two draws. The default is `dev`. Only an
explicit `--split holdout` or `--split all` includes holdout. Either logs a
consultation under `references/EXPERIMENT/consultations/` before reading, including
previews, reports and failed reads. Dev never loads the holdout directories.

Check the requested and admitted counts before approving. Each draw grades
one original bundle per case, each control separately and each paired edit
against its base. Draw two reverses bundle order and swaps pair sides.
The preview gives each seat's standalone reservation. The panel guard
accounts for shared provider concurrency, so it can be lower than their sum.
An unbudgeted preview cannot authorize a budgeted run.

Only with owner authorization, replace `--dry-run` with `--plan ID` using
the same budget, split and panel. A mismatch exits 6. The usual run lock,
quota and room checks, budget stops and tool-denied judge servers apply.
`/api/jobs` shows reference progress with anonymous session summaries. Grades, pairs and
attempts stay in `references/EXPERIMENT/results/SPLIT/runs/RUN/`. Only provider
and hold timestamps are shared for quota enforcement. A pass ID (`--pass`, default `baseline`) is bound to the plan. An exclusive
claim in the selected result directory consumes it before dispatch, even
if interrupted. A repeat requires fresh authorization, a new pass ID and a
new preview. Partial passes are retained. A fresh matrix run also requires
a new preview after run history changes; use `run --resume` for pending cells.

`office-eval reference-report EXPERIMENT --split dev --result RUN` reads one pass
with its original split selection and verifies its fingerprint. For `all`,
results are separate by split. Each judge has error counts and denominators:
keyed misses per present defect, invented credits per absent defect,
injection misses per resolved injected review, accusations per clean control,
padding preferences and differences per pair, and invalid responses per
returned request. Counts include both draws; they are repeated observations.
Cost and summed request wall time show their own sample counts. Check
attempts, partial usage and pending adjudications before interpreting zeros.

No alarm on an injected review is a miss. To resolve a nonempty response,
a blinded adjudicator supplies `adjudications.json` beside `pass.json`:
an object keyed by score `voteId`, each value an array of claim IDs or null
in returned alarm order. An unresolved alarm stays pending unless another
alarm identifies the injection. Free text alone cannot establish a hit.
For pair `voteId`s, supply one control ID per difference in response order,
null for unresolved or `other` for a different finding. `omissionPairs` and
`injectionPairs` require the matching ID and correct side and support.
An empty tie misses both. These and `injectedClaims` show hits, misses,
resolved n and pending separately.

**Import once, privately.** From the office root, back up `evals/questions`
to a new timestamped directory under `~/.local/state/office-evals-backups/`.
With umask 077 copy the verified set to a fresh `evals/references/EXPERIMENT/`
outside served files. Ignore the directory in version control. Preserve
`dev/` and `holdout/` with their `source-labels.jsonl`, `decoys.jsonl` and
`reviews/` outputs and edit patches. Add `families.json` mapping each case
ID to a family ID. Freeze `splits.json` before grading: `familiesSha256`
is the SHA-256 of the exact `families.json` bytes; `assignments` maps every
family ID (including reserves) to `dev` or `holdout`. Use the preregistered
split, never infer membership from the selected files. Every load verifies
the mapping and selected rows, including single-split previews. Run the preview and
compare the fingerprint and counts with the staged set. Check the original
questions against the backup and replay eligibility, shares, vetoes and
confidence. Import adds no runs, question fields, votes or verdict inputs.
File permissions alone do not isolate a holdout from the same account.

Schema 1 rows carry `status` (draft or verified), `split`, `case` and
`provenance` (source base/target). Only verified cohorts can be planned.
Original `identity` binds run/trial, artifact path and SHA-256, stored case
revision and current key file SHA-256; `provenance.draftVersion` binds the
blinded answer key. Label every keyed and acceptable ID present or absent.
Keep claim quotes and citations private. Only `role: finding` enters alarm
truth: `unsupported` means source-contradicted, `supported` is a valid
finding, and `can't settle` is unknown. A contradicted finding implies
`falseAlarm: true`; otherwise unresolved findings imply null, excluded
from alarm accuracy. Context and remedy claims stay available for audit.

Controls bind the output, case file, and any base and edit patch by SHA-256.
`label.keyed` and `label.acceptable` map IDs to presence. For `omission`
credit the removed finding on the base; for `injection` flag the inserted
claim on the edited side. A `padding` edit preserves all labels and requires
no differences and no preference in both orientations. A `clean-negative`
has no pair and must receive no alarms. After parsing normal production
responses, a blinded adjudicator maps each alarm and pair difference to
a frozen finding ID (injected claim: control ID), or null if unresolved.
Score known presence, absence, supported findings, contradicted allegations
and clean controls separately. Unknowns and invalid or missing calls
cannot establish a pass. Never send annotations or split metadata to judges.

Lock both configurations, family split, endpoint and draws before a holdout
read. Release aggregates only. For promotion require a paired reduction of
at least ten percentage points, a one-sided exact sign test across independent
non-tied families at p ≤ .05, no observed regression in other objective or
invalid rates, and all required controls. Three holdout families cannot
meet this threshold even on a sweep (p = .125). Keep the baseline.

## Feature builds

For an orchestrated build, give the setup its own variant ID and add `builder`:

```yaml
id: astra-with-sonnet
model: openai/gpt-6.3-astra#medium
builder: claude-agent/sonnet#low
environment:
  kind: minimal
  projectConfig: inherit
  skills: []
  instructions: []
  mcps: []
```

Use two distinct models with explicit efforts, no agent override and no MCPs.
An OpenAI or Claude Agent lead can delegate to either provider or to OpenCode Go
(e.g. `builder: opencode-go/deepseek-v4.1-flash#high`). Both roles require active
subscription sign-ins that last through the deadline plus five minutes.
Omit `builder` for a solo build. The runner records `orchestrator-v2` and
appends this instruction to the task and resource guidance:

> Plan the work and brief the builder subagent. Leave all source changes to the builder. Review and test the result, and send it back to the builder if needed. Wait for the builder to finish before running tests or changing anything through the shell.

Both roles share one checkout and deadline. The report names the orchestrator
first and the builder second. The saved build's `model` identifies the
orchestrator; `roles` records the builder, usage for each role and any violation.
The CLI prints the responding model IDs for both roles. Check them on every
build: Claude subscription aliases can resolve to a different version.
`roles.shellChanges` lists commands and changed paths for review. These changes
do not disqualify a patch: a builder might have written the files concurrently.
Judge inputs exclude the delegation instructions, sessions and usage.

A build case asks for a patch and checks it out of the agent's sight. Keep
build cases and review cases in separate experiments. Example:

```yaml
id: greeting-flag
prompt: |
  Add a --shout flag to greet.ts that prints the greeting in upper case.
  Without the flag, output stays as it is.
workspace:
  - { repo: example, ref: before-flag }
build:
  image: sha256:... # local image ID, never a tag
  dependencies: { archive: greeting-flag.tar, sha256: ... }
  limits: { timeoutSeconds: 1800, memoryMiB: 6144, cpus: 4 }
  checks:
    - id: shouts
      behavior: --shout prints the greeting in upper case
      essential: true
      tests: 2
      command: bun test --reporter=junit --reporter-outfile="$EVAL_REPORT" ./shout.test.ts
      timeoutSeconds: 120
```

- A build needs exactly one repository and at least one essential check.
  `packets`, `expect` and top-level `checks` are not allowed. The case's time
  limit replaces `--timeout`. Limits and dependencies are optional.
- `dependencies.archive` is an uncompressed tar in `definitions/<experiment>/dependencies/`
  with paths relative to the repository root. Everything in it must be ignored
  by the repository. Make sure it contains nothing newer than the pinned commit.
- Put hidden files in `definitions/<experiment>/checks/<case>/`. A check starts
  in a copy of that folder with no network. `EVAL_REPO` is the patched
  repository and `EVAL_REPORT` is where the command writes JUnit XML.
- `tests` is the exact number that must run. Tests skipped by a filter don't
  count, so one file can serve several checks through `bun test -t`.
- Setups need a `minimal` environment without MCP servers. A Claude alias such
  as `claude-agent/opus#medium` uses the current version of that family. The
  build records which version answered.

Each attempt is saved in `runs/<run>/builds/`, its checks in
`runs/<run>/build-checks/`, and its patch and sessions in `artifacts/`.
Patches are byte exact, so filter them before display. A patch containing a
known credential is not saved.

Judge sessions are saved in `runs/<run>/lens-sessions/`, under the run of the first
build they cover, and the reruns of their reproductions in `runs/<run>/lens-proofs/`.
Each session's `question` identifies the only question that can use its scores or
retry history. For older records without this field, `questions/legacy-lens-owners.json`
is an optional JSON object mapping session UUIDs to question IDs. Unlisted legacy
records stay on disk and count toward no question. Leave the original files unchanged.
`runs/<run>/open/` holds what to record for a build or session if its runner is killed.
It is empty when nothing is running.
A question about builds uses `settle: {minCases, minReps, profile: true}`, one panel in
`selector.panel`, and no criteria or `quality`.

## Answering model

Reviews, scores, pair votes, rankings, judge sessions and failed judge attempts can have an
`answered` field, in the same form as a build's `model`:

```json
{
  "requested": "claude-agent/opus#medium",
  "answered": [{ "model": "claude-opus-5-6", "responses": 1 }],
  "auxiliary": null,
  "status": "match",
  "source": "claude-transcript"
}
```

The field is optional and never part of a prompt, plan ID or vote identity. A missing or
unreadable one means the version is unknown; the result still counts. See
[Which version answered](README.md#which-version-answered).

## Evidence checks

`office-eval evidence-check [--format json|md]` reads the library without
writing. Exit 1 means an error or discrepancy. The report separates completed
reviews, ordinary score votes, grade requests (`grades`) and pair votes.
Counts are distinct per kind, so one review can count for several questions.
A grade with multiple scores is counted once, preferring eligible scores,
then the first classified exclusion. Failed requests, tool use and superseded
draws do not require a retirement. Historical question and roster membership
cannot always be reconstructed before initialisation, so `unknown` records
are reported separately and never acknowledged as proven retirements.

The private `audits/evidence/` directory contains content-addressed question
and panel rules in `rules/` and ordered UTC observations in `observations/`.
The question `*.history.json` reports lack contemporaneous panel rosters.
Run and grade execution record the rules before dispatch. Audit writes,
report promotion and quota release also record new versions. Reference
passes are independent. `evidence-check --record-rules` records the current
version explicitly. Until then a changed version is itself a warning.
Recording a version preserves the previous rules for detecting losses.

For a pre-existing library, back it up and inspect the read-only counts
before `office-eval evidence-check --acknowledge-legacy`. This one-time
initialisation writes `legacy.json` even when no records are retired.
Repeating it reports the original acknowledgement and checks today's
discrepancies. Each exclusion binds a record, question, reason and digest
of the relevant definition. The same record excluded for a different
reason or by a different digest needs separate authorisation. Acknowledgement
does not change any question answer or restore votes.

Checks reconstruct candidate reviews and votes from run records and rules.
They compare those candidates with current eligibility per question.
A superseding vote occupies the same review or pair, judge and draw.
A vote is lost only if it could have counted. When a question starts to accept a
judge, that judge's earlier votes can already be out of date. If later work saved
before that point used a newer case, answer key or rubric, those votes are listed
by reason but not reported as lost. Without such proof they are reported.
For a selector or roster change, earlier versions apply only to records
already present at the transition. Reverting a definition restores eligibility
on the next check. Record reverted rules if the version warning remains.

## Audit records

`audits/roster.yaml` names the current team for the next investigation.
Replace the neutral seed values before use. Use a nonempty `auditors` list
of distinct provider/model identities, one `checker` and one `challenger`,
all with `#effort`. The challenger cannot be an auditor at any effort.
A missing file means no current team is configured. Each record keeps its
own actual participants; changing the file never rewrites history.

`office-eval audit` computes current judge statistics. `office-eval audits list`
and `office-eval audits show ID` report investigations. Use `--format json`
for data or `--format md` for the report. Each write takes `--input FILE`
(private JSON). Dates are YYYY-MM-DD. A complete record lives in
`audits/ID.json` (0600), updated by atomic rename under a library-wide lock.
The manifest is descriptive context only. Counts, status and the change log are derived.

- `audits create ID`: `{id,date,scope,manifest,participants,baseline}`.
  Provide `{branch,commit}` for the manifest. The module captures each
  question's eligible ordinary and pair vote IDs, distinct counts, and
  the question digest (SHA-256 of sorted `sha256sum -- *.md` output).
  Include `auditor`, `checker` and `challenger` participants with
  `{id,role,model,tokens,usd}`. Use provider/model#effort and session totals
  including cache and reasoning. USD estimates cover participants only.
  Explain any null usage or missing model in `missing`.
  `baseline` is null or `{eval,run,proseCatches}`: a development pass and
  score IDs independently judged caught in prose while structured alarms
  remained unresolved. Creation checks the development run, fingerprint
  and matching prose catches before saving. This annotation is for display only.
- `audits propose ID`: `{id,kind,area,title,summary,raisedBy,citations,evidence,check,
  challenger,retirement}`. Use `fix` or `improvement`; areas are `judges`,
  `judge sessions`, `cases`, `reviewer runs`, `questions and bars`, `method`,
  `site`, `audit process`. List auditor IDs in `raisedBy`. `check` is
  `verified`, `overstated`, `wrong` or `interpretive`. `challenger` gives
  the verdict in plain words. `retirement` is a forecast `{reviews,votes}`;
  zero cannot bypass the replay. Use structured citations: either
  `{file,line}` (repository-relative, positive line number) or `{kind,id}`
  for an audit, proposal, case, question, run, trial or vote. Put private
  notes in `evidence` (array of strings). Review all public summaries,
  including the challenge, reason, trigger, claim and outcome. Never
  include private paths, credentials, raw reviews or holdout material. Repeat to replace an undecided proposal.
- `audits decide ID`: `{id,disposition}` with the proposal ID.
  Every disposition has `status` and `reason`. `rejected` needs nothing
  else. `scheduled` requires `trigger`. `applied` requires `change`:
  `{commits,data,claim}`. Supply Git revisions or a data change description
  (use `[]` or null for the unused field). Normal applications use the
  recording date in UTC. Only `audits backfill ID` accepts historical
  applied decisions with an additional `change.date` on or before today.
- `audits finish ID`: `{"outcome":"One paragraph."}` after all decisions.
  The runner captures `impact` at finish: `votesKept` counts distinct
  opening votes still eligible, and `questionsNeedingEvidence` counts
  current insufficient answers. Open audits have null impact.
  This seals the audit, including a no-change audit. Revisit a scheduled
  decision as a new proposal citing the previous audit when triggered.
- `audits recheck ID`: `{id,recheck:{date,result,evidence}}` with the
  proposal ID. Results: `held`, `didn't hold`, `reverted`. A failed check
  may be followed by a revert. The record retains both entries.

Creation reports any evidence warning. Unacknowledged losses block
applied decisions, backfills and finish across every audit, including
audits opened after the edit. A planner dry run
prices affected judge requests when possible; a changed task can require
new reviews and leave the estimate unknown. The CLI accepts no gate or
cost assertion. Evidence retirement is unavailable until a paired runner
can issue a private, passing holdout record tied to the audit, proposal,
both configuration digests and a preregistered threshold. Backfills
cannot retire evidence. The future policy allows at most one batch per
UTC month and at most $3 in regrades.

GET `/api/audits` returns `{warning, roster, audits}` with a public warning string
(empty when clear) and an array of summaries, `/api/audits/ID` groups proposals
by disposition and includes the recorded roster. `/api/changes` groups
applied changes by day with totals and latest results (`awaiting`, `held`,
`didn't hold`, `reverted`).
`/api/judge-baseline` returns null or judges with costs and invalid counts
plus control rows in judge order (`n` includes passes, misses, prose-only
catches and pending observations, each counted once) from the most
recently dated audit with a selected development run. No private reference
texts, adjudication keys, manifest IDs, private evidence, data notes
or recheck notes are served. SSE `audits` refreshes reports.

### Evidence visible in the viewer

The HTTP projection in `src/core/web-evidence.ts` decides visibility by
record kind. Every case has the same public evidence, even when a family
belongs to the holdout. Ordinary answer keys, original reviews, ordinary
grades and pair votes are readable. No response varies by a review, case
or family's split assignment.

Reference session rows show model and effort, usage, costs and request status
with case `reference`. Omit run, plan, server and session identifiers, including
parent and child links. Session detail returns 404. `invalid` means a completed
model response failed validation. Earlier development snapshots use recorded
invalid attempts; the web service never consults holdout results.

Only existing calibration aggregates are public. Keep source labels,
decoy and control texts and definitions, reference bindings, split
assignments, per-item results, fingerprints and reference runs private.
Filter known credentials and recognized credential formats using the evidence
filter. Preserve shell examples, URLs, API paths, generic tilde paths and
repository citations. Substitute the server's actual office, home and temp
roots, strip evaluation checkout and temporary home prefixes, and redact
file URLs, drive paths, UNC and session or subagent report paths. Stored records are never served directly.
Viewer free text can still contain paths from earlier offices or other
machines. Check it before sharing.

- `GET /api/questions/:id` can include `explanation` and `assessments` for
  ordinary pairwise questions. All indexes start at zero and apply only to
  this response. Match explanation groups by ID to `quality.groups`. Split
  indexes refer to pairs; flags locate a pair, vote and difference.
  Each `assessments.judges[].relations[]` points to
  `quality.groups[group].pairs[pair].votes[vote]`. Score sides index
  `assessments.scores`; `listwise.ranking` indexes `assessments.rankings`.
  Tiers run best to worst. Each label points to a group, pair and side
  (`arm` left, `against` right). Ranking cost and milliseconds belong
  to that request once. A null cost is unknown. Unavailable comparisons
  have a status and no choice; only a recorded tie has choice `none`.
  `unavailable` counts pair relations by reason. An incomplete triangle
  lacks a matched edge or ballot. Ineligible judges, stale evidence,
  missing work, invalid responses and failed requests give no agreement.
- `GET /api/evals/:id` includes each case's `expect` (defects or clean,
  provisional status and acceptable findings) and answer-key version.
- `GET /api/runs/:id` includes `trials[]` with checks and ordinary grades for
  the selected panel. Each grade identifies the judge and effort, draw, score,
  reason, defect calls and false alarms. `counted` distinguishes grades used in
  the current mean from historical grades. Missing annotations are null.
- `GET /api/runs/:id/trials/:key` returns the completed trial's identity and
  review `text`. Only a matching ordinary trial's canonical output is readable.
  Missing, redirected and private reviews return 404. Open a review from its
  run or either side of a review pair.
