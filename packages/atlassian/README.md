# Atlassian

Add this after `Office.Standard()` in `office.ts`:

```ts
yield* Office.Atlassian();
```

This registers [Atlassian's remote MCP server](https://developer.atlassian.com/cloud/rovo-mcp/) with the managed OpenCode server and installs the [Teamwork Graph CLI](https://github.com/atlassian/twg-cli). Each uses its own OAuth login. Neither needs a token in `office.ts`.

Run `office sync` and `office up` to install the CLI. The MCP configuration takes effect when OpenCode restarts. If `office check` reports a pending restart, use `office setup` from a separate terminal to restart the managed server, or `office up --upgrade` to apply all pending upgrades.

## Sign in to Atlassian MCP

1. In OpenCode connected to the office's server, run `/mcps`, select `atlassian` and sign in. Choose the site and approve access in your browser. Your organization may need to allow Atlassian MCP.
2. If the browser cannot reach the local callback (for example, with WSL or SSH), paste the callback URL into OpenCode's sign-in prompt.
3. Check that `atlassian` shows as connected and ask a new session to read your Atlassian user information.

OpenCode manages the login on the server machine. Sessions using that server can use the connected account. The package sets `mcp.servers.atlassian` to a remote server at `https://mcp.atlassian.com/v2/mcp`. An entry in the office's own `.opencode/opencode.json(c)` takes precedence.

From a terminal authenticated to the managed server, use `opencode --server <URL> mcp auth atlassian`, `opencode --server <URL> mcp list` or `opencode --server <URL> mcp logout atlassian`. Without `--server`, the CLI may target a different OpenCode service.

## Sign in to TWG

Run these in your own terminal with the office environment loaded:

```sh
twg --version
twg login
twg whoami
twg doctor
```

Follow the browser prompt to choose a site. `twg` stores the login in your user account and reuses it for subsequent commands. Use `twg logout` to sign out. Use `twg login` rather than the interactive installer or `twg setup`, which can also configure skills and updates. Leave upgrades and removal of the executable to Office.

## OpenCode skills

With TWG enabled, `office sync` delivers the Atlassian plugin and `office up` extracts three skills from the installed CLI:

- `twg` for CLI usage and command discovery
- `twg-jira` for Jira issues, boards and sprints
- `twg-confluence` for Confluence pages, spaces and search

The plugin loads the skills and their local references from `.office/data/atlassian/skills/`. The installer runs with a temporary home so it doesn't change your TWG profile or install skills globally. OpenCode lists these skills independently of `twg skills list` and `Office.Skills()`. For example, ask OpenCode to find your open Jira issues or look up a Confluence page after `twg login`.

Office refreshes the files when it applies a new TWG release. To regenerate missing files, run `office tools postinstall atlassian --force`. To keep the CLI without the plugin, set `enable_skills: false` and run `office sync`.

## Settings

| Setting | Default | Effect |
|---|---|---|
| `opencode_mcp` | `true` | Register `atlassian` with OpenCode. Set to `false` for CLI only. |
| `twg` | `true` | Install `twg`. Set to `false` for MCP only. |
| `enable_skills` | `true` | Offer the three OpenCode skills when `twg` is enabled. |
| `twg_version` | `"1.5.0"` | Select an exact CLI release listed in [releases.json](releases.json). |

Disabling a connection leaves its login in place. After `office sync`, `office up` removes a disabled CLI from the office's PATH. Removing the MCP entry requires a server restart.

The [mise task](mise.toml) downloads the standalone binary from `https://teamwork-graph.atlassian.com/cli/twg-<os>-<arch>-v<version>` for Linux or macOS on x64 or arm64. Office checks the release age and SHA-256 before activating it. To support a new release, record its publication time and platform digests from Atlassian's `SHA256SUMS-v<version>` in `releases.json`. Select that release with `twg_version`, then run `office sync` and `office up --upgrade`.
