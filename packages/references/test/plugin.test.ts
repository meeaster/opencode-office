import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundlePlugin } from "../../../test/support/plugin-office.fixture.ts";
import { run } from "../../../test/support/effect.ts";
import { promptEntries } from "../../../test/support/plugin.prompt.ts";

test("the references prompt distinguishes the synced list from live checkout presence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "references-prompt-"));
  try {
    const plugin = join(dir, ".opencode/plugins/references");
    const record = join(dir, ".office/data/references");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(record, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"office":{"format":1}}');
    writeFileSync(join(dir, "office.ts"), 'throw new Error("do not evaluate")');
    writeFileSync(join(plugin, "index.js"), await run(bundlePlugin("references")));
    writeFileSync(join(record, "resolved.json"), JSON.stringify({ references: [
      { name: "manual", owner: "office.ts", url: "private" },
      { name: "api", owner: "reports", url: "private" },
    ] }));
    const prompt = async () => (await promptEntries(join(dir, "bin"), dir, dir, ["references"])).references;
    expect(await prompt()).toContain("`references/manual/` (not checked out here)");
    mkdirSync(join(dir, "references/manual/.git"), { recursive: true });
    const text = await prompt();
    expect(text).toContain("`references/manual/`\n");
    expect(text).toContain("`references/api/` (package reports) (not checked out here)");
    expect(text).not.toContain("private");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
