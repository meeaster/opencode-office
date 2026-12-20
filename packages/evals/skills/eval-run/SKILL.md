---
name: eval-run
description: Pre-register evaluation questions, compare models, efforts, skills or environments, collect an office-eval increment, resume work, grade blind outputs or interpret results.
---

1. Read `office-eval --help` for flags, `evals/FORMATS.md` for inputs and
   “Questions across runs” in `evals/README.md` for the decision rule.
   Before looking at results, register `evals/questions/ID.md`: selectors,
   trusted panel, minimum evidence, settle criteria and budget. Keep the bar
   fixed. Vary one factor; pin inputs, review commands and packet provenance,
   and check host access. Use independent cases, repetitions and hidden checks.
2. `office-eval validate EVAL --variants A,B --panel PANEL` checks inputs.
   Inspect `office-eval questions ID` for gaps. Preview a small increment:
   `office-eval run --question ID --budget USD --dry-run`. It selects missing
   comparisons and includes grading. Check paired arms, effort, coverage,
   resource limits and prices. Stop on unpriced work or an empty plan.
3. Show the owner the cases, exact candidate and judge IDs with effort,
   estimates, reservations, proposed dollar budget and printed plan ID. In-flight requests
   can exceed reservations. Only explicit owner approval for these candidates
   and this cap and plan ID authorizes execution. Never run a plan the owner did not approve. Replace `--dry-run` with `--plan APPROVED_ID`;
   retain every run ID. For resume or separate grading, deduct
   previous spend, preview with a budget and obtain approval again.
4. **Exit 6:** stop, show the diff and request fresh owner approval after a new preview. Never auto-accept a replacement ID.
   **Exit 3 (quota), 4 (budget) or 5 (reserve): stop and report** the reason,
   affected models, completed work, spend and gaps. Wait for the owner.
   Never raise the budget or bypass a reserve without explicit owner approval.
   Never run `release-quota` unless the owner asks. It requires interactive terminal confirmation.
   Never retry automatically, substitute a provider or fall back to a paid API.
5. Recheck `office-eval questions ID` and inspect `office-eval report RUN_ID
   --format json`. Compare check results, repetition spread, wall time and
   reported versus estimated costs. Flag failures, timeouts, gaps and ties.
   For grading, check answer key and prompt versions, process reference,
   seed and unblinding; flag identity clues, self-grading and disagreement.
   Promote snapshots only on request. Never run `office-eval decide` unless
   the owner explicitly asks and supplies the decision.
