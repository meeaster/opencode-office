# Standalone skills

With OpenCode selected, this package automatically provides `skill-creator` for creating and updating skills. This replaces `openai-skill-creator` from the `office` package. It needs no `enabled` entry.

In your `Office.define` program, import `Skills` from `@office/core/skills` and select it with the sources and IDs you want:

```ts
yield* Skills({
  sources: [
    { folder: "skills" },
    {
      id: "handbook",
      repo: "https://example.org/team/handbook.git",
      track: "main",
      skills: [{ name: "review", path: "engineering/review" }],
    },
  ],
  enabled: ["review"],
})
```

`folder` offers each child containing `SKILL.md` by its directory name. A Git source names every skill it offers, including disabled ones. Relative repository paths are relative to the office. Keep credentials in Git's credential helper or SSH agent.

- **Tracked:** give each source a stable, unique `id` using lowercase letters, digits and single dashes. `track` is a branch or a tag pattern like `v2.*` (highest stable matching version). Two tracks in one repository need distinct IDs. Reordering sources keeps their pins.
- **Fixed:** give `repo`, `skills` and a `ref` containing the full 40-character commit SHA. Omit `id` and `track`. Fixed sources need no lock entry.

Run `office skills list` to see offers, including unresolved tracks. Run `office skills update` to seed or advance tracked sources. Review and commit `skills.lock` alongside the declaration. The JSON object maps each source ID to its exact `repo`, `track` and `commit`. Update validates the checkout and every requested skill before writing each source. On failure it stops, keeping earlier successful pins and the failed source's prior pin. It drops removed IDs only after all sources succeed.

Run `office sync` to deliver enabled skills into `.agents/skills/`. Sync fetches missing commits and uses cached checkouts offline. A fresh clone restores the committed pins even after upstream moves. A missing pin or changed repository or track requires `office skills update`. Update alone leaves deliveries untouched; `office up` requires the pins last synced on this machine. `office refresh` runs the same resolution before syncing.
