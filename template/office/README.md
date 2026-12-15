# __OFFICE__ office

This office starts with no packages. Review the Git ref for `@office/core` in
`package.json` before installation: it tracks main unless you pin a commit.
Run `office install --resolve --office .`, review and commit `pnpm-lock.yaml`,
then run `office typecheck`, `office plan` and `office sync`. For a clone,
restore the reviewed lock with `office install --office .`.

To opt into the AI preset, replace `Effect.void` in `office.ts` with
`Effect.gen(function* () { yield* Office.Standard(); })`. Select and configure
additional packages in that generator. The previous starter configured
`opencode.server` on Standard and also selected five packages; to opt into them,
yield `Office.Executor()`, `Office.Knowledge()`, `Office.Browser()`,
`Office.CommitHooks()` and `Office.SecretScanning()`.

Run `office pin` and review the runtime
pins before setup. Use `office setup` for onboarding and `office up` to start
selected services. Keep private keys and runtime credentials outside Git.
