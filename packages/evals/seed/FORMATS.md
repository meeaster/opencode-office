# Eval inputs

Paths below are relative to `evals/`. See [First comparison](README.md#first-comparison)
for validation and a budgeted preview.

## Cases, variants and judges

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

Create `variants/baseline.yaml` and a second copy named `alternative.yaml`.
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
`definitions/<eval>/packets/` and use fresh destinations relative to the trial root.
Checks run after capture with the trial as their working directory, the eval's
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

Run and eval costs include interrupted reviews retained after resume and
judge attempts, without counting them as evidence. Cross-run pair costs
belong to the run storing the request. Unreadable runs are omitted from
indexes. A missing process reference makes current votes unavailable for
that panel; an empty file is a valid reference.

## Approval

Each preview prints a SHA-256 plan ID on stderr. The digest binds the
resolved requests, pinned inputs, judges, process references, reservations,
concurrency, bootstrap estimate and cap. For minimal variants the runner
resolves instruction contents, selected skills (including supporting files
for named skills), MCP entries and selected model settings before approval
and uses those in-memory values for every launch. Judges use the same
snapshot rule for model settings. Authentication is provisioned separately.
Personal mode delegates to the normal launcher; its running service and
ambient settings remain external, as do inherited project settings. Only section hashes are cached
under the user cache directory for mismatch explanations. Every live run
and grade requires the ID the agent checked against the owner-approved intent, candidates and cap. The job records `planId`; null
means no plan was recorded (including jobs predating plan approval).
