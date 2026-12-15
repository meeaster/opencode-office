import { expect } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import type { packageProject } from "../support/package-project.ts";
import { read } from "../support/package-project.ts";
import { settingsSchema } from "../support/test-package.ts";

export const snapshotPath = ".office/runtime/settings.json";

/** A local package whose sync records the snapshot it sees and throws while `fail` is on. */
export const notes = `{
  settings: ${settingsSchema({ count: 3, label: "notes", fail: false })},
  sync: ({ office, settings }) => Effect.gen(function* () {
    writeFileSync(join(office.dir, "seen.json"), readFileSync(join(office.dir, ${JSON.stringify(snapshotPath)}), "utf8"));
    if (settings.fail) return yield* new PackageError({ message: "late hook failure" });
  }),
}`;

export const rules = "/*\n!/studio/\n/studio/.office/\n/studio/.opencode/plugins/\n";

export function verifyGitUnavailable(o: Awaited<ReturnType<typeof packageProject>>, main: string) {
  rmSync(o.path(".git"), { recursive: true });
  const snapshot = o.path(snapshotPath);
  const owner = () => ({
    gitignore: read(join(o.root, ".gitignore")), exclude: read(join(main, ".git/info/exclude")),
    index: git(["ls-files", "--stage"], o.root), status: git(["status", "--porcelain", "--untracked-files=all"], o.root),
  });
  const refused = () => {
    const before = owner();
    o.shim("git", 'echo "Git unavailable" >&2; exit 127');
    expect(o.sync(1)).toContain("Git unavailable");
    rmSync(join(o.bin, "git"));
    expect(owner()).toEqual(before);
  };
  refused();
  expect(existsSync(snapshot)).toBe(false);
  o.sync();
  const prior = { text: read(snapshot), inode: statSync(snapshot).ino };
  o.select([], { opencode: { ignore_claude_synced_skills: false } });
  refused();
  expect({ text: read(snapshot), inode: statSync(snapshot).ino }).toEqual(prior);
}
