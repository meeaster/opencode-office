# Improving from runs

- Use the plugin's `runs/*.json` to compare steps, costs and compactions across similar
  runs. Check capture and pricing coverage first. Investigate repeated tool calls,
  oversized outputs or frequent automatic compactions before changing models.
- Read the journal across runs, not only the last entry. A departure that recurs, or one that cost a lot, is worth a change; one that happened once usually isn't.
- Turn it into one general line, preferably in Gotchas, rather than new steps or a special case for that run's data.
- Leave out what a capable agent would do anyway; the guidance above still holds.
- After the owner decides, mark each proposal in the journal `(accepted)` or `(declined)`, so later runs don't propose it again.
