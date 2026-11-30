import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import type { CommandInputs, Entries } from "@office/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import definition from "../office.ts";
import { readEntries } from "../../../src/gather.ts";
import { type Generated, secrets } from "../handles.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-secrets-commands-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** What the secrets registry holds: `notes` declares NOTES_KEY. */
const declared: Generated = { name: "NOTES_KEY", generate: "hex", bytes: 16 };
const entries: Entries = registry => readEntries([{ id: secrets.id, value: declared, owner: "notes", namespace: "notes", settings: {}, folder: "", root: "" }], registry);

function inputs(args: string[]): CommandInputs {
  const refuse = () => Effect.die("not in these tests");

  return { office: { dir, name: "test", mode: "host", launcher: "office" }, machineData: join(dir, "state/data/secrets"), entries, settings: {}, args, replaceSetting: refuse, updateExcluded: refuse };
}

const get = (args: string[]) => definition.commands!["secrets get"].result!(inputs(args));

test("office secrets get and decrypt are the secrets package's commands", () => {
  expect(Object.keys(definition.commands ?? {})).toEqual(["secrets get", "secrets decrypt"]);
});

test("get writes a declared, generated value exactly, without a newline, and never generates one", async () => {
  expect((await failureOf(get(["notes", "NOTES_KEY"]))).message).toBe("notes: NOTES_KEY has not been generated; run office up");
  mkdirSync(join(dir, "state/data/secrets/generated"), { recursive: true });
  writeFileSync(join(dir, "state/data/secrets/generated/notes.env"), "NOTES_KEY=0123abcd\nNOTES_OLD=left\n");

  expect(await run(get(["notes", "NOTES_KEY"]))).toEqual({ exact: "0123abcd" });
  // A value only the file holds, or another package's, isn't declared.
  expect((await failureOf(get(["notes", "NOTES_OLD"]))).message).toBe("no installed package notes declares NOTES_OLD");
  expect((await failureOf(get(["other", "NOTES_KEY"]))).message).toBe("no installed package other declares NOTES_KEY");
  expect((await failureOf(get(["notes"]))).message).toBe("usage: office secrets get <package> <key>");
});
