# Migrate free-form office knowledge

Existing offices may keep articles anywhere under `knowledge/`, with only a `description`. The plugin still lists those legacy articles, except reserved guidance files and the `references/`, `sources/`, and `evidence/` folders. Sync preserves user files and does not convert them.

1. Inventory the legacy articles and their links. Explain the proposed moves, missing provenance, and any files in reserved folders whose purpose is unclear. Get approval for the conversion.
2. Preserve owner guidance. `AGENTS.md` is optional and needs no front matter.
3. For each approved subject, move its maintained explanation to `articles/<subject>.md`. Repair incoming and outgoing links. Capture supporting material inside the base, record origins and access methods, and create `references/<subject>.md`. Preserve unknowns as unknowns; a migration is not permission to invent provenance or refresh research.
4. Run the checker and report remaining legacy paths. Outside the maintained folders, Markdown remains discoverable as legacy and the checker warns that it is not format-checked.

For approved articles already under `articles/` with inline `## References` sections, `bun scripts/kb.mjs migrate <folder>` moves all such sections to matching `references/` files. Review the full set first. A conflicting destination stops the conversion before any writes. The command leaves free-form files alone.
