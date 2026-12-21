# Office Evals architecture

Office Evals runs OpenCode workflows and saves the work separately from judgments about it.
A question can use evidence from several runs, and several questions can use the same run.
Correcting an answer key can require new judgments while leaving the original work reusable.

See [DOMAIN.md](DOMAIN.md) for terminology, the [operator guide](seed/README.md) for commands
and [input formats](seed/FORMATS.md) for examples. The CLI and file formats call an experiment `eval`.

```text
Experiment, cases, variants ──┐
Questions, panels ────────────┴─► office-eval: plan and admit work
                                    │                    │
                                    ▼                    ▼
                           OpenCode trials         Blind grading
                           and shell checks       ▲           │
                                    │             │           │
                                    ▼             │           ▼
                             Saved work ──────────┘       Saved votes
                                    │                         │
                                    └──────────┬──────────────┘
                                               ▼
Current questions and grading rules ──► Selection and reports
                                         │              │
                                         ▼              ▼
                                   CLI Markdown     Loopback API
                                      or JSON           │
                                                        ▼
                                                   Rune viewer
```

The [Office module](../../nix/modules/evals/default.nix) installs `office-eval`, seeds the
office's editable `evals/` directory and optionally runs the web service.
[The CLI](src/cli.ts) coordinates work. [Core](src/core/) owns planning, identity,
eligibility and aggregation. [Adapters](src/adapters/) handle Git, OpenCode, process
supervision, storage and HTTP. Reports can be rebuilt from files without running models.

## Admission and cost

A question run plans missing comparisons and grading together. A standalone matrix
can run first and be graded separately. A dry run resolves the work, prices and
reservations. The owner authorizes scope and spend outside the CLI. The
[plan ID](src/adapters/approval.ts) checks that execution matches the preview;
it cannot establish consent. Writer claims prevent competing updates to a run.

Each invocation has a budget. The dispatcher reserves a guarded estimate before
starting each request. Provider limits, subscription reserves and machine pressure
can further restrict dispatch. A quota hold blocks new work for that provider
across experiments. An in-flight request can exceed its reservation and the budget.

Usage includes descendant sessions. [Cost accounting](src/core/costs.ts) separates
workflow and judging costs. A judge request can yield multiple votes; reports
allocate its cost across them. Positive recorded message costs take precedence
over catalog estimates. Missing measurements can leave totals partial.
Subscription figures estimate what the same usage would cost via API.

## Execution and trust

Each trial runs one case, variant and repetition in a [temporary workspace](src/adapters/workspace.ts).
Independent shallow Git repositories expose the pinned commits and their immediate
parents. The runner verifies copied input packets and takes the diff baseline after
copying them. This limits visible history and keeps supplied files out of the change.

[OpenCode](src/adapters/opencode.ts) runs in one of two configurations:

- `personal` inherits the normal environment and can attach to the existing service.
- `minimal` runs standalone with a disposable home and database, selected resources
  and project configuration disabled unless explicitly inherited. It provisions
  local provider credentials temporarily. External login support is specific to
  Claude Agent; custom plugins and credential refresh may not work.

**Both configurations retain host filesystem and network access.** Feature
builds use [containers](#isolated-feature-builds) instead. On completion,
the runner captures the response and diff before running [checks](src/adapters/checks.ts)
in the workspace. Checks run through `sh` with the host environment and paths to the
saved output and external checks. Keeping checks outside the workspace reduces accidental
exposure. It provides no access control. Use trusted tasks, repositories and commands.

### Isolated feature builds

A case with a `build` block asks for a patch. [The build adapter](src/adapters/builds.ts)
reuses the ordinary launch, budget, quota and plan checks, and runs the agent
in Docker through [the container boundary](src/adapters/container.ts):

1. **Prepare.** Export the pinned tree into a new one-commit repository and
   verify its tree hash. Unpack the dependencies, which the repository must
   ignore. Commit this as a temporary image, so each container gets its own copy.
2. **Build.** Start a container as an ordinary user with no capabilities, no
   mounts and no Docker socket. Its private network has no route to the host or
   the internet. The provider's host name resolves to a [gateway](src/adapters/gateway.ts)
   that forwards TLS to that host and drops everything else.
3. **Collect.** On any ending, stop every process and cut the network. Then
   copy the session database and diff the tree against the runner's own copy
   of the starting commit, whatever the agent did to its repository.
4. **Check.** Apply the saved patch in a fresh container without network. Add
   the hidden checks, owned by root, then run each in its own container of
   the result. A pass needs a zero exit and a JUnit report showing exactly the
   declared number of tests. Anything unproven is recorded as `did_not_run`.

Containers, networks and images carry the runner's process identity. Each
invocation removes those whose owner is gone.

[Build records](src/core/builds.ts) hold every attempt separately from its
checks, so corrected checks can be rerun without another build. One function
decides whether a build is eligible for comparison.

**Who answered.** OpenCode records the model requested. For Claude the runner
reads the responding model from Claude Code's transcripts, which OpenCode
keeps only for the main session and its subagents. For other providers a
[hook](src/adapters/answered.ts) reads it from each response. A different
version is a mismatch, several are mixed, and no record is unknown. An alias
such as `claude-agent/opus` matches any single version of its family. Side
requests such as titles are listed apart and never change that status. Claude
leaves no reliable record of them, so theirs can be null, meaning unrecorded.

Reviews and judges use the same reader. Judges share a server, so each answer is looked up by
its session. A review in the `personal` environment has no isolated home to read, so its
version is unknown. [Versions](src/core/versions.ts) owns what the reports show and which
reviews count when an alias has moved; question selection applies it, so answers, plans and
rankings agree.

**Limits.** The builder can read its own provider sign-in. It receives an
access token without the refresh token, and a build is refused if that token
would expire first. Usage, sessions and the answering model come from files
the builder could alter; the patch, time, ending and check results do not. A
check that loads patched code into its own process can be deceived by it.
Prefer checks that run the product as a separate process.
### Offline container example

The [code review fixture](fixture/README.md) has a separate entry point and
capture directory. It exercises collection and replay without a subscription.
The regular CLI still uses the host configurations above.

One Nix-built cloud-bot image starts three fresh containers with networking
disabled. The experiment spec describes planned settings. Each role records
the skill inventory OpenCode returned. Two containers receive the same
pinned checkout and different frozen copies of a review
skill. OpenCode runs the tools and child sessions. A local provider scripts
the replies and token counts. The third container grades the blinded reviews.
This example depends on trusted fixture inputs: the tools and the server run
as the same user.

The [fixture driver](fixture/review.ts) saves inputs, session trees, tool results,
check commands and process results, provider exchanges and the judge request,
mapping and grades. The guest waits for the child result, the reviewer's
final reply and successful idle, failing on timeout. Role times end at final
idle, before export and the separately timed check. Replay verifies the
judge's agent, system and user messages, tools, skills and staged directories.
It checks the capture against its manifest and the fixture definition in the
same checkout. It can reconstruct the report after the containers and editable
skill copies are gone. Missing required evidence stops replay. Checksums detect
accidental changes; they cannot establish who produced a capture.

Replay builds an in-memory report using the ordinary question rules. It supplies
the viewer with a simulation flag and summaries of the saved sessions. Raw
traffic stays in the private capture. The fixture never writes simulated
observations into the live run library.

## Evidence and grading

The [file store](src/adapters/store.ts) keeps each run under `evals/runs/<id>/`.
`run.json` records resolved cases, variants and cells. The runner writes filtered
artifacts and check results before publishing the trial record by atomic rename.
Readers use that record as the completion marker. A failed check remains a separate
observation on a completed trial. Job and session snapshots under `runs/.jobs/`
track execution independently.

Grading reads saved responses and diffs. The [blind bundle](src/core/blind.ts)
shuffles labels and saves the mapping back to trials. The text itself can reveal
identity. [Judge servers](src/adapters/judge-executor.ts) are reused by judge identity
with tools denied. Ordinary grades record scores and findings; [pair votes](src/core/pairs.ts)
record preference or a tie, reasons and differences. Failed or invalid requests
remain inspectable separately from successful votes.

Optional [listwise grading](src/core/listwise.ts) follows three matched pair
edges back to the same three saved trials. It requires one eligible judge and
draw on every edge and three distinct setups and models. A separate guarded
`grade --listwise` invocation sends the independently shuffled group to a
fresh, tool-free session. The judge orders all three labels in tiers and gives
a reason. Each attempt has a separate versioned record with its own usage
and timing. The file store checks the request key and file digest on read.
Unreadable rankings cannot remove an ordinary vote or prevent a report.

### Patch comparison

[Patch comparison](src/core/patch-pairs.ts) is a separate method, `patch-pair-v1`, with
its own prompt, records and evaluator. `grade --patches` uses the ordinary dry run,
plan ID, budget, quota and tool-free judge servers. Review votes, prompts and digests
don't pass through it.

- **Eligibility** has one owner, `eligibility()` in [builds](src/core/builds.ts). The
  [evaluator](src/core/build-results.ts) adds the current case revision, then pairs
  passing builds with identical inputs, reusing the review pairing and resampling.
- **Versions.** Builds that requested the same model are grouped by the version that
  answered. The highest version number counts, whatever its builds' outcomes; earlier
  versions keep their outcome but leave the standings, costs and matchups. A pinned
  version is a separate request, so two pinned versions can still be compared.
- **Order.** Which patch is A is computed, not drawn. The GPT and Claude judges get
  opposite orders, and the order alternates across cases, repetitions, draws and
  matchups. It is part of the packet digest, the request key and so the plan ID. An
  order already used for a pair is kept, so later builds can't invalidate its votes.
- **Packet.** Judges get the request, both patches, and
  [source from the starting commit](src/core/patch-context.ts): existing files either
  patch changes (whole when small, otherwise the lines around each change), the
  `AGENTS.md` or `CLAUDE.md` files above them, file names in those folders, and up to
  two neighbors of each kind of new file. Gaps are marked. Nothing says which patch touched a file.
- **Limits.** A patch over 200,000 characters or a packet over 520,000 is refused, as is
  one that doesn't fit the judge's known context window. Patches are never cut. Binary
  changes are refused too. The question shows the reason.
- **Identity.** Patches go through credential redaction, then
  [masking](src/core/patch.ts) of added lines that say who wrote them. Other mentions of
  a model stay, because they can be product code, and are saved with the vote. A new
  file named after a model is refused unless the repository or request already uses the name.
  Writing style can still give a builder away.
- **Reply.** Each aspect with a winner needs a citation, and at least one must quote a patch
  exactly. Quotes that don't match are marked. Anything else is saved as invalid.
- **Records.** `runs/<id>/patch-votes/` holds one file per attempt and
  `patch-packets/` the exact text sent, both named by digest. A changed prompt,
  rubric or patch stops a vote counting without making it unreadable. Changed checks
  retire the build until it is checked again; the votes then count again, since judges
  never saw the checks. Damaged files are counted and block new requests.
- **No automatic retry.** A failed or invalid request is listed, and repeated only when its
  key is named with `--only-keys` in a new plan.
- **Price.** Requests are priced from packet size, or from earlier patch votes if those
  cost more, and reserved at double. Review prices never stand in.

Quotas and run costs include patch votes. The evaluator replaces the review-shaped answer of
a build question. `/api/questions/<id>` adds `builds`, and
`/api/runs/<run>/builds/<trial>` serves one build with its checks and patch.

## What counts

[Question selection](src/core/questions.ts) scans completed trials across runs,
including runs without a question tag. It applies case and variant selectors and
excludes a case when the current definition has the same ID but a different
[revision](src/core/identity.ts). The revision covers the prompt, workspace, source
and input packets alongside the ID. The rubric and answer key can change independently.

[Vote selection](src/core/votes.ts) checks the panel's exact judge (model including
effort, plus agent), answer key, judging prompt, process reference and original
labeled bundle with its artifact digests. Recorded tool use disqualifies a vote.
Questions can also exclude same-family judgments. A superseded grade stays on disk;
a missing eligible score stays missing. `evidence-check` explains exclusions.

A question applies its criteria and minimum coverage to the selected evidence.
[Confidence](src/core/confidence.ts) takes the lower of coverage and stability
under resampling for each criterion, then the lowest across criteria. A stable
result can still reflect unrepresentative cases or biased judges.

For pairwise quality questions, [the explanation](src/core/quality.ts) uses
the selected votes, including those on incomplete pairs. Only complete panels
earn coverage. It reports uncapped case and repetition counts alongside the
rule's capped progress. To test the effect of reported false alarms, it clears
one side's serious flags in one matchup and applies the same matchup and
best-model rules with coverage fixed.

[Supporting assessments](src/core/assessments.ts) start from eligible pair
votes. Each score comparison requires both exact reviews, the same judge
(including effort and agent), draw and process reference. The listwise
comparison uses the same matching function as the planner. Order and shared
places yield relative positions within the group. Each ranking contributes
one record for cost and time even when three pair relations refer to it.
Neither method contributes to the pair tally, coverage or resampling.

### Diagnostic snapshot

The [HTTP adapter](src/adapters/diagnostic.ts) can load a trusted, isolated
office once at startup. It reads two question definitions, their catalog and
ordinary run records for the selected experiment. Only the configured
question detail requests a [diagnostic comparison](src/core/diagnostic.ts).
It runs after the ordinary question cache lookup, using the same current
inputs as the report. No diagnostic records enter the cache or run library.

The snapshot's original question must match the live one. Its second
question can change the ID, title, decision text and body and must switch
from cross-family to all judges. The comparison checks panels and process
references, the selected trials, case revisions, grading keys, reviewer
setups and artifact digests. It uses ordinary ballot eligibility and listwise
matching on the same judge, agent and draw. Ambiguous votes or an incompatible
snapshot make the comparison unavailable. A reused vote must match its live
record, and appears only alongside a ranking excluded from the result.
The projection shares the ordinary ranking and tie logic and links to the
live review indexes. It never evaluates the second question's conclusion.

## Reports and viewer

Run reports show individual work and panel scores. The [Used by links](src/core/web-evidence.ts)
come from the trials each ordinary question selects and the votes it counts.
Changing the panel displayed on a run leaves those question rules intact.
Question reports explain
conclusions and gaps. Historical audits retain visibility into earlier judgments,
failures and spend. The [HTTP adapter](src/adapters/server.ts) supplies these
records to the [GET-only API](src/core/web-api.ts), which filters evidence for
display. The [Rune WebAssembly viewer](web/README.md) fetches JSON and refreshes
affected views on server-sent events. It cannot dispatch work.

Question detail links explanations and comparisons to the existing pair and
vote arrays by position in that response. Ranking labels point to review
sides through these indexes. Private request records stay in the store.
The [audit projection](src/core/audit-development.ts) attaches only aggregate
development checks from the selected baseline to an unambiguous judge and
effort. It separates structured passes, misses, prose-only catches and
pending checks. It never reads holdout results. Missing checks leave
ordinary response validity and peer agreement available.

The service binds to loopback and checks the request host. It has no user login.
Reports can contain sensitive work even after filtering. Any proxy exposing
the viewer and API must enforce access itself.
