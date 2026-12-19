---
name: eval-run
description: Design a fair model, agent or environment comparison, run or resume an office-eval suite, grade blind outputs and interpret reports.
---

Read `evals/README.md` and `office-eval --help` for local formats and flags.

1. State the decision, primary measure and budget. Hold prompts, pinned inputs,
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
   families. Check the independent process reference and note self-grading,
   identity clues and judge disagreement. Avoid adding duplicate votes.
5. Report per-case and overall results, repetition spread, check pass counts,
   wall time and reported versus estimated costs. Call out partial data,
   confounders and ties. Use JSON to inspect individual records. Promote a
   reviewed snapshot only when requested.