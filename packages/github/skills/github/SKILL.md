---
name: github
description: Work with GitHub through GitHub's own MCP tools - repositories, code search, issues, pull requests, Actions and users - and check GitHub Actions workflows with actionlint and zizmor. Use when the user asks about or wants to change something on GitHub, or after writing or editing anything under .github/.
---

# GitHub

This office connects sessions to GitHub's own remote MCP server. "This office's GitHub" below says which ways it connects, if any. The `gh` CLI, when the machine has it, acts with the user's own login and broad scopes.

Prefer MCP over `gh` for GitHub operations. For ordinary source reads, use a local checkout that contains the requested revision.

## With the token

The tools are the `github` MCP server's, which acts as the account whose token the office keeps encrypted. When there are none, the office has no token yet, can't decrypt it on this machine, or GitHub refused it. To provide or replace the token, the user creates a fine-grained token at https://github.com/settings/personal-access-tokens (read-only permissions if the office should only read) and, in their own terminal from the office, runs `office secrets set github GITHUB_TOKEN` and pastes it at the hidden prompt. The tools arrive within seconds. Don't run that command for them, and never ask the user to paste the token into the conversation.

## Through Executor

The tools are the `github` Executor app's: find them with office-executor's `search` (namespace `github`); `mcp` holds GitHub's MCP tools and `api` the rest of the REST API. Tools that change anything ask the user for approval first; show them the approval link. Without a connected GitHub account the app has no tools: request a connection link for its `github` requirement, as the Executor app's `code-mode` skill describes.

## Workflows

After writing or editing anything under `.github/` (workflows, composite actions, dependabot), run from the repository's root:

- `actionlint`: syntax, expressions, action inputs, and the shell in `run:` scripts (through shellcheck).
- `zizmor --offline .`: security: template injection, unpinned actions, excessive permissions, credential leaks. Keep `--offline`: this office runs zizmor without a GitHub token, so its online audits are skipped, and without the flag zizmor would use a `GH_TOKEN` or `GITHUB_TOKEN` it finds in the environment. `--fix` edits files in place: show the user the diff.

Both read the repository's own configuration (`.github/actionlint.yaml`, `.github/zizmor.yml`); respect it rather than overriding it on the command line.

## Running workflows locally (act)

`act -l` (list jobs) and `act -n` (dry run) are fine to run. A real `act` run executes the workflow's code in Docker with whatever secrets you pass: ask the user first, and never pass real tokens unasked. It is not a GitHub replica: there is no OIDC, and permissions and environments are ignored. The runner image is the repository's choice (`.actrc`, `-P`).
