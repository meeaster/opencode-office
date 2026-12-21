# One offline code review

This developer fixture exercises **real Office and OpenCode with scripted replies**.
It checks collection and replay, including a background subagent. It tells us
nothing about review quality, model speed, prices or the value of a skill.
The synthetic usage counters have no price. The fixture makes no billable requests.

The example uses Linux x86-64, local Docker, GNU tar, Bun and an admitted Nix
cache containing the locked inputs. Use a disposable directory outside an
office library. Use only the reviewed fixture image and generated inputs.
Never supply credentials, personal folders, real tasks or untrusted code.
The tools and the fixture server share a UID in each container. This is
suitable for this fixed example only.

## Prepare the image

From the repository root in Bash, inspect `consumer.nix`, `tools.lock.json`
and the pinned local Office revision first. This is a standalone consumer,
with no activation or change to your Office. It uses the cloud bot profile,
the Office OCI entrypoint and a single-layer archive assembled from the Nix
closure. It uses full cached locales and includes Bun and Git. This exercise
doesn't test the stock layered archive builder.

```bash
set -euo pipefail
fixture=$PWD/packages/evals/fixture
work=$(mktemp -d) # use a filesystem with several GB free
name=eval$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
tag=office-$name:office
args=(--offline build --no-link --print-out-paths -f "$fixture/consumer.nix"
      --argstr repo "$PWD" --argstr name "$name" image)
nix "${args[@]}" --dry-run
```

Stop for review. Continue only if the plan needs local generated derivations
alone. Missing sources or packages require separate admission. No pulls.

```bash
stream=$(nix "${args[@]}")
test -z "$(docker image ls -q "$tag")"
TMPDIR="$work" "$stream" | docker load
image=$(docker image inspect "$tag" --format '{{.Id}}')
cleanup() {
  if [[ $(docker image inspect "$tag" --format '{{.Id}}') == "$image" ]]; then
    docker image rm "$tag"
  fi
}
trap cleanup EXIT
review() {
  env -i HOME="$work" PATH="$PATH" bun --no-install --no-env-file "$fixture/review.ts" "$@"
}
review run "$work/capture" "$image"
cleanup
trap - EXIT
review replay "$work/capture"
env -i HOME="$work" PATH="$PATH" TMPDIR="$work" SIMULATED_REVIEW="$work/capture" \
  bun --no-install --no-env-file --config=/dev/null test ./packages/evals/test/review.integration.ts
```

`run` refuses an existing destination. One image ID serves two reviews and
one blind judge in three fresh network-disabled containers. Each gets a new
anonymous volume. A transient password protects the local OpenCode API.
No host mounts, host listener, auth import, session database export or Docker
socket in the guest. Normal exits remove the containers and volumes; after
a hard kill inspect only resources from this invocation.

## Inspect the saved work

`inputs/` holds the pinned source and both full skill copies. Only the
companion `guide.txt` differs. The fixture refreshes `library/` before
grading. You can change it again and replay. Each review uses one frozen
copy at the same path, with no answer key. The check runs after review:
it passes when the incorrect fee is reproduced. Git status and the final
commit establish whether the checkout changed.

`task.json` includes the two questions, case, rubric, known bug, model
settings and planned cells. `basic.json`, `boundary.json` and `judge.json`
record the image ID, settings without secrets, inventory, actual tool and
session history, timings, simulated usage and charge status. `calls` holds
the loopback provider's request bodies and SSE responses without headers.
The first review request shows what was advertised. A successful skill call
and reads of the companion and source prove invocation and file access.
The script chooses its answer from those tool results. Effort is a configured
OpenCode variant, with no simulated reasoning behavior.

`judgment.json` stores the ordinary blinded prompt, packet binding, mapping
and parsed results. The judge gets no tools or skill copy. The fixture reuses
the ordinary prompt builder, parser and question rules. `complete.json`
checks for accidental changes. Replay verifies the current fixture definition,
inputs, sessions, tool results and grades, then rebuilds the report in memory.
Use the same checkout for replay. Missing or truncated required evidence fails
closed; an incomplete run isn't a report. Checksums do not authenticate a
capture. Keep the folder private. It is outside the `office-eval` run format;
no live run or grade command is involved.

With a [built viewer](../web/README.md) in a separate directory:

```bash
review serve "$work/capture" "$viewer"
```

Open the printed loopback URL. From **Questions**, choose the boundary
question, **Cases and source runs**, **Free shipping**, then a setup.
Check both links under **Used by**. The recall question selects only the
boundary copy. Expand **Saved work** rows for the task, roles, child and tools.
Open a grade for the reason or **Read review** for the actual scripted text.
The viewer receives summaries. Raw prompts, tool inputs, transcripts and
provider traffic stay in the capture. Stop with Ctrl-C.