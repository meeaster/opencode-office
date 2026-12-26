# warming

An `office` package: its OpenCode plugin keeps the prompt cache of idle main sessions warm on the models the office lists. Just before a session's cache would expire, it admits a short keep-alive message into the session, which runs an ordinary turn, so the next prompt within the window reads the cache instead of rebuilding it.

## Install

For native Office, enable `office.opencode.enable` and `office.warming.enable`, then set `office.warming.models` and activate the Home Manager generation. This also enables the [Rune button](#the-button-in-the-desktop-app) by default. See [agent delivery](../../docs/nix/agents.md#module-switches).

For the legacy server plugin only, add `import { Warming } from "@office/core/warming"` in `office.ts`. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Warming({
  cacheTTL: "5m",
  window: "30m",
  models: {
    "amazon-bedrock/claude-opus": {},
    "claude-agent/opus": { cacheTTL: "1h", window: "4h" },
  },
});
```

Run `office sync` after editing `office.ts`. The running plugin keeps its previous settings until OpenCode loads the new bundle.

| Setting | |
|---|---|
| `cacheTTL` | How long the provider keeps the prompt cache, longer than 30s; `5m` by default, Anthropic's default cache. A ping goes out 30s before the cache expires |
| `window` | Stop warming a session this long after the owner's last prompt; `30m` by default |
| `models` | The models, as `provider/model` (the IDs `opencode models` lists), whose main sessions are warmed, each with an optional `cacheTTL` and `window` of its own; `{}` uses the package-wide values. Empty or absent warms nothing |

Durations are strings such as `4m30s`, `30m` or `1h`. Leave OpenCode's own `warming:` off: it pings through a side request whose prefix need not match the session's, and would ping alongside this package.

## How it warms

- **Main sessions only.** A session with a parent (a subagent's) is never warmed.
- **The model** is the one the session's last turn ran on, as `provider/model`; a variant doesn't matter.
- **Arm.** When a session on a listed model finishes a turn and goes idle, its ping is scheduled 30s before the cache expires: the model's `cacheTTL` minus 30s after the turn's last model request started, since the cache's lifetime starts when a request is sent, not when its reply finishes. A turn whose final reply took longer than that has its ping sooner after it ends; one that ended past that time is not pinged, and nothing is scheduled until the next turn. A timer that fires after the cache has expired, as after the computer slept, sends nothing either. Going idle after a ping arms the next one, counted from the ping's own request.
- **Cancel.** Anything that starts work in the session (the owner's prompt, a background result), a model change, a staged revert or an execution that fails or is interrupted cancels the pending ping, so a ping never lands in a busy turn, on another model or behind a revert. A turn that ends after the owner switched models, or with a revert staged, arms nothing.
- **The window** runs from the owner's last prompt; pings and background results don't restart it. A ping that would land past the window isn't sent. A session whose owner hasn't prompted since OpenCode loaded the plugin isn't warmed.
- **The ping** is a synthetic message, `<warming>Cache keep-alive. Reply "ok" and use no tools.</warming>`, with `description: "Cache keep-alive"` (the TUI shows it as a muted row) and `metadata: { warming: true }`. Each adds a short user and assistant message to the transcript.
- **Off.** The owner can turn warming off for one session with the desktop app's button (below): nothing arms there until it is turned on again.
- **Stop.** Warming a session stops when its window runs out, when a ping writes more cache than it reads (a miss: warming isn't helping) and when it is archived or deleted. Unarchiving a session doesn't restart warming; as after any stop, the owner's next prompt starts it again. A prompt from a plugin or automation leaves a session archived, so it doesn't.

- **Compaction** doesn't stop warming or restart the window. An automatic compaction partway through a turn (the context reached the compaction threshold, or the provider rejected it as too long) is part of that turn: when it ends with a reply, the session arms as after any turn, keeping the freshly written prefix warm. A manual `/compact` cancels a pending ping like any other work and arms nothing, since the compacted prefix isn't cached yet; the next turn arms as usual. A ping whose own turn compacts isn't checked for a miss.

## What it costs and saves

Warming keeps count of what its pings cost and estimates what they saved, per session and per day.

- **Spent** is what each ping's replies cost: OpenCode's `cost` on the assistant message, which is what the endpoint reported, else the model's catalog price. When that is 0, as on `claude-agent`, whose subscription models carry no prices, the plugin estimates it from the message's tokens: at the model's own prices from its provider (Bedrock and Vertex list them), else at [models.dev](https://models.dev)'s for the same provider and model, with a `claude-agent` model priced as Anthropic's (`opus` as `anthropic/claude-opus-5-5`). A model without cache prices pays its input price for them. models.dev's list is cached for a day in `$XDG_CACHE_HOME/office/warming/` (`~/.cache` by default), and a stale copy stands in when it can't be fetched. A model neither knows counts as free, and the log says so.
- **Net** is settled per idle gap: from the last request before the first ping until the owner's next prompt. When the owner prompts after the cache would have expired without warming (more than the model's `cacheTTL` after that request), their turn's first request would have written what it read from the cache, so the rebuild avoided is its cache-read tokens at the cache-write price less the cache-read price; net is that less what the gap's pings spent. When the owner prompts sooner, the cache would have lived anyway, and net is minus the pings' cost. When warming stops first (window over, turned off, archived, a miss), net is minus the pings' cost too. A deleted session's gap isn't settled.
- **Where it's kept.** A session's totals are in its metadata beside the switch, `{ "warming": { "off": false, "session": "ses_…", "pings": 7, "spent": 0.38, "net": 1.52, "gap": { "start": …, "pings": 2, "spent": 0.11 } } }` (USD; `gap` while one is open), so they survive restarts and compaction. They name the session they belong to: a fork, which copies its parent's metadata, keeps the switch and starts its totals from nothing. Today's totals across sessions are in the plugin's own storage in OpenCode, keyed by local date; a gap's net counts on the day it's settled.

These are estimates: on `claude-agent` a request's cache counts come from its last internal Claude call, and models.dev's cache-write price is for the 5-minute cache.

## The button in the desktop app

The Rune plugin adds a flame button to the desktop app's session header. It shows warming's state for that session, its tooltip says what is happening, and clicking it turns warming off for that session alone, then back on.

| Button | Means | Tooltip |
|---|---|---|
| Filled flame, accent colour | A ping is scheduled, or a turn is running | On · every 4m30s / Next in 3m · ends in 28m |
| Filled flame | On, nothing scheduled: the next turn's end arms a ping | On · every 4m30s / Schedules when a turn ends |
| Flame with a dot | Stopped (window ended, cache miss or archived) until the owner's next prompt | Paused · window ended / Resumes on your next prompt |
| Outline flame | Turned off for this session | Off · click to turn on |
| Slashed flame, greyed | The model selected in the composer isn't listed under `models` | Not set up for provider/model |
| Slashed flame, greyed | A subagent's session, which is never warmed | Not warmed: a subagent's session |

Once the session has pinged, the tooltip shows its pings, cost and net so far (`7 pings · $0.38 · net +$1.52`). It also shows today's totals across sessions (`Today $1.12 · net +$3.80`) once any session has pinged or settled a gap today. Amounts under a cent show as `<$0.01`.

"Every" is the session's model's `cacheTTL` less 30s, the time from a request to its ping. Before a session's first prompt, it has no model of its own, and the button times it by the model selected in the composer. Times are relative, in whole minutes ("in <1m" for the last one). A failed switch adds a row saying why. The button is pressed while warming is on, and its accessible label is the tooltip's text.

**The switch** is per session and on by default. Turning it off cancels a pending ping, and nothing arms while it is off. Turning it on arms a ping when the session is idle, inside its window and its last request's cache hasn't expired. The choice is kept in the session's metadata as `{ "warming": { "off": true } }`, beside the totals above, so it holds across restarts of OpenCode and of the app; the plugin merges it into the metadata the session already has.

The button talks to the plugin through the `office.warming` RPC on the session's server: `status({ sessionID, model? })` (which reports the model's `cacheTTL` and the interval derived from it, the session's and today's `{ pings, spent, net }`, and takes the composer's model for a session without one), `set({ sessionID, on })`, and a `changed` event whenever a ping is armed, sent or cancelled, a turn starts or ends, a ping's cost is counted or a gap settled, warming stops, the switch changes, the composer's model changes or a sync applies new settings.

**The button's sources** are in `rune/`: a Rune 2.6.3 desktop plugin (`plugin.toml`, `init.js` and icons), selected with `office.warming.desktopPlugin` and installed by Home Manager. The server plugin is in `plugin/`.

## Logs

The plugin logs each arm (with the delay to the ping), each turn that ended past its ping and so armed nothing, each ping, the input, cache-read and cache-write tokens of each ping's reply (except a ping whose turn compacted), each stop with its reason, and each use of the switch (and the ping it cancelled) to OpenCode's log, as lines starting `warming:`.
