# Agent delivery

In the template's `office.nix`, add this alongside `office.name`:

```nix
office.toolsLock = ./tools.lock.json;
office.opencode = { enable = true; integration.enable = true; };
office.office.enable = true;
office.skills.enable = true;
office.workflows.enable = true;
office.knowledge.enable = true;
office.fanout.enable = true;
office.scratch.enable = true;
office.worktrees.enable = true;
```

Follow [the frozen build and switch instructions](README.md). Run `office check` and `office-skills list`. Start `opencode` in the workspace. For a managed server use `office status` and `office check --wait`. A switch alone need not change a running server. Upgrade from outside the target server.

By default the CLI and server use `OPENCODE_CONFIG_DIR` and the approved server unit pins its generated configuration. Set `office.opencode.projectConfig = true;` for three layers, in increasing priority:

1. OpenCode reads the normal global directory (`~/.config/opencode` by default). For a managed server, [prepare its private service configuration](lifecycle.md#service-ownership).
2. Both launchers set `OPENCODE_CONFIG` to `${office.stateDir}/opencode-config/opencode.json`. Home Manager atomically replaces this link after materializing plugins. The generation roots the JSON and its skill directory. Changes to plugins, MCP servers and instructions leave the unit unchanged. OpenCode watches the containing directory and reloads in place.
3. The owner can track `.opencode/opencode.jsonc` in Git. Project settings override matching model, provider and agent fields. Plugins accumulate and distinct `mcp.servers` coexist. Readiness checks the workspace `.opencode` directory and expected contributions.

When adopting this mode, remove consumer `home.file` declarations for `.opencode/opencode.json` and `.opencode/skills` and any MCP wrapping filter. Use `office.opencode.settings.mcp.servers` for additional servers. OpenCode reads portable skills from the generated `skills` array. The optional standalone `.agents/skills` links are independent.

The server searches generation tools and the Home Manager profile before falling back to `/usr/bin:/bin` for host commands such as `systemctl` and WSL’s `wslpath`. The Linux launcher prepends the Nix GCC runtime directory to `LD_LIBRARY_PATH` so Bun's extracted watcher can load its C++ libraries. Child processes inherit this search path.

## Choose consumers

Modules contribute a public directory containing `SKILL.md` via `office.agent.skills.<id>.source`, text via `office.agent.instructions.<key>` and argv via `office.agent.mcp.<id>.command`. Put public variables in `environment`, secret **names** in `secretEnv`. Each enabled consumer gets these independently. `office.agent.plugins."<full-id>".opencode.source` takes an already runnable plugin; its `options` are public. OpenCode plugin hooks, skills and tools run only there.

| Enable | Use |
|---|---|
| `office.opencode.enable` | `opencode` selects the generated config. `office.opencode.integration.enable` adds Explore, authoring and session skills and the `ignore_claude_synced_skills` / `ignore_skill_folders` filters. Native overrides go in `office.opencode.settings`; replacing generated arrays such as `plugins` can prevent readiness. |
| `office.claude.enable` | `office-claude` calls the selected `claude` with a separate config directory, plugin, instructions and MCP. Inside the office it appends the session hook and supplies instruction discovery settings unless you passed `--settings`. Native `claude` stays available. |
| `office.codex.enable` | `office-codex` sets `CODEX_HOME` under `~/.local/share/office/<name>/codex` with managed config, skills and AGENTS.md. Native `codex` is also installed. Reviewed nixpkgs updates replace the installer and update timer. |

### Provision Claude Code

```nix
office.claude = {
  enable = true;
  provision = true;
  acceptLicense = true; # only after reviewing Anthropic’s unfree terms
};
```

The Linux x64 generation provides `claude` and `office-claude`. Both disable
self-update and refuse installer, update and plugin commands even after `--`.
OpenCode receives the guarded store path in `OPENCODE_CLAUDE_PATH`.
With `provision = false` (default), supply your own already installed `claude`
on PATH; `office-claude` still applies the guard. A native owner command
outside that wrapper is outside Office. Authenticate separately.

The locked nixpkgs `claude-code` 2.1.331 repackages a vendor binary without
an available signed substitute or an Office age authority for its URL.
Admission rejects that vendor fetch. Provisioning defaults to the screened
upstream Linux npm archive. Set `office.toolsLock = ./tools.lock.json;`.
Use a trusted screening-enabled controller to [generate and admit](updates.md)
the native archive without the JS installer. `agent-claude` checks version, consent and recorder
arguments; `update-input` stages that package via an aged fixture input.
The Claude update test covers only the move from absent to provisioned. It does not test an upgrade between two Claude versions.

### Standalone skills

`office.skills.enable` also links selected skills into `<workspace>/.agents/skills` even without OpenCode. Track public local skills in the configuration Git repo. To pin external skills declare a reviewed input in `flake.nix`, e.g. `inputs.guides = { url = "git+file:///absolute/path/to/guides"; flake = false; };`. Pass `inputs` to `mkOffice` and accept it in your module:

```nix
{ inputs, ... }: {
  office.skills = {
    enable = true;
    sources = {
      local.source = ./skills/local;
      review.source = inputs.guides.outPath + "/skills/review";
      optional = { source = ./skills/optional; enable = false; };
    };
  };
}
```

Use the actual skill ID as the key. `office-skills list` replaces `office skills list`; `office-skills check` and `office check` detect drift. `nix flake update guides`, review, commit `flake.lock` and switch replaces `skills update` and sync. Check release age and provenance separately: Nix input downloads bypass Socket Firewall. Switching repairs missing links. An owner replacement conflicts while selected and survives withdrawal. Disable or remove an offer to withdraw. A native runtime may discover other skills elsewhere. Visibility is not permission.

## OpenCode plugin authors

```nix
office.opencode.bundles.notes = {
  origin = "local";
  source = ./notes; # plugin/index.ts, skills/, templates/
  settings = { format = "short"; };
  assets = [ "skills" "templates" ];
};
```

The key is the package name for `readAppliedSettings` and `packageFolderOf`. `id` defaults to that name and must match the original exported ID. The server receives `office.core.<id>` for `origin = "core"` (default, code from the collection), `office.<office-name>.<id>` for `local`, and the unchanged ID for `external`. Keep these stable for plugin storage. Public assets default to `skills` when present. For core plugins, `source` selects assets, not replacement code.

Each bundle gets its own package and the collection's `sdk/`. Check the target of an `@office/core` export before importing it: other packages under `packages/` are absent from the build. The `design` and `github` core bundles patch `@office/core/secrets/applied` to use the configured SOPS executable and age identity.

Bun builds offline without macros or environment inlining. The collection's dependencies are local modules, built-ins and the host's `effect` and `@opencode/plugin` externals; the build checks both pins against `pnpm-lock.yaml`. Additional dependencies for local or external packages go in `dependencies` as an already resolved node_modules tree (without @office/core); any fetch needs its own pin, hash, age and screening evidence.

Before activating, ignore `/office.local.json`, `/.office/` and `/.agents/skills/` in the **workspace**, outside the configuration flake. Nix values, input trees and generated configs are readable in the store. An optional `office.local.json` (mode 600) maps bundle names to private **non-secret** settings, e.g. `{"notes":{"format":"long"}}`. Objects merge recursively; arrays and scalars replace. Increment `office.opencode.overlayRevision` on each private edit. Reusing a generation with different bytes fails. Keep the matching overlay separately for rollback. Activation refuses unowned snapshots.

For `office settings get` read the bundle entry in `<workspace>/.office/runtime/settings.json` (current, private). `~/.local/share/office/current.json` names the activated `applied` directory under `<stateDir>/applied/<generation>`. The bound reader sees only that plugin's retained settings and linked assets.

Each retained Home Manager generation roots its public plugin plan, bundles and assets through activation and plugin checks. By default the [approved server configuration](lifecycle.md#contributing-to-the-lifecycle) also keeps them rooted across generation expiry. With `projectConfig = true`, keep the corresponding Home Manager generation while a server still uses its assets. Private `applied/` directories are not collected automatically. Withdraw by disabling the contributor and switching, then upgrading any held service. This does not erase storage.

`office.opencode.desktopPlugins.<name>` takes a Rune plugin directory (`plugin.toml`, `init.js`, optional `icons/`) with ID `office-<name>`. Home Manager copies these folders into `$XDG_DATA_HOME/rune-opencode.stable/plugins/` (default `~/.local/share/rune-opencode.stable/plugins/`). With `office.windows.enable = true;` under WSL it also reads `%APPDATA%` through Windows PowerShell and copies to `%APPDATA%\rune-opencode.stable\plugins\`. If interop is unavailable, set `office.windows.appData` to the mounted directory, e.g. `/mnt/c/Users/Example/AppData/Roaming`. Missing Windows mounts are skipped.

Reactivate the profile to retry. [Windows client installation](windows.md#windows-profile-delivery) is separate. Office replaces or removes only folders marked `.office-owner` for this office. Move any conflicting manual copy aside first. Review capability requests in Rune after installation and updates. `office.warming.desktopPlugin` defaults to `office.warming.enable`; select it independently for a remote warming server.

## Module switches

- `office.office.enable`: workspace prompt, Office skills, compact tool and `office-instructions [folder]` (formerly `office instructions`). Select shared tools separately. Tool upgrades are reviewed lock changes.
- `office.workflows.enable`: live `workflows/<id>/skill/SKILL.md` and `workflows/_shared/<name>/SKILL.md`. Use `office-workflows-check` for layout and frontmatter warnings, `workflow_search` for metadata, `workflow_inspect` for permission-checked review and `skill` only for explicit runs. Loading asks by default. Workflow tool code is trusted and imported on discovery. Never expose the workflow directory as standalone skills.
- `office.knowledge.enable`: editable knowledge seed, prompt index, knowledge-base skill and checker. For daily reviews set `office.knowledge.maintenance.enabled`, `models.{coordinator,investigator,writer}` (`provider/model`), optional `directories`, `schedule` and `timezone`. To retire a schedule, first disable maintenance and reload with the plugin still enabled.
- `office.fanout.enable`: fanout skill and Code Mode agents. `office.warming.enable`: warming server and desktop plugins. Select e.g. `office.warming.models."provider/model" = {};`; defaults are `cacheTTL = "5m"` and `window = "30m"`.
- `office.scratch.enable`: scratch guidance, no deletion. `office.worktrees.enable`: OpenCode worktree directory, guidance and read-only `office-worktrees` diagnostics. Review warnings before removing a checkout.
- `office.artifact-share = { enable = true; url = "https://example.org/reports"; };`: `share-artifact` skill, a keyed publishing rule on the first prompt of each OpenCode session, editable artifacts and Pages workflow seeds. `artifacts/AGENTS.md` is optional and no longer seeded. `office-artifacts --settings`, `office-artifacts <output>` and `office-artifacts --prepare` replace the settings command and direct renderer invocation. Review the public snapshot and workflow before publishing. Preparation refuses to overwrite a snapshot.

- `office.evals.enable`: requires `office.opencode.enable`. Installs `office-eval`, editable `evals/` examples and the `eval-mine`, `eval-run` and `eval-audit` skills. Starts no jobs. Begin with `evals/README.md` and `office-eval --help`. Review inputs: even minimal agents and checks have your filesystem and network privileges. Preview the exact candidates and budget before approving any model calls. See [evals-web](services.md#evals-viewer) for the optional service.

`office.evals.defaultTimeoutSeconds` defaults to 600. Set `office.evals.subscriptionProviders = [ "example-plan" ];` to classify additional providers as subscription usage (API-equivalent cost). `office.evals.reserve.example-plan = "daily";` selects a usage ceiling on supported windows. `none` allows use up to provider quota. Both options default to empty collections. Only providers with usage telemetry can enforce window limits. IDs use lowercase letters, digits and hyphens. The CLI and held service use the same wrapper: Nix replaces inherited `OFFICE_EVALS_SUBSCRIPTION_PROVIDERS` and `OFFICE_EVALS_RESERVE_*`. Review held upgrades after changes.

## Not verified here

- Real Claude: from the workspace run `office-claude`, inspect `/mcp` and the skill menu, and check session guidance. Codex: run `office-codex` and inspect `/skills` and `/mcp`. No authenticated model calls were made.
- Desktop: open Rune on Linux or Windows, approve the plugin, connect and toggle warming on a test session. Check each platform separately. Provider pings and scheduled model reviews require an authorized test account; inspect the daily automation after `office up --upgrade`.
- GitHub Pages: after reviewing the prepared snapshot and pinned actions, run `gh workflow run publish-artifacts.yml` only in an authorized test repository. Local preview does not test deployment.
- Rehearse rollback with the matching private overlay and retained approved service on a disposable user. Home Manager rollback does not restore external systems.

Without OpenCode, enabled optional modules warn about their undelivered plugins. Knowledge and Artifact Share still supply seeds and standalone skills; Scratch supplies prompt instructions; worktree and workflow diagnostics, artifact rendering and service settings remain usable. Workflow execution, Fanout, warming, OpenCode integration and knowledge maintenance need OpenCode. Maintenance shares the catalog Python with other consumers.

`office.opencode.bundles.<name>.patch` is a trusted shell fragment executed in the writable build copy, after unpacking local or external sources into `extra/` and before bundling. A module can supply `office.opencode.corePatches.<name>` for an in-tree plugin (under `packages/<name>`), including when selected directly. Use `substituteInPlace --replace-fail` so drift stops the build.
