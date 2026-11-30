---
name: github
description: Work with GitHub through GitHub's own MCP tools - repositories, code search, issues, pull requests, Actions and users. Use when the user asks about or wants to change something on GitHub.
---

# GitHub

This office connects sessions to GitHub's own remote MCP server. "This office's GitHub" below says which ways it connects, if any. The `gh` CLI, when the machine has it, acts with the user's own login and broad scopes; prefer these tools.

## With the token

The tools are the `github` MCP server's, which acts as the account whose token the office keeps encrypted. When there are none, the office has no token yet, can't decrypt it on this machine, or GitHub refused it. To provide or replace the token, the user creates a fine-grained token at https://github.com/settings/personal-access-tokens (read-only permissions if the office should only read) and, in their own terminal from the office, runs `office secrets set github GITHUB_TOKEN` and pastes it at the hidden prompt. The tools arrive within seconds. Don't run that command for them, and never ask the user to paste the token into the conversation.

## Through Executor

The tools are the `github` Executor app's: find them with office-executor's `search` (namespace `github`); `mcp` holds GitHub's MCP tools and `api` the rest of the REST API. Tools that change anything ask the user for approval first; show them the approval link. Without a connected GitHub account the app has no tools: request a connection link for its `github` requirement, as the Executor app's `code-mode` skill describes.
