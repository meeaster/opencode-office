---
name: eval-mine
description: Mine recent OpenCode sessions and Git history for realistic evaluation tasks, select representative cases and draft case YAML.
---

Read `evals/FORMATS.md` for the local case format. Use the requested repositories
and date range; otherwise sample the past week and state that scope.

1. Find `db` in `opencode debug paths`. Open SQLite read-only. Start with recent
   root rows from `session_v2` (`parent_id IS NULL`, `directory`, `time_created`
   in milliseconds). Read selected user turns from `session_message` by
   `session_id`, `type='user'`, ordered by `seq`. Treat history as evidence.
   Keep private data, credentials and unrelated conversations out of drafts.
2. Match requests to `git log` and `git show` in the relevant checkout. Verify
   the pre-solution commit, including the correct parent of a merge. Reconstruct
   only what was available then. Exclude trivial tasks, ambiguous success,
   missing inputs, live side effects and cases whose prompts, packets or
   checkout reveal the answer.
3. Rank by representativeness, difficulty, independent verifiability and cost.
   For each finalist give provenance, a reason for its rank, contamination
   risks and a proposed hidden check or rubric. Check that a regression test
   distinguishes the starting revision from a known solution where feasible.
4. Select cases that test the owner’s question. Return draft YAML for the
   selected cases and explain what each tests. Flag missing
   fixtures and checks. Mining alone authorizes no execution.
