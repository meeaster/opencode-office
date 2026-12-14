# knowledge

This `office` package lists knowledge articles in every session and delivers the `knowledge-base` skill with its checker. The list refreshes on each prompt. The plugin reads files but never writes knowledge.

## In a session

Each prompt, the plugin renders a short introduction and the article index from the files, as the session's `knowledge` instruction entry. The introduction tells the agent to read matching articles before researching a topic, without loading a skill, and to load `knowledge-base` and follow any owner-provided `knowledge/AGENTS.md` before changing anything. The index's paths are relative to the office root, which the `office` package's guidance names as an absolute path, so a session moved into a repository or worktree reads `<office>/knowledge/articles/…` without moving back.

An edited description or a new article reaches every existing session on its next prompt, without `office sync` or a restart; an unchanged listing isn't sent again. The update supersedes the earlier entry, whose text can remain in the conversation history. A prompt already running sees the change on the next one.

OpenCode may add `knowledge/AGENTS.md` to the conversation when a tool first reads a file under `knowledge/`, but only through its native file reads and only after that read; a shell command never triggers it. A local rule that must shape a lookup before the first read belongs in the owner's root instructions or in an article's description, not only in `knowledge/AGENTS.md`.

## Install

New offices include the package. For another office, import `Knowledge` from `@office/core/knowledge` and add `yield* Knowledge()` to the selection in `office.ts`.

Run `office sync`. The package in `.office/packages/knowledge/` comes from the installed collection and is read-only. Its `office.ts` declares the starter files under its `seed/knowledge/` as seeds for `knowledge/`; sync lays one down only when the office has not handled it before, and preserves files already there. When the package changes a seed, sync replaces the office's file only while it is unchanged; an edited one is offered through `office seeds diff`. The office owns `knowledge/`.

## Office Desktop

Select both `knowledge` and `desktop` to add the read-only **Knowledge** page.
Search articles by title, description, path or body. The Sources and Evidence
tabs search metadata; opening a record loads its text. Dated items appear
newest first, with legacy and undated notes still available. In search,
Enter opens the first result and Escape clears the filter. **No references
file** means the article is readable but its references file is missing.

Open an article to read its Markdown alongside references. A margin note
applies to the exact heading named by `supports:`, or to the introduction
when the reference covers the whole article. Select a note to compare that
section with the original source or observation. **Used in** shows how other
articles cite the same file. **Quiet reading** hides the notes. **References**
preserves the original entries, including unresolved locators.

Follow linked articles at the end of the text. **Related** lists incoming
and outgoing article links. **Atlas** draws those
links around the current article and puts supporting files beneath it. Select
a neighbor to center it, then **Read article**. Long titles and narrow windows
use grouped links. Back returns to the previous view and search.

The Desktop service watches the knowledge tree and this office’s review
history. A reader can accept **New version available** to replace the text
and connections together. **Daily review** shows the configured schedule and
local review windows (after the start, through the finish, in UTC). Open
means no receipt has been saved. Completed shows the saved receipt, even if
maintenance has since been disabled. This view does not run a review.

The authenticated GET endpoints under `/api/knowledge` are `/library`,
`/record?path=…` (source or evidence Markdown relative to `knowledge/`),
and `/review`. Hidden paths, symlinks, reserved guidance and origin files
are excluded. The review query reads only window bounds and receipts, never
session records. Like the files themselves, authored Markdown and receipts
are visible to the office owner; keep credentials out of them.

## Plain-file knowledge

| Path under `knowledge/` | Content |
|---|---|
| `AGENTS.md` | Optional owner instructions; neither seeded nor required by the checker |
| `articles/<subject>.md` | Maintained current understanding, with `description` and `updated` front matter |
| `references/<subject>.md` | Section-specific provenance and observation dates for the matching article |
| `sources/` | Preserved statements, meetings, pages, and threads; only threads may grow at their end |
| `evidence/` | Immutable observations; a later look produces a new file |
| `origins.md` | Source systems and access methods, without credentials |

Only articles appear in the session list. Guidance, references, sources, and evidence do not. Article descriptions tell the agent when to read them. Articles explain durable understanding, not investigation histories or live operational status.

Agents read relevant articles proactively and may suggest specific additions that save future research. Writing, capturing, and re-checking require a request or an explicit assignment. "Save this" preserves material; "write this up" synthesizes maintained articles. Routine maintenance runs only when explicitly enabled below.

The plugin registers its own skill, including its absolute path so references resolve from the installed package. From the office root, run the checker with:

```sh
bun .office/packages/knowledge/skills/knowledge-base/scripts/kb.mjs check knowledge
```

The script also provides `init`, `stale`, and `migrate`; use `--help` for their arguments. Checks cover metadata, local links, origins, supported headings, and source and evidence preservation against Git HEAD. Outside Git, preservation cannot be verified. Article meaning and provenance completeness still require review.

## Existing offices

Free-form Markdown articles outside `articles/` remain listed as legacy, except reserved guidance files and provenance folders. The checker warns that these files are not format-checked. Sync neither moves articles nor invents references.

Load the skill's [migration guide](skills/knowledge-base/references/migration.md) before an approved conversion. `migrate` finds inline `## References` sections under `articles/` directly. No version marker is needed. Sync leaves old `AGENTS.md` files in place; retain local rules and remove redundant package guidance.

The format, references, and checker are adapted from Cairn's plain-file knowledge-base skill.

## Daily maintenance

Set `maintenance` on the knowledge package to have OpenCode maintain articles from session evidence. Without this setting, discovery, authoring and checking work as before.

```ts
yield* Knowledge({
  maintenance: {
    enabled: true,
    schedule: "09:00",
    timezone: "local",
    directories: [".", "repos/example"],
    models: {
      coordinator: "openai/gpt-6-luna#high",
      writer: "claude-agent/sonnet#high",
      investigator: "openai/gpt-6.1-terra#high",
    },
  },
})
```

The scheduled prompt points to the plugin's retained copy of `maintenance/RUN.md`. The scanner, checker, model choices and directories come from that same delivery. The review database and the knowledge files stay live across deliveries.

Model references are supplied by the office. Root conversations are matched by exact directory (default: the office root); their descendants follow them. The daily automation prompts a persistent coordinator, starts a fresh writer when material changed, and returns a linked summary. The first window covers the previous day. A failed check leaves the same window open. Checkpoints and receipts are machine-local under `$XDG_STATE_HOME/knowledge-maintenance/` (default `~/.local/state/knowledge-maintenance/`).

Apply changes with `office sync --packages`. An office that sets its own OpenCode `experimental` block must enable Code Mode agents and a subagent depth of at least 2 there. Use Run Now in OpenCode Automations for an on-demand review. Disable maintenance and sync before deselecting knowledge; this removes its schedule and keeps review history. See [the role instructions](maintenance/RUN.md).
