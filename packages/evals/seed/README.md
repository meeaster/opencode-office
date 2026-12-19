# Office evaluations

Run `office-eval --help` from your office. Keep curated inputs here and review
them before running: agents and check commands execute with your user privileges.

## First comparison

Create `suites/answers/cases/units.yaml`:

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
model: provider/model
environment:
  kind: minimal
  skills: []
  instructions: []
  mcps: []
  projectConfig: disable
```

Edit `panels/default.yaml` to name two available judges. Then run:

```sh
office-eval validate answers --variants baseline,alternative --panel default
office-eval run answers --variants baseline,alternative --reps 3 --dry-run
office-eval run answers --variants baseline,alternative --reps 3 --concurrency 1
# Substitute the printed run ID below.
office-eval run --resume RUN_ID
office-eval grade RUN_ID --panel default --seed 42
office-eval report RUN_ID
office-eval report RUN_ID --panel default
office-eval report RUN_ID --format md --promote
```

`--case` and `--variant` narrow a run. Resume skips every recorded attempt,
including failures and timeouts. Run only one writer per run ID. Start a new
run after changing inputs. Case and variant definitions and resolved commits
are saved; keep packet files, checks, instructions and skills unchanged between
attempts. Retrying the same panel skips completed votes. Use a new seed for another round. The process reference is relative to `evals/`;
`--process-ref` overrides it with a path relative to the current directory.

Reports show separate scores for each recorded panel. Use `--panel` to select
one panel in Markdown or JSON. In JSON, `scoresByPanel` includes judge means;
`score` is null unless exactly one panel is shown.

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
`suites/<suite>/packets/` and use fresh destinations relative to the trial root.
Checks run after capture with the trial as their working directory, the suite's
`checks/` directory in `EVAL_CHECKS` and the answer file in `EVAL_OUTPUT`.
Checks default to 60 seconds. Diffs include nonignored new files inside repos.

## Trust and interpretation

`environment: { kind: personal }` uses the normal launcher and may attach to
the running service. `minimal` starts a private server with a disposable home.
Name installed skills, office-relative instruction files and configured MCP
servers explicitly. Choose `projectConfig: inherit` to allow project settings.
The runner temporarily provisions the selected provider's local credentials.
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
missing trials and failed checks before drawing conclusions. Estimated USD uses
cached base rates per million tokens; pricing tiers and subscription charges
can differ. Missing history or rates make totals partial. Grading costs are
excluded. `runs/` is ignored; `--promote` writes a snapshot to `reports/`.
Review before sharing, especially JSON containing check logs and diagnostics.
