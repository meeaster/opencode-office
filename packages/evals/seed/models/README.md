# Optional audit notes

The Models API derives profiles from recorded evidence. These notes are for human review only.

Use `evals/models/<provider>-<model>-<effort>.md`. Replace `/` and `#` with `-` in
the filename, keeping effort variants separate. Check the exact model ID in
the heading before updating an existing profile. Use `office-eval audit --format json`
for the evidence. Copy the template below and replace each prompt.

## `<provider>/<model>#<effort>`

### As Subject

For each experiment: tasks, environments, trials, check pass rate, mean judge score,
mean wall time, tokens including cache, and limitations. Cite runs beside claims.

### As Judge

Votes, mean score, leniency versus peers, peer MAE, drift on repeated grades,
and family comparison with sample sizes. Record gaps in coverage.

### Confidence & Run Citations

List exact run IDs and confidence separately for each role. Count trials as
subject and votes as judge. Use `directional` below 5 observations or 2 runs;
`established` requires at least 15 observations across at least 3 runs;
otherwise use `emerging`. Mark an absent role as unobserved.

### Anti-Overfitting Rules

Preserve counterexamples. Require two runs or multiple cases for recommendations
unless a structural bug is reproducible. Regrades share the same output.
During an owner-requested audit, apply supported evaluation improvements that
preserve evidence. Log the rationale and recheck the benefit. Defer changes
that retire evidence until safeguards and independent held-out tests establish
a real gain. Obtain separate authorization for spending or workflow changes.
