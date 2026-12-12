import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { typedProject } from "../support/typed-project.ts";
import { referenceProject } from "../support/typed-references.ts";
import { Schema } from "effect";
import { Resolved } from "../../packages/references/resolved.ts";

const ResolvedFile = Schema.fromJsonString(Schema.Struct({ references: Schema.Array(Resolved) }));
const read = (file: string) => readFileSync(file, "utf8");
const listedNames = (text: string) => text.trimEnd().split("\n").map(line => line.split("\t")[0]);

test("references publish in selection order, rejecting incomplete writes and conflicting owners", async () => {
  using o = await typedProject();
  const { dir, cli } = o;
  const { applied, checkout, floci, first, configure, aws, manual, definition, add, broken, list, headOf, write } = referenceProject(o);
  configure([manual, aws]);
  broken();
  expect(cli(1, "references", "list")).toContain("collector interrupted");
  expect(cli(1, "sync", "--packages")).toContain("collector interrupted");
  expect(existsSync(applied)).toBe(false);
  expect(existsSync(join(dir, "references/floci"))).toBe(false);

  definition(add("manual"));
  cli(0, "pin");
  // A sync that can't record its references (a folder where the file goes) exits 1 and clones none.
  mkdirSync(join(applied, "occupied"), { recursive: true });
  expect(cli(1, "sync")).toContain("references:");
  expect(existsSync(checkout)).toBe(false);
  expect(existsSync(join(dir, "references/floci"))).toBe(false);
  rmSync(applied, { recursive: true });
  cli(0, "sync");
  expect(lstatSync(applied).isFile()).toBe(true);
  // The settings' own first, then the packages' in the order they were set up: manual before floci, not alphabetically.
  expect(listedNames(list())).toEqual(["z-owner", "a-owner", "manual", "floci"]);
  expect(Schema.decodeUnknownSync(ResolvedFile)(read(applied), { onExcessProperty: "error" }).references.find(row => row.name === "floci")).toEqual({ name: "floci", url: floci, ref: "main", description: expect.any(String), owner: "aws-emulator" });
  expect(read(applied)).not.toContain(dir);
  expect(headOf(checkout)).toBe(first);
  expect(headOf(join(dir, "references/floci"))).toBe(first);
  configure([aws, manual]);
  cli(0, "sync", "--packages");
  expect(listedNames(list())).toEqual(["z-owner", "a-owner", "floci", "manual"]);
  const recorded = read(applied);

  configure([aws, manual], "floci");
  write(join(checkout, "document"), "keep through rejection");
  expect(cli(1, "sync")).toContain("reference floci claimed by both office.ts and package aws-emulator");
  // The record and the reference checkouts stay; check names the clash too.
  expect(read(applied)).toBe(recorded);
  expect(read(join(checkout, "document"))).toBe("keep through rejection");
  expect(cli(1, "references", "list")).toContain("reference floci claimed by both office.ts and package aws-emulator");
  expect(cli(1, "check")).toContain("Application incomplete");
  configure(["yield* AwsEmulator({source_reference: false});", manual], "floci");
  cli(0, "sync", "--packages");
  expect(list()).toContain("floci\t../../origin\toffice.ts");
}, 40_000);
