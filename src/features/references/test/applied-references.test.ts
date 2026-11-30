import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { appliedReferences, writeAppliedReferences } from "../applied-references.ts";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { gatherPackages } from "../../../gather.ts";
import { sources } from "../../../github.ts";
import { officeInstructions } from "../../../../packages/office/plugin/instructions.ts";
import { definitionText, writePackage } from "../../../../test/support/test-package.ts";
import { run } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";

let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "office-applied-")); });

afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const own = { references: [{ name: "docs", url: "https://example.com/docs.git" }] };
const referenceFile = ".office/resolved/references.json";
const file = () => join(dir, referenceFile);

test("the applied references are read back with their owners, in the order written; without a file, office.yaml's own", async () => {
  expect(Effect.runSync(appliedReferences(dir, own))).toEqual(Result.succeed([{ name: "docs", url: "https://example.com/docs.git", owner: "office.yaml" }]));

  const written = [
    { name: "docs", url: "https://example.com/docs.git", owner: "office.yaml" },
    { name: "zeta", url: "https://example.com/zeta.git", ref: "main", description: "Zeta's docs", owner: "zulu" },
    { name: "alpha", url: "https://example.com/alpha.git", owner: "alpha" },
  ];

  await run(writeAppliedReferences(dir, written));
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ references: written });
  expect(Effect.runSync(appliedReferences(dir, own))).toEqual(Result.succeed(written));
});

test("a file that isn't JSON, has another shape or lists a name twice is a problem naming it, never an empty list", () => {
  mkdirSync(join(dir, ".office/resolved"), { recursive: true });

  for (const [text, problem] of [
    ["{", "JSON"],
    [JSON.stringify({ version: 4, references: [] }), "version"],
    [JSON.stringify({ references: [{ name: "docs", url: "u", owner: "a" }, { name: "docs", url: "v", owner: "b" }] }), "lists reference docs more than once"],
  ]) {
    writeFileSync(file(), text);
    const read = Effect.runSync(appliedReferences(dir, own));

    expect(Result.isSuccess(read)).toBe(false);
    expect(Result.isSuccess(read) ? "" : read.failure.join("\n")).toContain(referenceFile);
    expect(Result.isSuccess(read) ? "" : read.failure.join("\n")).toContain(problem);
  }
});

test("a link to nothing is an invalid file, not a missing one; a write replaces a link at the path without writing through it", async () => {
  const target = join(dir, "elsewhere.json");
  mkdirSync(join(dir, ".office/resolved"), { recursive: true });
  symlinkSync(target, file());

  expect(Effect.runSync(appliedReferences(dir, own))).toEqual(Result.fail([`${referenceFile}: is a link to ${target}, which doesn't exist`]));
  writeFileSync(target, "kept\n");
  await run(writeAppliedReferences(dir, [{ name: "docs", url: "u", owner: "office.yaml" }]));
  expect(lstatSync(file()).isFile()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("kept\n");
});

/** A local package that adds one reference, named for the package. */
function referencing(office: string, name: string, url: string) {
  writePackage(join(office, "packages", name, "office.ts"), definitionText(`{setup: c => references.add(c, {name:"${name}-docs",url:${JSON.stringify(url)}})}`, 'import { references } from "@office/references";'), { dependencies: ["references"] });
}

test("sync records office.yaml's references, then the packages' in the order they were set up, not alphabetically; check's gathering agrees", async () => {
  const office = join(dir, "office");
  mkdirSync(office);

  for (const name of ["zulu", "alpha"]) referencing(office, name, `https://example.com/${name}.git`);

  // From source, a local package resolves its @office imports through the published set's editor link.
  writeFileSync(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  await sync(await readOffice(office), { scope: "packages" });
  writeFileSync(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nreferences: [{name: own, url: https://example.com/own.git}]\npackages:\n  - name: zulu\n  - name: alpha\n");
  expect((await sync(await readOffice(office), { scope: "packages" })).filter(line => line.startsWith("FAILED"))).toEqual([]);

  const order = ["own", "zulu-docs", "alpha-docs"];
  const read = Effect.runSync(appliedReferences(office, await readOffice(office)));
  expect(Result.isSuccess(read) ? read.success.map(entry => [entry.name, entry.owner]) : read.failure).toEqual([["own", "office.yaml"], ["zulu-docs", "zulu"], ["alpha-docs", "alpha"]]);
  expect((await run(gatherPackages(await readOffice(office)))).references.map(entry => entry.name)).toEqual(order);
});

test("before the first sync, the guidance and the GitHub planner's sources take office.yaml's own references", async () => {
  const office = join(dir, "office");
  mkdirSync(office);
  writeFileSync(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nreferences: [{name: docs, url: https://github.com/example/docs.git}]\n");
  const read = Effect.runSync(appliedReferences(office, await readOffice(office)));

  if (Result.isFailure(read)) throw new Error(read.failure.join("; "));
  expect(await Effect.runPromise(officeInstructions(office))).toContain("- `references/docs/`");
  expect(sources(await readOffice(office), read.success)).toContainEqual({ what: "reference docs", url: "https://github.com/example/docs.git", pushes: false });
});
