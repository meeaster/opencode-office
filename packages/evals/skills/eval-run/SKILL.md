---
name: eval-run
description: Pre-register an evaluation question, design a fair model, agent or environment comparison, run or resume an office-eval suite, grade blind outputs and interpret reports.
---

Read `evals/README.md` and `office-eval --help` for local formats and flags.

1. Before looking at results, pre-register the question, selectors, trusted
   panel, settle criteria and budget in `evals/questions/<id>.md`. Check
   `office-eval questions ID` for gaps. Keep the bar fixed; a revised decision
   needs its own ID. Tag matching runs with `--question ID`. Hold prompts, pinned inputs,
   tool access, timeouts and effort constant except for the factor under study.
   Use multiple repetitions and independent cases. Prefer hidden checks for
   verifiable behavior. Review commands and packet provenance before execution.
2. Validate the suite with the chosen variants and panel. Dry-run the matrix,
   check its size and confirm that requested model use and cost are authorized.
   Keep concurrency low when resource contention would bias the comparison.
3. Run the matrix and retain the printed run ID. Resume interrupted work with
   the same inputs. On quota exhaustion (exit 3), stop and report the provider,
   model and skipped work. Wait for the owner before resuming or regrading.
   Never retry automatically, substitute models or fall back to paid APIs.
   Account for timeouts, failed trials and missing checks.
4. Grade completed outputs using a recorded seed and judges from different
   families. The draw and judge model including effort determine the shuffle.
   Check `answerKeyVersion`, `promptVersion` and `unblind` before comparing votes.
   Check the independent process reference and note self-grading,
   identity clues and judge disagreement. Avoid adding duplicate votes.
5. Report per-case and overall results, repetition spread, check pass counts,
   wall time and reported versus estimated costs. Call out partial data,
   confounders and ties. Use JSON to inspect individual records. Promote a
   reviewed snapshot only when requested.
For incremental evidence, preview `office-eval run --question ID[,ID] --budget USD --dry-run`.
Review paired arms and repriced estimates before authorization. Execution
already grades the new trials. The cap relies on estimates until each call returns.
