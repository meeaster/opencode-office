# Retirement ledger

## Deployment status • 2026-12-18

Personal Office is live on Nix-native **Generation 2**. Keep the recovery
path until restore has been verified and the owner approves retirement.
Before deleting legacy code, trace the current build inputs, port remaining
runtime consumers, rerun the affected scenarios and verify the rebuilt
collection in a separate consumer.

## Phase-one baseline • recorded here 2026-12-18

The checks, blockers, classifications and line counts below describe the
earlier inventory preserved from revision `1390abd5`. Recheck each gate
against the current tree before using it to justify removal.

### Isolated gates closed

- `services-engine-guest`: real rootless Docker and Compose in an offline guest; restore both volume archives into fresh volumes. A fixture waits for container health before the production probe.
- `update-manager`: real OpenCode 2.5.0 → 2.5.1, hold, restart and rollback. `update-admission` and `update-input` exercise the transactions with fixture observations. See `admission-cli` and its `policy-admit.json` for real approval evidence and refusals.
- `windows-desktop-api`: six Desktop adapters, authenticated API and event delivery with fixture providers.
- `lifecycle-reboot`: two kernel boots, persistent home, missed timer catch-up and retained approval with manually started user managers.
- [Acquisition](acquisition.md): cold package-manager receipts and independent Git ages. [Tools](tools.md): 35 required from the historical 37; `terminal-control` and `openwiki` intentionally removed.

Production admission requires [AWS CLI signature and age evidence](acquisition.md#aws-cli-zip) and still blocks six [ROCm pins](amd.md).
The [bootstrap](bootstrap.md) recorder and seed evaluation do not establish
a real installation, first activation or engine startup on the target host.

### Scope (historical phase-one counts)

From the repository root, sum `wc -l` over Git-tracked files (newline counts, including blanks and comments). For example `git ls-files -z nix/modules | xargs -0 wc -l`. The left side counts **all** edition files, separating tests and docs. For code comparisons use only `.nix`, `.ts`, `.mjs` and `.sh` outside tests on that side, versus all `.ts` in `src/`, `sdk/`, `packages/` excluding `test/`, `tests/`, `vendor/`, `*.test.ts` and `*.d.ts`. Count each legacy file once, using the first matching row below. Excludes legacy launch scripts, locks, guides, native UI, data and other languages. No projection of net deletions from these counts.

| New area | Lines |
| --- | ---: |
| `nix/modules/` including dependency locks | 8,271 |
| `nix/helper/` | 2,395 |
| `nix/pkgs/` + `nix/lib/` | 58 + 153 |
| `flake.nix` + `flake.lock` | 103 |
| `nix/presets/` + `nix/template/` | 37 + 22 |
| `nix/tests/` including fixtures | 2,930 |
| `docs/nix/` including this ledger + `nix/AGENTS.md` | 872 + 8 |
| **New code only** (subset of above) | **5,669** |

### Must be retained — runtime code reused in place

| Legacy paths | Lines | Why |
| --- | ---: | --- |
| `sdk/applied-settings.ts` | 360 | Applied reader, rebound in the build copy |
| `packages/*/plugin/**` | 5,285 | Bundle inputs including the guidance file replaced at build time |
| `packages/*/{skills,executor-app,bridge,gui}/**`, `packages/artifact-share/scripts/**` | 2,621 | App, skill, renderer and built artifact sources; keep rebuild inputs too |
| Support files listed below | 1,207 | Imports, adapters and Windows build |
| **Retain** | **9,473** | |

Support paths relative to `packages/`, all `.ts`: `baku/settings`, `browser/tool`, `chatgpt-apps/route`, `desktop/build-windows`, `executor/{connection,session,settings}`, `hex/settings`, `knowledge/settings`, `opencode/prices`, `references/{resolved,settings}`, `repos/settings`, `secrets/applied`, `tools/{applied,versions}`, `warming/duration`, `workflows/workflow`.

Keep their non-TS inputs too, including seeds, skills, maintenance scripts, Compose files, Rust app/page crates, bridge and panel distributions, package exports and host dependency pins (`package.json`, `pnpm-lock.yaml`, `test/plugin-host/package.json`). The bundler stages entire package and SDK trees. Staging is not proof of a runtime import. Remove type-only SDK references or rebind them before dropping their declarations.

### Replaceable after a named unrun check passes

Paths below exclude retained rows. A check includes porting missing behavior or obtaining an explicit decision to drop it; a fixture is insufficient.

| Legacy paths | Lines | Gate |
| --- | ---: | --- |
| `src/{project,launcher}/`, `src/features/{tools,mise-integration,setup,recovery}/`, `src/{runtime-policy,versions,tool,lock-schema}.ts` | 7,451 | Trusted bootstrap, full production discovery, interruption recovery and live denial/outage semantics |
| `src/features/compose/`, `src/commands/compose.ts` | 1,180 | Production cold-start timing, database recovery and provider image admissions |
| `packages/*/desktop/**`, `packages/{desktop,baku,hex,browser,agent-desktop,atlassian}/` | 3,960 | Real Windows/WSL Desktop pages and APIs, browser pairing, Agent Desktop, Hex capture, HIP render and Jira checks in [Windows](windows.md) |
| `packages/{executor,design,chatgpt-apps,github,aws,datadog,secrets}/` | 3,196 | Protected app deployment, link accounts, exercise provider credentials and rotation per [Services](services.md) |
| `packages/{opencode,claude,codex,systemd,cron,warming,knowledge,skills,fanout,workflows}/` | 10,097 | Physical WSL reboot and linger, native inspection/pairing, real Claude/Codex discovery and scheduled maintenance |
| `packages/{tools,shell,mise-integration,typescript-lint,secret-scanning,commit-hooks}/` | 596 | Screened tool inventory and project-local override rehearsal with approved versions on the target host |
| **Gated** | **26,480** | |

### Replaceable now on the Nix path

| Remaining paths | Lines | Replacement |
| --- | ---: | --- |
| `src/` remainder | 11,688 | Native evaluation, HM generation and activation, helper commands; see the [command map](README.md#command-map) for differences |
| `sdk/` remainder and `packages/{index,standard}.ts` | 1,264 + 122 | Native module options, imports, presets and derivations |
| `packages/{artifact-share,office,references,repos,scratch,seeds,worktrees}/` remainder | 2,240 | Workspace, seed and agent modules and helper commands |
| **Replaceable** | **15,314** | |

These categories account for **51,267** non-test TypeScript lines in the specified trees. The evidence is scoped to the scenarios in this branch; none of these totals measures feature parity.
