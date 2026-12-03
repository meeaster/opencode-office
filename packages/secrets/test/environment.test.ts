// Environment secrets (`env: true`): kept in the file secrets.server names, which get, remove,
// list and check read from its plain key names, beside the provided and generated ones.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Redacted } from "effect";
import type { CheckInputs, CommandInputs, Entries, OfficeInfo } from "@office/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import definition from "../office.ts";
import { readEntries } from "../../../src/gather.ts";
import type { Settings } from "../declared.ts";
import { secrets } from "../handles.ts";
import type { Generated, Provided } from "../handles.ts";
import { storeValue } from "../store.ts";
import { identity, recipient, sopsConfig, sopsDecrypt, sopsOffice } from "./sops.fixture.ts";

let office: Awaited<ReturnType<typeof sopsOffice>>;

beforeEach(async () => {
  office = await sopsOffice();
});

afterEach(() => {
  rmSync(office.dir, { recursive: true, force: true });
  rmSync(office.state, { recursive: true, force: true });
});

const server = "secrets/server.enc.json";
const generated: Generated = { name: "NOTES_KEY", generate: "hex", bytes: 16 };
const provided: Provided = { name: "NOTES_TOKEN", label: "Notes token" };
const injected: Provided = { name: "NOTES_HOST", label: "Notes host", env: true };
const entries: Entries = registry => readEntries([generated, provided, injected].map(value => ({ id: secrets.id, value, owner: "notes", namespace: "notes", settings: {}, folder: "", root: "" })), registry);
const settings: Settings = { entries: [{ name: "ROUTER_PASSWORD", label: "Router admin password" }, { name: "HA_PATH", label: "Home Assistant path", env: true }] };
const managed: OfficeInfo = { dir: "", name: "test", mode: "managed-host", launcher: "office", serverSecrets: server };

function inputs(args: Array<string>, info: Partial<OfficeInfo> = {}): CommandInputs<Settings> {
  const refuse = () => Effect.die("not in these tests");

  return { office: { ...managed, dir: office.dir, ...info }, machineData: office.machineData, entries, settings, args, replaceSetting: refuse, updateExcluded: refuse };
}

const command = (name: string, args: Array<string>, info: Partial<OfficeInfo> = {}) => {
  const declared = definition.commands![`secrets ${name}`];

  return declared.result ? declared.result(inputs(args, info)) : declared.run!(inputs(args, info)).pipe(Effect.as(""));
};

const store = (file: string, name: string, value: string) => run(storeValue(office.dir, file, name, Redacted.make(value), { sops: "sops", identity: identity() }));

// SAFETY: the secrets package's check reads only office, entries, settings and machineData.
const check = (info: Partial<OfficeInfo> = {}) => definition.check!({ office: inputs([], info).office, entries, settings, machineData: office.machineData } as CheckInputs<Settings>);

const marker = "envq8w2-never-shown";

test("list shows every secret's owner, kind and state, the office's first, with the command that fixes it, and never a value", async () => {
  expect(await run(command("list", []))).toBe([
    "OWNER   NAME             KIND         STATE",
    "office  ROUTER_PASSWORD  provided     missing  office secrets set office ROUTER_PASSWORD",
    "office  HA_PATH          environment  missing  office secrets set office HA_PATH",
    "notes   NOTES_KEY        generated    missing  office up",
    "notes   NOTES_TOKEN      provided     missing  office secrets set notes NOTES_TOKEN",
    "notes   NOTES_HOST       environment  missing  office secrets set notes NOTES_HOST",
  ].join("\n"));

  mkdirSync(join(office.machineData, "generated"), { recursive: true });
  writeFileSync(join(office.machineData, "generated/notes.env"), `NOTES_KEY=${marker}\n`);
  await store(server, "HA_PATH", marker);
  await store(server, "LEGACY_THING", marker);
  await store("secrets/provided/notes.enc.json", "NOTES_TOKEN", marker);
  await store("secrets/provided/notes.enc.json", "NOTES_OLD", marker);

  const listed = await run(command("list", []));

  expect(listed).toBe([
    "OWNER   NAME             KIND         STATE",
    "office  ROUTER_PASSWORD  provided     missing     office secrets set office ROUTER_PASSWORD",
    "office  HA_PATH          environment  set",
    "notes   NOTES_KEY        generated    set",
    "notes   NOTES_TOKEN      provided     set",
    "notes   NOTES_HOST       environment  missing     office secrets set notes NOTES_HOST",
    "notes   NOTES_OLD        provided     undeclared  office secrets remove notes NOTES_OLD",
    "—       LEGACY_THING     environment  undeclared  office secrets remove office LEGACY_THING",
  ].join("\n"));
  expect(await run(command("list", ["--env"]))).toBe([
    "OWNER   NAME          KIND         STATE",
    "office  HA_PATH       environment  set",
    "notes   NOTES_HOST    environment  missing     office secrets set notes NOTES_HOST",
    "—       LEGACY_THING  environment  undeclared  office secrets remove office LEGACY_THING",
  ].join("\n"));
  // --env reads only the server's file: an unreadable generated file doesn't stop it.
  writeFileSync(join(office.machineData, "generated/notes.env"), "");
  chmodSync(join(office.machineData, "generated/notes.env"), 0);
  expect(String(await run(command("list", ["--env"])))).toContain("office  HA_PATH       environment  set");
  expect((await failureOf(command("list", ["--all"]))).message).toBe("usage: office secrets list [--env]");
});

test("list shows a store this machine can't decrypt as locked", async () => {
  await store(server, "HA_PATH", marker);
  sopsConfig(office.dir, recipient(join(office.state, "elsewhere.txt")));
  await store("secrets/provided/notes.enc.json", "NOTES_TOKEN", marker);

  const listed = String(await run(command("list", [])));

  expect(listed).toContain("notes   NOTES_TOKEN      provided     locked");
  expect(listed).toContain("office  HA_PATH          environment  set");
});

test("get and remove reach an environment secret in the server's file; removing its last value leaves a file that still decrypts", async () => {
  await store(server, "HA_PATH", marker);
  await store(server, "LEGACY_THING", "legacy");
  await store("secrets/provided/office.enc.json", "ROUTER_PASSWORD", "router");
  const kept = JSON.parse(readFileSync(join(office.dir, server), "utf8")).HA_PATH;

  expect(await run(command("get", ["office", "HA_PATH"]))).toEqual({ exact: marker });
  // Undeclared, it is the server's file's when the office's own store doesn't hold it.
  expect(await run(command("remove", ["office", "LEGACY_THING"]))).toBe(`removed office LEGACY_THING from ${server}. Restart pending: run office up --upgrade to apply.`);
  expect(JSON.parse(readFileSync(join(office.dir, server), "utf8")).HA_PATH).toBe(kept);
  expect(await run(command("remove", ["office", "HA_PATH"]))).toBe(`removed office HA_PATH from ${server}. Restart pending: run office up --upgrade to apply.`);
  expect(sopsDecrypt(office.dir, server)).toEqual({});
  expect((await failureOf(command("remove", ["office", "HA_PATH"]))).message).toBe(`office: HA_PATH isn't stored in ${server}`);
  expect(sopsDecrypt(office.dir, "secrets/provided/office.enc.json")).toEqual({ ROUTER_PASSWORD: "router" });
});

test("without secrets.server, set refuses an environment secret before reading a value and get names the file to add", async () => {
  const unset = { serverSecrets: undefined };

  expect((await failureOf(command("set", ["office", "HA_PATH"], unset))).message).toBe("office.yaml names no secrets.server file, so an environment secret has nowhere to go: add secrets.server: secrets/server.enc.json under secrets:; nothing was stored");
  expect((await failureOf(command("set", ["notes", "NOTES_HOST"], { ...unset, mode: "host" }))).message).toContain("under secrets: (it needs opencode.managed: true); nothing was stored");
  expect((await failureOf(command("get", ["office", "HA_PATH"], unset))).message).toContain("office.yaml names no secrets.server file");
});

test("check warns of an environment secret that isn't in the server's file and of a key there nothing declares; without a server to receive it, of the declaration", async () => {
  await store(server, "HA_PATH", marker);
  await store(server, "LEGACY_THING", marker);
  await store("secrets/provided/office.enc.json", "ROUTER_PASSWORD", marker);
  await store("secrets/provided/notes.enc.json", "NOTES_TOKEN", marker);

  expect(await run(check())).toEqual([
    { level: "warning", message: "package notes's secret NOTES_HOST is not provided; run: office secrets set notes NOTES_HOST" },
    { level: "warning", message: `${server} holds LEGACY_THING, which nothing declares; run: office secrets remove office LEGACY_THING, or declare it with env: true` },
  ]);
  expect(await run(check({ serverSecrets: undefined }))).toEqual([
    { level: "warning", message: "package notes's secret NOTES_HOST is declared env: true, but office.yaml names no secrets.server file to keep it in: add secrets.server: secrets/server.enc.json under secrets:" },
    { level: "warning", message: "the office's secret HA_PATH is declared env: true, but office.yaml names no secrets.server file to keep it in: add secrets.server: secrets/server.enc.json under secrets:" },
  ]);
  expect(await run(check({ serverSecrets: undefined, mode: "host" }))).toEqual([
    { level: "warning", message: "package notes's secret NOTES_HOST is declared env: true, but opencode.managed is off, so no server receives it" },
    { level: "warning", message: "the office's secret HA_PATH is declared env: true, but opencode.managed is off, so no server receives it" },
  ]);
});

test("a YAML server file works the same: its keys are read without decrypting, and a new one is written as YAML", async () => {
  const yaml = { serverSecrets: "secrets/server.enc.yaml" };

  await store("secrets/server.enc.yaml", "HA_PATH", marker);
  await store("secrets/server.enc.yaml", "LEGACY_THING", "legacy");
  // SOPS quotes a key YAML would read as a boolean.
  await store("secrets/server.enc.yaml", "YES", "yes");
  expect(readFileSync(join(office.dir, "secrets/server.enc.yaml"), "utf8")).toContain('"YES": ENC[');
  expect(readFileSync(join(office.dir, "secrets/server.enc.yaml"), "utf8")).toStartWith("HA_PATH: ENC[");
  expect(String(await run(command("list", ["--env"], yaml)))).toContain("office  HA_PATH       environment  set");
  expect(await run(command("get", ["office", "HA_PATH"], yaml))).toEqual({ exact: marker });
  expect(String(await run(command("list", ["--env"], yaml)))).toContain("—       YES           environment  undeclared  office secrets remove office YES");
  await run(command("remove", ["office", "LEGACY_THING"], yaml));
  await run(command("remove", ["office", "YES"], yaml));
  expect(sopsDecrypt(office.dir, "secrets/server.enc.yaml")).toEqual({ HA_PATH: marker });
});

test("a server file outside the office is refused before anything reads or changes it", async () => {
  const outside = { serverSecrets: "../elsewhere.enc.json" };

  expect((await failureOf(command("get", ["office", "HA_PATH"], outside))).message).toBe("secret/config sources must be relative paths inside the office");
  expect((await failureOf(command("remove", ["office", "HA_PATH"], outside))).message).toBe("secret/config sources must be relative paths inside the office");
});
