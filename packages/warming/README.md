# warming

An `office` package: its OpenCode plugin keeps the prompt cache of idle main sessions warm on the models the office lists. Just before a session's cache would expire, it admits a short keep-alive message into the session, which runs an ordinary turn, so the next prompt within the window reads the cache instead of rebuilding it.

## Install

It is built into `office`. In `office.yaml`:

```yaml
packages:
  - name: warming
    settings:
      models:                      # only main sessions on these models are warmed
        amazon-bedrock/claude-opus: {}
        google-vertex/claude-sonnet-4-6: { window: 1h }
```

Run `office sync`. A settings change reaches the running plugin at the next sync, without restarting OpenCode.

| Setting | |
|---|---|
| `interval` | Time from a session going idle to its keep-alive ping; `4m30s` by default, inside Anthropic's default 5-minute cache |
| `window` | Stop warming a session this long after the owner's last prompt; `30m` by default |
| `models` | The models, as `provider/model` (the IDs `opencode models` lists), whose main sessions are warmed, each with an optional `interval` and `window` of its own; `{}` uses the package-wide values. Empty or absent warms nothing |

Durations are strings such as `4m30s`, `30m` or `1h`. Leave OpenCode's own `warming:` off: it pings through a side request whose prefix need not match the session's, and would ping alongside this package.

## How it warms

- **Main sessions only.** A session with a parent (a subagent's) is never warmed.
- **The model** is the one the session's last turn ran on, as `provider/model`; a variant doesn't matter.
- **Arm.** When a session on a listed model finishes a turn and goes idle, a timer starts for that model's interval. Going idle after a ping arms the next one.
- **Cancel.** Anything that starts work in the session (the owner's prompt, a background result), a model change, a staged revert or an execution that fails or is interrupted cancels the pending ping, so a ping never lands in a busy turn, on another model or behind a revert. A turn that ends after the owner switched models, or with a revert staged, arms nothing.
- **The window** runs from the owner's last prompt; pings and background results don't restart it. A ping that would land past the window isn't sent. A session whose owner hasn't prompted since OpenCode loaded the plugin isn't warmed.
- **The ping** is a synthetic message, `<warming>Cache keep-alive. Reply "ok" and use no tools.</warming>`, with `description: "Cache keep-alive"` (the TUI shows it as a muted row) and `metadata: { warming: true }`. Each adds a short user and assistant message to the transcript.
- **Stop.** Warming a session stops when its window runs out, when a ping writes more cache than it reads (a miss: warming isn't helping) and when it is archived or deleted. Unarchiving a session doesn't restart warming; as after any stop, the owner's next prompt starts it again. A prompt from a plugin or automation leaves a session archived, so it doesn't.

- **Compaction** doesn't stop warming or restart the window. An automatic compaction partway through a turn (the context reached the compaction threshold, or the provider rejected it as too long) is part of that turn: when it ends with a reply, the session arms as after any turn, keeping the freshly written prefix warm. A manual `/compact` cancels a pending ping like any other work and arms nothing, since the compacted prefix isn't cached yet; the next turn arms as usual. A ping whose own turn compacts isn't checked for a miss.

The plugin logs each arm, each ping, the input, cache-read and cache-write tokens of each ping's reply (except a ping whose turn compacted), and each stop with its reason to OpenCode's log, as lines starting `warming:`.
