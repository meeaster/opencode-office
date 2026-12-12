import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { loadModelsDev } from "@office/core/opencode/prices";
import { iso, snapshot } from "./metrics.ts";
import type { Book, Revision, Run } from "./metrics.ts";

export class WorkflowError extends Schema.TaggedError<WorkflowError>()("WorkflowError", { message: Schema.String }) {}

export const problem = (error: unknown) => new WorkflowError({ message: `workflows: ${error instanceof Error ? error.message : String(error)}` });

export function revision(dir: string): Revision {
  const hash = createHash("sha256");
  const add = (path: string) => {
    for (const entry of readdirSync(join(dir, path), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!path && ["journal.md", "runs", "config.json", "README.md"].includes(entry.name)) {
        continue;
      }
      const name = join(path, entry.name);

      if (entry.isDirectory()) {
        add(name);
      } else if (entry.isFile()) {
        hash.update(JSON.stringify(name)).update(createHash("sha256").update(readFileSync(join(dir, name))).digest());
      }
    }
  };

  add("");
  const config = join(dir, "config.json");
  const configHash = existsSync(config) ? `sha256:${createHash("sha256").update(readFileSync(config)).digest("hex")}` : null;
  let gitCommit = null;

  try {
    gitCommit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 }).trim();
  } catch {
    // An office need not have a first commit.
  }
  return { gitCommit, configHash, workflowHash: `sha256:${hash.digest("hex")}` };
}

const priceFile = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "office/workflows/models-dev.json");

export const loadPrices = Effect.tryPromise({
  try: async () => {
    const prices = await loadModelsDev(priceFile, async () => {
      const response = await fetch("https://models.dev/api.json", { signal: AbortSignal.timeout(8000) });

      if (!response.ok) {
        throw new Error(`models.dev: HTTP ${response.status}`);
      }
      return response.text();
    });

    return { prices, fetchedAt: iso(statSync(priceFile).mtimeMs) };
  },
  catch: problem,
});

export function save(dir: string, run: Run, book?: Book) {
  const folder = join(dir, "runs");
  const file = join(folder, `${iso(run.root.start).replaceAll(":", "-")}_${run.runId}.json`);

  mkdirSync(folder, { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(snapshot(run, book), null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}