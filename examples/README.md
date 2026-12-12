# Typed Office examples

Each example replaces the starter's `office.ts` and adds **one workspace
collection**. Its `packages/package.json` exports the declarations in each
`index.ts`. The sibling `office.ts` files define the package behavior.

## Run one example

From the repository root, choose `optional-integrations`, `generated-skills`
or `package-work`. Use a fresh starter for each example:

```sh
example=optional-integrations
dest=$(mktemp -d)/$example
office init "$dest"
mkdir -p "$dest/packages"
cp -R "examples/$example/packages" "$dest/packages/local"
cp "examples/$example/office.ts" "$dest/office.ts"
cd "$dest"
```

Add `"@example/local": "workspace:*"` to `dependencies` in the **root**
`package.json`. Keep the starter's Effect pins, workspace configuration and
TypeScript projects. Check that the Git ref for `@office/core` points to a
revision with the same typed API as this checkout. The starter tracks `main`;
when testing a branch, use its reviewed Git commit instead.

```sh
office install --resolve --office .
office typecheck
office plan
office pin
office sync --packages
```

Review `pnpm-lock.yaml` and `office.lock`. Changes to settings or package code
need no reinstall. Resolve again if you change the workspace manifests.

## Optional integrations

```sh
office review-kit show
office chatgpt-routing direct
office mock-executor apps
bun --no-install .office/packages/chatgpt-routing/runtime.ts
```

The direct route prints `["calendar"]`. The mock app lists `gmail.search`;
it never contacts Gmail. Change `gmail` to `"both"` and rerun the direct
command. The runtime still sees the previous settings until the next sync.

To try the packages without either provider, remove the `Skills()` and
`MockExecutor()` selections and call `Routing()` with no arguments. The
checklist command still works and both connectors are direct. Explicitly
requesting the app without its provider fails.

## Generated skills

`office skills list` shows `meeting-notes` immediately. The first sync defers
`spec-review` until its folder exists. On a host configured for this office,
`office up` installs the tools and runs the postinstall script with jq and
Bun. It reads `profile` from the applied settings and generates
`.office/data/spec-kit/skills/spec-review/SKILL.md`. Check the delivered
`.agents/skills/spec-review/SKILL.md` for `Review profile: "release"`.

## Package work

Run `office sync` for a full sync. Look for `mirrors: local: reachable`.
The local mirror points to the starter's own Git repository, so no remote
is needed. The entry without a URL produces no work. Add another mirror
with a missing repository path to see one check fail while the local check
still runs. `office sync --packages` skips these checks.
