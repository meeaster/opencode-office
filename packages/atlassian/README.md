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

## Jira in Office Desktop

With [Desktop](../desktop/README.md) and TWG enabled, the Atlassian page uses the WSL service user's `twg login`. Set one Jira Cloud site and its Scrum board IDs in display order. `twg jira board query --type scrum --site https://example.atlassian.net` lists accessible boards; use the numeric IDs of the boards you work on. Access alone doesn't mean the board is yours.

```ts
yield* Office.Atlassian({
  jira: { site: "https://example.atlassian.net", boards: [17, 42] },
});
```

Run `office sync` and `office up --upgrade` after changing the selection or settings. The page works with `opencode_mcp: false` and `enable_skills: false`.

- **Active sprints** starts with your assignments. **Everyone** shows the whole sprint, including work assigned to teammates and unassigned issues. TWG lists each board's active sprints and reads the issues of those sprints. A sprint shared by boards can include work beyond a board's saved filter.
- **Backlog** reads each board's backlog in Jira order, including items with closed sprint history. It keeps issues assigned to you or created by you, even after reassignment. A reporter change doesn't change the creator.
- Choose a board or use **Ctrl F** to filter by key or summary. Counts cover the filtered list after pagination. An issue on multiple boards appears once under the first matching board. Select its other board to see that context.
- Open an issue for its description, parent, links and latest comments. Descriptions preserve Jira headings, lists, tables, quotes, code and inline formatting. HTTPS links open in Desktop when a page recognizes the destination, otherwise in your browser. Open attachments and the rest of very large descriptions in Jira. Recent activity shows up to four plain-text comments of 1,000 characters each. The issue key opens Jira in the browser. At smaller widths use **Back to issues** to return to the list.
- Optional [GitHub mappings](../github/README.md#jira-references) add matching pull requests and check summaries directly from GitHub. Open a PR for its inspector, select a key for a Jira preview, and use **Back** to return. GitHub's search and branch coverage is limited.

The authenticated, read-only Desktop API exposes `/api/atlassian/config`, `/active`, `/backlog` and `/issue?site=https%3A%2F%2Fexample.atlassian.net&key=APP-142` under the same package prefix. Anyone with the Desktop bearer can read issues visible to the TWG account on that site, including linked issues outside the selected boards. The service rechecks the account and keeps up to 32 successful snapshots in memory for one minute. **Refresh** reloads the current view and visible detail. If a read fails or takes over 52 seconds the page reports the failure rather than showing a partial count.

## Settings

| Setting | Default | Effect |
|---|---|---|
| `jira` | unset | Jira Cloud origin and ordered Scrum board IDs for Desktop. |
| `opencode_mcp` | `true` | Register `atlassian` with OpenCode. Set to `false` for CLI only. |
| `twg` | `true` | Install `twg`. Set to `false` for MCP only. |
| `enable_skills` | `true` | Offer the three OpenCode skills when `twg` is enabled. |
| `twg_version` | `"1.5.0"` | Select an exact CLI release listed in [releases.json](releases.json). |

Disabling a connection leaves its login in place. After `office sync`, `office up` removes a disabled CLI from the office's PATH. Removing the MCP entry requires a server restart.

The [mise task](mise.toml) downloads the standalone binary from `https://teamwork-graph.atlassian.com/cli/twg-<os>-<arch>-v<version>` for Linux or macOS on x64 or arm64. Office checks the release age and SHA-256 before activating it. To support a new release, record its publication time and platform digests from Atlassian's `SHA256SUMS-v<version>` in `releases.json`. Select that release with `twg_version`, then run `office sync` and `office up --upgrade`.
