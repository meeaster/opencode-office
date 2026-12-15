# fanout

Lets an OpenCode session fan work out to many subagents from one Code Mode script and get one compact result back, so the session wakes once per batch instead of once per worker.

In `office.ts`, add `import { Fanout } from "@office/core/fanout"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Fanout();
```

Run `office sync`; `office up --upgrade` from an outside terminal then restarts the managed server with the flag. It has no settings.

## What it does

- **Turns on OpenCode's `codemode_agents` flag.** It sets `experimental.codemode_agents: true` with `opencode.config.add`, so the managed server gives `execute` scripts the `agent()`, `agent.start()` and `llm()` globals, and OpenCode registers its own `codemode-agents` skill with their API.
- **Registers the `fanout` skill.** Its OpenCode plugin registers the skill from the installed package's `SKILL.md`, the office's pattern for a batch: worker prompts that point to brief files, full replies written to `runs/<batch>/`, one schema per role so the script returns a small summary, parallel and ordered steps, a fresh worker for one that failed, models per role, and when one session is cheaper than a batch. When `SKILL.md` can't be read, the plugin keeps the last skill it read and logs the error to OpenCode's log.

Both reach OpenCode only. Claude Code and Codex don't see the skill.

## When the flag doesn't apply

- **The office's own `experimental` block wins.** OpenCode reads `experimental` whole from the highest-priority config that sets it, and the managed server's package config ranks above the office's `.opencode/opencode.jsonc`. So when that file sets `experimental` without `codemode_agents`, the package's flag is left out rather than replacing the owner's block, and `office check` warns: add `codemode_agents: true` to the block. One that already sets it to `true` gets no warning.
- **A global `experimental` block loses.** The package's config also ranks above `~/.config/opencode/opencode.json`, so with this package the managed server reads `experimental` from the package's block, not a global one. Move flags you set globally into the office's own `.opencode/opencode.jsonc`.
- **Only the managed server gets it.** An office without a configured `opencode.server` has no server to receive package config. Start another server with `OPENCODE_FLAGS=codemode_agents`, or set the flag in its config.

Inside `execute`, an undefined `agent` means the flag is off for that server; the skill tells the session to say so.