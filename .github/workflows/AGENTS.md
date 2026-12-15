# Release workflows

Every push to `main` publishes a pre-release consumed by `office update`. Change the tag pattern, platform asset names, checksum manifest or target commit only in step with `src/commands/update.ts`. The launcher reads the release repository from `officeRepository` in the root manifest; keep the standalone shell installer’s bootstrap URL in sync. Pin actions by full commit SHA with the version in a comment, scope permissions per job, and check workflow changes with `actionlint` and `zizmor --min-severity high`.
