---
name: doop
description: Design on the office's own Doop canvas with Doop's MCP tools. Use when the user asks to design, mock up, wireframe or prototype screens or a site, or mentions Doop, a canvas, a frame or a design comment.
---

# Doop

This office runs its own [Doop](https://github.com/kgoedecke/doop), a design canvas that humans and agents edit together live. Sessions that the office connects to it use Doop's own MCP tools, acting as the person whose Doop account connects them: their canvases, their access, edits shown under the `agent_name` you choose. "This office's Doop" below says which ways this office connects, if any.

## Using it

- Call `get_guide({ topic: "doop-instructions" })` before any other Doop tool, and again if the conversation may have lost it. The server's own instructions and that guide say how to work on a canvas; follow them rather than anything remembered from elsewhere.
- When you give the user a link to a canvas or frame, use the address in "This office's Doop" below: it is the one their browser opens. Links the tools return already use it.
- Doop's own agent, image generation and model features need a model key the user connects in Doop's settings. Your edits over MCP don't.

## With the agent key

The tools are the `doop` MCP server's. When there are none, the office has no agent key yet, can't decrypt it on this machine, or the key no longer works; "This office's Doop" below says which of the first two it is. To provide or replace the key, tell the user to do this once; the tools arrive within seconds of storing it:

1. Open Doop at the address below and sign up, or sign in if they already have an account.
2. Under **Settings → Agent keys**, create a key named after the office.
3. In their own terminal, from the office, run `office secrets set design DOOP_AGENT_KEY` and paste the key at its hidden prompt. Commit the encrypted `design.enc.json` in the directory configured by `office.secretStore.directory` (default `secrets/provided`).

Don't run that command for them, and never ask the user to paste the key into the conversation.

## Through Executor

The tools are the `doop` Executor app's: find them with office-executor's `search` (namespace `doop`) and call them through `call` or `execute`, with the same names and inputs as Doop's MCP tools. Tools that delete or overwrite work ask the user for approval first; show them the approval link.

The app uses one Doop account for the whole office. Without it the app exposes no tools. Then request a connection link for the app's `doop` requirement, as the Executor app's `code-mode` skill describes for an app's own account, and give the user the link with these steps. `office apps deploy` also prints a link while the account is missing.

1. Open Doop at the address below in the browser they'll use for the link, and sign in (or sign up). Do this first: Doop's sign-in page doesn't return to a sign-in that Executor started.
2. Open the link, signed in to Executor, and choose a sign-in method:
   - **Sign in with Doop**, offered unless the office turned it off: Doop authorizes at once and Executor saves the account.
   - **Agent key**: create one in Doop under **Settings → Agent keys** and enter it in Executor's form.
3. If they started signed out and Doop left them on its sign-in page or canvases after signing in, they open the same link again and choose **Sign in with Doop** again; a new link from you works too.

Never ask the user to paste a key into the conversation.
