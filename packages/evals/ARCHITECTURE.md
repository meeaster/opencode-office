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
A failed judge whose cost isn't fully known keeps its whole reservation as spent. If its
usage was lost altogether, or if it was a build or a judge session in a container, nothing
else starts.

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
   the internet. The [gateway](src/adapters/gateway.ts) forwards TLS only to the
   inference hosts of the selected providers.
3. **Collect.** On any ending, stop every process and cut the network. Then
   copy the session database and diff the tree against the runner's own copy
   of the starting commit, whatever the agent did to its repository.
4. **Check.** Apply the saved patch in a fresh container without network. Add
   the hidden checks, owned by root, then run each in its own container of
   the result. A pass needs a zero exit and a JUnit report showing exactly the
   declared number of tests. Anything unproven is recorded as `did_not_run`.

Whether a check or reproduction ran, and how it ended, comes from the container's own state.
Docker's client also exits with 1 when it can't start a container or loses the connection.

**Same versions.** A Claude alias means whatever the installed Claude Code says it means. The
preview, and again the start of a build or judge session, compares OpenCode and Claude Code in
the image with this machine's and refuses a difference. `check` runs no model and accepts any image.

Containers, networks, temporary images and temporary homes carry the runner's process identity.
Every `run`, `grade` and `check`, previews included, first removes those whose owner is
gone. It never touches a live run's. A killed runner can't record anything, so each build
and judge session leaves [what to record](src/adapters/attempts.ts) in `runs/<id>/open/`
before anything is paid for and withdraws it once the real result is saved. The next
command turns what a killed runner left there into an interrupted attempt with unknown
cost, and the previews list it. A build that was already saved keeps its result instead and
is never built again. A build whose usage couldn't be collected is recorded the same way, as
a runner error with unknown cost, or as finished if only its sessions couldn't be read. A
runner error is tried again on resume. The previews list every attempt behind an open trial,
and a question counts all attempts in what a build cost.

**Orchestrated builds.** An optional [builder](seed/FORMATS.md#feature-builds)
pins a direct OpenCode subagent. The parent can read, search, run commands and
delegate. The plugin removes model overrides on delegation, including follow-ups.
Only the child has editing tools. With `projectConfig: inherit`, both discover
project instructions and skills. The runner applies the role rules again through
`OPENCODE_CONFIG_CONTENT` after project configuration. Both keep Code Mode,
including its permission checks on file writes. Its alternate agent and model
helpers are disabled. The plugin appends the resource guidance to every brief.
OpenAI and Claude Agent can lead. Either can delegate to OpenCode Go.
Both roles share one isolated home with one checked subscription per provider.
OpenAI and Go (integration `opencode`) share a single auth file, written before
any Claude login initializes the database. One plugin registers the response
hooks for both providers; Claude answers come from its transcripts.
Forecasts and reservations sum the two solo estimates.
Each distinct provider needs capacity; the build holds one machine allocation.
An unattributed quota error can stop work on both providers.

The runner checks each session's agent, parent and requested model with effort,
then associates responses by session ID or Claude transcript ID. Missing evidence,
no child, unexpected models and parent editing-tool use prevent comparison. This
verifies the effort OpenCode recorded; a provider may not expose the effort it used.

Around each parent shell command the plugin compares Git trees made with a
temporary index. This includes untracked source and ignores ordinary ignored
caches. The build saves the command and changed paths for review and stays
eligible because concurrent edits can look like parent writes. Reverted or delayed
writes can escape detection. Both roles run as the
same user and can tamper with Git or logs. This check catches mistakes and does
not isolate the two roles from one another.

**No web.** The real solution may be public. `websearch` and `webfetch` are denied and web
search is off, which also keeps OpenCode from asking Claude to search. `agentConfig()` in
[opencode](src/adapters/opencode.ts) is the one place that writes these rules. A managed setting
denies Claude Code's own web tools, in case the agent starts it. The gateway sees only
encrypted traffic, so an agent that wrote its own request with its sign-in could still ask
the provider to search. On a live run, check that no saved session holds a `websearch`
call, `web_search_call` or `server_tool_use`.

[Build records](src/core/builds.ts) hold every attempt separately from its
checks, so corrected checks can be rerun without another build. One function
decides whether a build is eligible for review.

**The session and its commands.** The feature being built is OpenCode itself, so builders and
judges run OpenCode inside the session that OpenCode is running. One command that inherited
`OPENCODE_DB` started a second server on the live database, which resumed the live session and
ended it. A [plugin](src/adapters/container.ts), `separateCommands`, therefore takes every
`OPENCODE_`, `XDG_`, `CLAUDE_` and `ANTHROPIC_` variable out of the agent's commands and gives
them `/home/builder`, while the session keeps its database, settings and sign-in in
`/home/session`. This prevents accidents, not intent: both run as one user, so a command that
names `/home/session` can still open it.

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
rankings agree. A judge that was a different model, or a mix, never counts: one
[rule](src/core/builds.ts), `wrongModel()`, covers builds, lens reviews, scores, pair votes,
rankings and ordinary reviews. Records from before answers were saved are left as they were.

**Claude's price.** OpenCode prices every Claude cache write at the five-minute rate, but Claude
Code usually keeps its cache for an hour, which costs 60% more. Container sessions save the
lifetimes from Claude Code's transcripts. For orchestrated builds each model's
cache cost uses its own transcript mix before the runner sums the two costs.
Where a record has none, [metrics](src/core/metrics.ts)
uses the one-hour rate when it is read and the results say so. Saved records are never
rewritten. A price that no known rate explains is left alone and marked partial.

**Sign-in.** The builder can read its own provider sign-in, so only an active subscription
sign-in may enter a container. It gets the access token without the refresh token. An API
key, an inactive sign-in or a token that would expire first is refused in the preview and
again before a container starts. Providers that only offer API keys therefore can't be used
for builds or lens reviews for now.

**Limits.** Usage, sessions and the answering model come from files
the builder could alter; the patch, time, ending and check results do not. A
check that loads patched code into its own process can be deceived by it.
Prefer checks that run the product as a separate process.

While its checks run, product code can also read the check files and see the `EVAL_`
variables, so it could answer from the expected values. The builder never sees either and
would have to guess. A patch whose added lines name `/checks` or `EVAL_` is flagged, and its
passes don't count until `office-eval check RUN_ID --accept TRIAL` records that someone
looked. This catches plain mentions only. A path put together at run time, a listing of
`/` or of the whole environment, or a compiled file gets past it, so skim any patch that
looks odd.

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
edges back to the same three saved trials. It needs votes from one judge and
draw on every edge and three distinct setups and models. Only required judges
are asked. A separate guarded
`grade --listwise` invocation sends the independently shuffled group to a
fresh, tool-free session. The judge orders all three labels in tiers and gives
a reason. Each attempt has a separate versioned record with its own usage
and timing. The file store checks the request key and file digest on read.
Unreadable rankings cannot remove an ordinary vote or prevent a report.

### Lens reviews

[Lens reviews](src/core/lens-sessions.ts) judge finished builds. They are a separate
method, `lens-review-v1`, with their own prompt, records and evaluator.
`grade --lenses` uses the ordinary dry run, plan ID, budget and quota checks. Ordinary
review votes, prompts and digests don't pass through it.

- **Ownership.** A question owns its lens sessions, including failed attempts. The
  question ID enters the plan key and stays out of the judge's prompt. Use
  `?question=<id>` on the build-detail API; without it, an experiment with multiple
  build questions returns the patch and checks without reviews. Match a running
  judge by the job's `questions` and `votes.running[].lensKey`. For a legacy
  failure the report keeps its original ID; use the current preview's key to retry.
- **Eligibility** has one owner, `eligibility()` in [builds](src/core/builds.ts). The
  [evaluator](src/core/build-results.ts) adds the current case revision and starting point.
  Builds that didn't pass keep their outcome and are never scored.
- **Versions.** Builds that requested the same model are grouped by the version that
  answered. The highest version number counts, whatever its builds' outcomes; earlier
  versions are listed apart. A pinned version is a separate request, so two pinned
  versions can still be described side by side.
- **Lenses** are [data](src/core/lenses.ts), each with its text, five anchors and a version.
  A score belongs to the exact lens text it was given under. A session asks only for the
  lenses that a judge hasn't scored yet, so a new lens leaves the others alone.
- **Rounds.** A session covers one repetition of one feature, with at most one build per
  model and eight in all. This bounds disk, memory and what a judge has to keep in mind.
  A later build of a repetition that already has one gets a round of its own. A build from
  another model joins its round and brings the round back to the judges; earlier scores
  stand until then.
- **Judges.** The panel's required judges must include a GPT and a Claude judge. Saved
  sessions from `alsoCount` judges are shown and counted without being asked for.
- **Order** is computed, not drawn. The digest of each patch decides its place, so a repeated
  preview gives the same order and a model's name has no say in it. The GPT and Claude judges
  get opposite orders.
- **Container.** [The runner](src/adapters/builds.ts) puts the start and every build in one
  container, each as its own folder with a one-commit repository. Dependencies are shared,
  owned by root and read-only. The judge runs in the same kind of container as a builder:
  an ordinary user, no mounts, and no network except the gateway to its own provider. It
  gets no project configuration, so an `AGENTS.md` in a build is only a file. Hidden checks,
  names and costs are never in the image.
- **Judge cache.** Docker keeps the two newest clean layouts per repository path.
  Each contains identical checkouts at `start` and the requested letters. The key covers the
  commit and tree, base image ID, verified dependency digest, letters and layout version.
  The runner verifies the archive again on every use. It applies the current masked patches
  and reply instructions separately to a fresh writable judge container and an offline
  container for proof reads. A new order or a changed patch takes effect immediately.
  No session, sign-in or hidden checks enter the cache.
  To free space between runs, list `docker image ls --filter label=office-evals.owner=cache`
  and remove the desired `office-evals-review-…` tags with
  `docker image rm --no-prune REPOSITORY:TAG`. The next judge rebuilds on a miss.
- **Identity.** Added comments and prose that say who wrote them are
  [masked](src/core/patch.ts). Code is never changed, because the judge runs it. Other
  mentions of a model and new files named after one stay and are saved with the review.
  Writing style can still give a builder away.
- **Reply.** The judge writes one JSON file and can check it with the runner's own
  [validator](src/core/lens-reply.ts). The runner checks it again after the session. A
  reply with any fault, such as a fourth problem or a missing score, is saved as invalid
  and counts for nothing. What the judge had written is saved with every ending, even when
  the session itself failed, and shown as not counted. Only a killed runner loses it. Quotes are compared with an untouched copy of the image; a quote
  that isn't there is marked.
- **Proof.** Each reproduction is rerun from the exact saved patch in containers without
  network. [The rules](src/core/lens-proof.ts) use only what the runner sees. The symptom
  is text in the output, or the time the container ran. It has to show on the build, not on
  the start, and not on the build with the blamed file emptied. A reproduction that
  contains its own symptom is not run. A run that times out, never started or is
  killed settles nothing, on the build as on the controls, and `check --reproductions` tries
  it again. A saved verdict counts only while its saved runs support it. Later reruns
  use the commit, image and dependencies the build started from. Slow claims must be slow three times out of three.
- **Records.** `runs/<id>/lens-sessions/` holds one file per attempt, named by its key and
  digest, and `runs/<id>/lens-proofs/` the reruns. The judge's session is an artifact. A
  changed guide, rubric or patch stops a session counting without making it unreadable.
  Changed checks retire a build until it passes them again; its reviews then count again,
  since judges never saw the checks. Damaged files are reported and block new sessions.
- **No automatic retry.** A session that failed, timed out, was invalid or was answered by
  another model is listed, and repeated
  only when its key is named with `--only-keys` in a new plan. A changed guide or patch asks
  a new question with a new key, so an old failure stays listed but holds nothing back.
- **Price.** A session is priced from patch sizes, the number of builds and an assumed
  number of turns, or from earlier sessions if those cost more, and reserved at double.

**Limits of a proof.** A script written to deceive can still assemble the symptom from
pieces, or print it only when it finds the blamed code. The files and every rerun are
kept so a person can look. A bug that shows only sometimes can be recorded as not
reproduced. Performance is judged by time alone, and nobody checks that the claimed size
is realistic. Two judges who report the same problem count twice.

**Limits of a session.** The judge runs the builds' code in its own container, so a
hostile build could change the reply or read the short-lived sign-in there. It can't
reach anything but that provider, and can't change patches, checks or proofs. Lens
reviews are for builds you started yourself, not for code from strangers.

Quotas and run costs include judge sessions. The evaluator replaces the review-shaped
answer of a build question. `/api/questions/<id>` adds `builds`,
`/api/runs/<run>` sets `builds: true` when the run holds builds, and
`/api/runs/<run>/builds/<trial>` serves one build with its checks, patch, reviews and
reproductions.

## What counts

[Question selection](src/core/questions.ts) scans completed trials across runs,
including runs without a question tag. It applies case and variant selectors and
excludes a case when the current definition has the same ID but a different
[revision](src/core/identity.ts). The revision covers the prompt, workspace, source
and input packets alongside the ID. The rubric and answer key can change independently.

[Vote selection](src/core/votes.ts) checks the panel's exact judge (model including
effort, plus agent), answer key, judging prompt, process reference and original
labeled bundle with its artifact digests. Recorded tool use disqualifies a vote.
A judge's own model family never matters. A superseded grade stays on disk;
a missing eligible score stays missing. `evidence-check` explains exclusions.

A panel's `judges` are required: planning asks them, and work is complete when each
has voted. Votes from its `alsoCount` judges are read the same way, but they are never
planned, priced or missing. [Votes](src/core/votes.ts) owns both lists.

A question applies its criteria and minimum coverage to the selected evidence.
[Confidence](src/core/confidence.ts) takes the lower of coverage and stability
under resampling for each criterion, then the lowest across criteria. A stable
result can still reflect unrepresentative cases or biased judges.

For pairwise quality questions, [the explanation](src/core/quality.ts) uses
the selected votes, including those on incomplete pairs. Only pairs with every
required vote earn coverage. It reports uncapped case and repetition counts alongside the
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
