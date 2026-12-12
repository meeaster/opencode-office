import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { typedProject } from "../support/typed-project.ts";
import { referenceProject } from "../support/typed-references.ts";
import { promptEntries } from "../support/plugin.prompt.ts";

const read = (file: string) => readFileSync(file, "utf8");
const listedNames = (text: string) => text.trimEnd().split("\n").map(line => line.split("\t")[0]);

test("reference order, checkouts and session guidance follow successful syncs, not rejected edits", async () => {
  using o = await typedProject();
  const { dir, cli, bin } = o;
  const { applied, checkout, upstream, first, configure, aws, manual, definition, add, broken, list, headOf, write, commit } = referenceProject(o);
  const session = async (folder: string) => (await promptEntries(bin, dir, folder, ["references"])).references ?? "";
  configure([aws, manual]);
  definition(add("manual"));
  cli(0, "pin");
  cli(0, "sync");
  const restored = read(applied);

  write(join(upstream, "document"), "second");
  const second = commit(upstream);
  broken();
  // A rejected sync clones and updates no reference; the daily job's command applies what the last sync recorded.
  expect(cli(1, "sync")).toContain("collector interrupted");
  expect(headOf(checkout)).toBe(first);
  expect(read(applied)).toBe(restored);
  expect(cli(0, "applied", "references", "update")).toContain("references/manual/: updated");
  expect(headOf(checkout)).toBe(second);
  definition(add("manual"));
  const nested = join(dir, "repos/work/nested");
  mkdirSync(nested, { recursive: true });

  // Every folder of the office gets the same list, from the references package's plugin; the office package's guidance has none.
  for (const folder of [dir, nested]) {
    const text = await session(folder);
    expect(text).toStartWith("# References (read-only checkouts declared at the last sync; `office sync` updates them, `office check` verifies origins)\n");
    expect(text).toContain("- `references/z-owner/`\n");
    expect(text).toContain("references/floci/`: ");
    expect(text).toContain("(package aws-emulator)");
    expect(text).toContain("- `references/manual/` (package manual)");
    expect((await promptEntries(bin, dir, folder)).office ?? "").not.toContain("references/manual/");
  }

  expect(await session(nested)).toBe(await session(dir));
  write(join(checkout, "document"), "preserved");
  definition("");
  configure([manual]);
  cli(0, "sync", "--packages");
  expect(list()).not.toContain("manual");
  expect(list()).not.toContain("floci");
  expect(await session(nested)).not.toContain("references/manual/");
  expect(read(join(checkout, "document"))).toBe("preserved");
  expect(headOf(join(dir, "references/floci"))).toBe(second);

  // A record that isn't valid is named, never read as empty, and touches no checkout.
  write(applied, "{");
  const refused = cli(1, "references", "update");
  expect(refused).toContain(".office/data/references/resolved.json");
  expect(cli(1, "check")).toMatch(/^FAIL package references: \.office\/data\/references\/resolved\.json: .*; office sync writes it again$/m);
  const guidance = await session(nested);
  expect(guidance).toContain(".office/data/references/resolved.json");
  expect(guidance).not.toContain("references/z-owner/");
  expect(read(join(checkout, "document"))).toBe("preserved");
  cli(0, "sync", "--packages");
  expect(listedNames(list())).toEqual(["z-owner", "a-owner"]);
}, 60_000);
