import { workspaceSource } from "../../../test/support/package-source.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Redacted, Schema } from "effect";
import type { CheckInputs, CommandInputs, Entries } from "@office/core/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import definition from "../office.ts";
import { readEntries } from "../../../src/gather.ts";
import type { Settings } from "../declared.ts";
import { secrets } from "../handles.ts";
import type { Generated, Provided } from "../handles.ts";
import { storeValue } from "../store.ts";
import { identity, recipient, sopsConfig, sopsDecrypt, sopsOffice } from "./sops.fixture.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

let office: Awaited<ReturnType<typeof sopsOffice>>;

beforeEach(async () => {
  office = await sopsOffice();
});

afterEach(() => {
  rmSync(office.dir, { recursive: true, force: true });
  rmSync(office.state, { recursive: true, force: true });
});

/** What the secrets registry holds: `notes` declares NOTES_KEY, generated, and NOTES_TOKEN, provided. */
const generated: Generated = { name: "NOTES_KEY", generate: "hex", bytes: 16 };
const provided: Provided = { name: "NOTES_TOKEN", label: "Notes token", guide: "From the notes service.", pattern: "^nt_" };
const entries: Entries = registry => readEntries([generated, provided].map(value => ({ id: secrets.id, value, owner: "notes", namespace: "notes", settings: {}, source: workspaceSource(""), folder: "", root: "" })), registry);
const settings: Settings = { entries: [{ name: "ROUTER_PASSWORD", label: "Router admin password" }] };

const sentinel = "nt_SENTINEL-4c1d-never-shown";
const other = "nt_other-value";

const refuse = () => Effect.die("not in these tests");
const host = { timers: { set: refuse, clear: refuse, status: refuse } };

function inputs(args: Array<string>): CommandInputs<Settings> {
  return { office: { dir: office.dir, name: "test", launcher: "office" }, machineData: office.machineData, entries, settings, args, updateExcluded: refuse };
}

const command = (name: string, args: Array<string>) => {
  const declared = definition.commands![`secrets ${name}`];

  return declared.result ? declared.result(inputs(args)) : declared.run(inputs(args)).pipe(Effect.as(""));
};

const store = (owner: string, name: string, value: string) => run(storeValue(office.dir, `secrets/provided/${owner}.enc.json`, name, Redacted.make(value), { sops: "sops", identity: identity() }));

const decodeSopsFile = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));

/** The ciphertext SOPS keeps for `name` in `file`. */
const ciphertext = (file: string, name: string) => decodeSopsFile(readFileSync(join(office.dir, file), "utf8"))[name];

test("office secrets set, get, remove, list and decrypt are the secrets package's commands", () => {
  expect(Object.keys(definition.commands ?? {})).toEqual(["secrets set", "secrets get", "secrets remove", "secrets list", "secrets decrypt"]);
});

test("get writes a declared, generated value exactly, without a newline, and never generates one", async () => {
  expect((await failureOf(command("get", ["notes", "NOTES_KEY"]))).message).toBe("notes: NOTES_KEY has not been generated; run office up");
  mkdirSync(join(office.machineData, "generated"), { recursive: true });
  writeFileSync(join(office.machineData, "generated/notes.env"), "NOTES_KEY=0123abcd\nNOTES_OLD=left\n");

  expect(await run(command("get", ["notes", "NOTES_KEY"]))).toEqual({ exact: "0123abcd" });
  // A value only the file holds, or another package's, isn't declared.
  expect((await failureOf(command("get", ["notes", "NOTES_OLD"]))).message).toBe("no installed package notes declares NOTES_OLD");
  expect((await failureOf(command("get", ["other", "NOTES_KEY"]))).message).toBe("no installed package other declares NOTES_KEY");
  expect((await failureOf(command("get", ["notes"]))).message).toBe("usage: office secrets get <package> <key>");
});

test("a provided value goes into its owner's flat SOPS file, and setting or removing one leaves the others' ciphertext as it was and replaces the file whole", async () => {
  await store("notes", "NOTES_TOKEN", sentinel);
  expect(sopsDecrypt(office.dir, "secrets/provided/notes.enc.json")).toEqual({ NOTES_TOKEN: sentinel });

  await store("notes", "NOTES_SPARE", other);
  const kept = ciphertext("secrets/provided/notes.enc.json", "NOTES_TOKEN");

  // A plugin watching the file reads it on every change, so it must never see it half-written: each change is a new file renamed into place.
  const file = join(office.dir, "secrets/provided/notes.enc.json");
  const before = statSync(file).ino;

  await store("notes", "NOTES_SPARE", "nt_replaced");
  expect(ciphertext("secrets/provided/notes.enc.json", "NOTES_TOKEN")).toBe(kept);
  const replaced = statSync(file).ino;

  expect(replaced).not.toBe(before);
  expect(await run(command("remove", ["notes", "NOTES_SPARE"]))).toBe("removed notes NOTES_SPARE from secrets/provided/notes.enc.json");
  expect(ciphertext("secrets/provided/notes.enc.json", "NOTES_TOKEN")).toBe(kept);
  expect(statSync(file).ino).not.toBe(replaced);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(office.dir, "secrets/provided"))).toEqual(["notes.enc.json"]);
  expect(sopsDecrypt(office.dir, "secrets/provided/notes.enc.json")).toEqual({ NOTES_TOKEN: sentinel });
  expect(readFileSync(join(office.dir, "secrets/provided/notes.enc.json"), "utf8")).not.toContain(sentinel);

  expect(await run(command("get", ["notes", "NOTES_TOKEN"]))).toEqual({ exact: sentinel });
  expect((await failureOf(command("remove", ["notes", "NOTES_SPARE"]))).message).toBe("notes: NOTES_SPARE isn't stored in secrets/provided/notes.enc.json");
  // Removing an owner's last value deletes its store.
  expect(await run(command("remove", ["notes", "NOTES_TOKEN"]))).toBe("removed notes NOTES_TOKEN from secrets/provided/notes.enc.json, which held nothing else and is deleted");
  expect(existsSync(join(office.dir, "secrets/provided/notes.enc.json"))).toBe(false);
  expect((await failureOf(command("remove", ["../x", "NOTES_SPARE"]))).message).toBe("usage: office secrets remove <package|office> <name>");
});

test("get names the command that provides a declared value that isn't stored; the office's entries are its own owner's", async () => {
  expect((await failureOf(command("get", ["notes", "NOTES_TOKEN"]))).message).toBe("notes: NOTES_TOKEN is not provided; run: office secrets set notes NOTES_TOKEN");
  await store("office", "ROUTER_PASSWORD", "router secret");
  expect(await run(command("get", ["office", "ROUTER_PASSWORD"]))).toEqual({ exact: "router secret" });
  expect(sopsDecrypt(office.dir, "secrets/provided/office.enc.json")).toEqual({ ROUTER_PASSWORD: "router secret" });
});

test("set refuses a name nothing declares, and a generated one, before it reads a value", async () => {
  expect((await failureOf(command("set", ["notes", "NOTES_OTHER"]))).message).toBe("no installed package notes declares NOTES_OTHER");
  expect((await failureOf(command("set", ["office", "OTHER"]))).message).toBe("the office declares no secret OTHER: add it to the secrets package's entries in office.ts");
  expect((await failureOf(command("set", ["notes", "NOTES_KEY"]))).message).toBe("notes: NOTES_KEY is generated by office up, not provided; office secrets get reads it");
  expect(existsSync(join(office.dir, "secrets"))).toBe(false);
});

test("office setup's .sops.yaml rule covers secrets/provided/, beside the office's own SOPS files", async () => {
  expect(readFileSync(join(office.dir, ".sops.yaml"), "utf8")).toContain(String.raw`path_regex: secrets/.*\.enc\.(json|yaml)$`);
  await store("executor-owner", "EXECUTOR_OWNER_NOTE", "x");
  expect(existsSync(join(office.dir, "secrets/provided/executor-owner.enc.json"))).toBe(true);
  expect(existsSync(join(office.dir, "secrets/executor-owner.enc.json"))).toBe(false);
});

test("a new owner's file needs a .sops.yaml creation rule that covers it; without one nothing is written", async () => {
  writeFileSync(join(office.dir, ".sops.yaml"), `creation_rules:\n  - path_regex: elsewhere/.*\\.json$\n    age: ${recipient()}\n`);

  expect((await failureOf(storeValue(office.dir, "secrets/provided/notes.enc.json", "NOTES_TOKEN", Redacted.make(sentinel), { sops: "sops", identity: identity() }))).message)
    .toBe("no creation rule in .sops.yaml covers secrets/provided/notes.enc.json: add one whose path_regex matches it, naming this machine's age recipient (age-keygen -y <identity> prints it), as office setup writes; nothing was written");
  expect(existsSync(join(office.dir, "secrets/provided/notes.enc.json"))).toBe(false);
});

const check = () => definition.check!({ office: inputs([]).office, entries, settings, machineData: office.machineData, host, machine: fakeMachine() } satisfies CheckInputs<Settings>);

test("check warns of each declared secret that isn't provided and each stored one nothing declares, a removed package's whole store included, and fails a store this machine can't decrypt", async () => {
  expect(await run(check())).toEqual([
    { level: "warning", message: "package notes's secret NOTES_TOKEN is not provided; run: office secrets set notes NOTES_TOKEN" },
    { level: "warning", message: "the office's secret ROUTER_PASSWORD is not provided; run: office secrets set office ROUTER_PASSWORD" },
  ]);

  await store("notes", "NOTES_TOKEN", sentinel);
  await store("notes", "NOTES_GONE", other);
  await store("office", "ROUTER_PASSWORD", "router secret");
  // A package the office no longer selects left its store behind; a stray file in the folder isn't a store.
  await store("removed-pkg", "REMOVED_PKG_KEY", other);
  writeFileSync(join(office.dir, "secrets/provided/notes.txt"), "kept by hand\n");
  expect(await run(check())).toEqual([
    { level: "warning", message: "secrets/provided/notes.txt isn't an owner's store (<package>.enc.json, or office.enc.json); move it out of secrets/provided/" },
    { level: "warning", message: "package notes's secret NOTES_GONE is stored but nothing declares it; run: office secrets remove notes NOTES_GONE" },
    { level: "warning", message: "package removed-pkg's secret REMOVED_PKG_KEY is stored but nothing declares it; run: office secrets remove removed-pkg REMOVED_PKG_KEY" },
  ]);
  rmSync(join(office.dir, "secrets/provided/notes.txt"));

  // Another machine's office file, encrypted to an identity this one doesn't have.
  rmSync(join(office.dir, "secrets/provided/office.enc.json"));
  sopsConfig(office.dir, recipient(join(office.state, "elsewhere.txt")));
  await store("office", "ROUTER_PASSWORD", "router secret");
  const problems = await run(check());

  expect(problems).toContainEqual({ level: "failed", message: "the office's secrets in secrets/provided/office.enc.json can't be decrypted here: this machine has no age identity for it; on a machine that can decrypt it, add this machine's recipient (age-keygen -y <identity>) to .sops.yaml and run: sops updatekeys secrets/provided/office.enc.json" });
  expect(JSON.stringify(problems)).not.toContain(sentinel);
});
