# Scratch

Select `Scratch` to give each OpenCode session guidance on throwaway work. Import `Scratch` from `@office/core/scratch` in `office.ts`, then add this after `Standard` and run `office sync`:

```ts
yield* Scratch();
```

The plugin asks agents to use a separate, descriptive folder for each task, such as `scratch/import-timing/` at the office root, and remove their own intermediate files once they're done with them. Useful work can stay for a few days to about a week for follow-up. Scratch provides neither automatic cleanup nor guaranteed retention.

Before citing evidence in a lasting record such as a knowledge article or field note, save it somewhere durable and cite that copy. Never depend on a `scratch/` path.
