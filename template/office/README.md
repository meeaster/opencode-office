# __OFFICE__ office

Review `office.ts` and the Git source of `@office/core` in `package.json`. The starter
tracks `main`; replace it with a full commit SHA if you want a fixed revision.
Ensure Git can fetch the sources noninteractively before setup. Review the server address and the packages before running any project code.

From this directory:

1. For a **new office**, run `office install --resolve --office .`. Inspect and commit
   `pnpm-lock.yaml`. For a **clone**, run `office install --office .` to restore that lock.
2. Run `office typecheck` to check the office and local plugins separately.
3. For a new office, run `office pin` and review and commit `office.lock`. This works without mise.
4. If the pinned mise is available, inspect the selection with `office plan` before
   running `office setup`. Otherwise use `office setup --install-deps` to install
   verified mise and missing prerequisites, then run `office plan`.
5. Run `office check` to verify the host.

Edit `office.ts` to select packages and configure them. Put helpers under `config/`
and local packages under `packages/`. Run `office install --resolve` after changing
dependencies. Review the lock. For a floating core ref, use `office packages update @office/core` to advance it; `office update` changes the launcher.
After source edits run `office typecheck`, `office plan` and `office sync`.
If you add tracked standalone skills, run `office skills update` before sync and review `skills.lock`.
Use `office up` to start services and apply schedule changes.

OpenCode's native config is in `.opencode/opencode.jsonc`. To let Executor start
sessions on the managed server, set `executor_app: true` alongside `server` in
`Standard`'s `opencode` settings and keep `Office.Executor()` selected.
The optional root `compose.yaml` merges after package services, so it can
override `executor` in the same project. Keep its image pin in the package.
Create `executor-apps/<slug>/` for an app you maintain yourself.
Keep age private keys and runtime credentials outside the repository.
For secrets commit only encrypted records and public recipients. Track seed history in
`.office/seeds/`. Leave managed copies in `.office/packages/` to `office sync`.
