import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { Schema } from "effect";

import { driftMessage, driftOf, readRecord, resolveIn, type AppliedRecord } from "../../../packages/tools/applied.ts";
import type { Requirement } from "../../../packages/tools/handles.ts";
import { canonicalJson, readAppliedSettings } from "../../../sdk/applied-settings-legacy.ts";
import type { GatheredPackage } from "../../gather.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { type Office, OfficeError } from "../../office.ts";
import { decode } from "../../parse.ts";
import { progress, say, stream, warn } from "../../report/index.ts";
import { projectionPath, toolsState } from "./applied.ts";

const Receipt = Schema.Record(Schema.String, Schema.String);

function receiptAt(office: string, owner: string) {
  const data = join(office, ".office/data", owner);

  for (const directory of [join(office, ".office"), join(office, ".office/data"), data]) {
    const info = lstatSync(directory, { throwIfNoEntry: false });

    if (info !== undefined && !info.isDirectory()) throw new Error(`${directory} is a link or not a folder`);
  }

  const path = join(data, ".postinstall.json");
  const info = lstatSync(path, { throwIfNoEntry: false });

  if (info !== undefined && !info.isFile()) throw new Error(`${path} is a link or not a regular file`);

  const keys = new Map<string, string>();

  if (info !== undefined) {
    try {
      const saved = decode(Receipt, JSON.parse(readFileSync(path, "utf8")));

      if (!saved.ok) throw new Error(saved.errors.join("; "));

      for (const [tool, key] of Object.entries(saved.value)) keys.set(tool, key);
    } catch (error) {
      throw new Error(`${path} can't be read as a postinstall receipt; move it aside and retry`, { cause: error });
    }
  }

  return { data, path, keys };
}

function scriptInside(root: string, script: string): string {
  const path = realpathSync(join(root, script));
  const rest = relative(realpathSync(root), path);

  if (rest === "" || rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest) || !statSync(path).isFile()) throw new Error(`${script} must be a file inside its package`);

  return path;
}

function ready(record: AppliedRecord, state: string, requirement: Requirement, bin: string) {
  const executable = resolveIn(record, { name: requirement.name, minimum: requirement.minimum, bin }, state);

  if (executable.status === "ready") return executable;

  if (executable.status === "drifted") throw new Error(executable.message);

  throw new Error(`${requirement.name} (${bin}) at ${requirement.minimum} or newer isn't applied; run office up${executable.status === "upgrade-pending" ? " --upgrade" : ""}`);
}

function checkedRecord(office: Office) {
  const state = toolsState(office);
  const record = readRecord(state);
  const projection = projectionPath(office);
  const names = new Set(lstatSync(projection, { throwIfNoEntry: false }) === undefined ? [] : readdirSync(projection));

  for (const [name, tool] of Object.entries(record.tools)) {
    for (const [bin, executable] of Object.entries(tool.bin)) {
      const drift = driftOf(state, bin, executable);

      if (drift !== undefined) throw new Error(driftMessage(name, tool.version, drift, state));
      const link = join(projection, bin);

      if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(link) !== executable.path) throw new Error(`${link} no longer points to the applied ${bin}; restore the link before running postinstall scripts`);
      names.delete(bin);
    }
  }

  if (names.size) throw new Error(`${projection} contains unrecorded executables: ${[...names].join(", ")}`);

  return record;
}

function writeReceipt({ path, keys }: ReturnType<typeof receiptAt>) {
  atomicWrite(path, `${JSON.stringify(Object.fromEntries(keys), null, 2)}\n`);
}

async function runScript(office: Office, record: AppliedRecord, item: GatheredPackage, requirement: Requirement, script: string, force: boolean) {
  const owner = item.entry.name;
  const tool = ready(record, toolsState(office), requirement, requirement.bin[0]);
  const path = scriptInside(item.dir, script);
  const settings = readAppliedSettings(office.dir, owner);
  const key = createHash("sha256").update(canonicalJson([tool.version, tool.identity, settings])).update(readFileSync(path)).digest("hex");
  const receipt = receiptAt(office.dir, owner);
  const previous = receipt.keys.get(requirement.name);

  if (!force && previous === key) return;

  let runner = "bash";

  if (extname(script) === ".ts") {
    const bun = item.claims.required.find(tool => (tool.name === "bun" || tool.name === "core:bun") && tool.bin.includes("bun"));

    if (bun === undefined) throw new Error("a .ts postinstall needs this package to require bun");
    runner = ready(record, toolsState(office), bun, "bun").path;
  }

  // A failed forced refresh must be eligible for the next ordinary run.
  if (previous === key) {
    receipt.keys.delete(requirement.name);
    writeReceipt(receipt);
  }

  mkdirSync(receipt.data, { recursive: true });
  progress(`running package ${owner}'s postinstall for ${requirement.name}`);

  const result = await stream(runner, [path], {
    cwd: office.dir,
    env: {
      ...process.env,
      PATH: [projectionPath(office), process.env.PATH].filter(Boolean).join(":"),
      OFFICE_TOOL: tool.path,
      OFFICE_ROOT: office.dir,
      OFFICE_PACKAGE_DATA: receipt.data,
    },
  });

  if (result.status !== 0) {
    const detail = result.stderr.trim().split(/\r?\n/).at(-1);

    throw new Error(`exited ${result.status}${detail ? `: ${detail}` : ""}`);
  }

  const updated = receiptAt(office.dir, owner);

  updated.keys.set(requirement.name, key);
  writeReceipt(updated);
  say(`package ${owner}: tool ${requirement.name} ${tool.version} postinstall ran ${script}`);
}

/** Runs declared host hooks after tool application or on demand. Each failed hook can be retried. */
export async function runToolPostinstalls(office: Office, packages: readonly GatheredPackage[], { owner, force = false }: { owner?: string; force?: boolean } = {}): Promise<ReadonlySet<string>> {
  const failed = new Set<string>();

  if (office.opencode.mode !== "host") return failed;

  const hooks = packages.flatMap(item => {
    if (owner !== undefined && item.entry.name !== owner) return [];

    return item.claims.required.flatMap(requirement => requirement.postinstall === undefined ? [] : [{ item, requirement, script: requirement.postinstall }]);
  });

  if (!hooks.length) {
    if (owner !== undefined) throw new OfficeError(`package ${owner} has no tool postinstall in this office`);

    return failed;
  }

  let record;

  try {
    record = checkedRecord(office);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    warn(`no tool postinstall ran: ${reason}`);

    return new Set(hooks.map(({ item }) => item.entry.name));
  }

  for (const { item, requirement, script } of hooks) {
    try {
      await runScript(office, record, item, requirement, script, force);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      warn(`package ${item.entry.name}: tool ${requirement.name} postinstall ${script} failed: ${reason}`);
      failed.add(item.entry.name);
    }
  }

  return failed;
}
