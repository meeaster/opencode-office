// `office secrets list`: every secret the office declares or keeps, its kind and its state, read
// from the stores' plain key names and the generated env files. A store is decrypted only to tell
// whether this machine can; no value is ever shown.
import { Effect, Option, Result } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Command } from "@office/core/sdk";
import { toolsOf } from "./commands.ts";
import { declaredSecrets, officeOwner } from "./declared.ts";
import type { Settings } from "./declared.ts";
import { generatedFile, readGenerated } from "./generated.ts";
import { isEnvironment, isGenerated } from "./handles.ts";
import { decrypts, ownerFile, storedNames, storedOwners } from "./store.ts";

type Kind = "environment" | "provided" | "generated";

type State = "set" | "missing" | "undeclared" | "locked";

type Row = { readonly owner: string; readonly name: string; readonly kind: Kind; readonly state: State; readonly next?: string };

/** The owner `list` shows for a server key nothing declares. */
const nobody = "—";

/** What a store holds by name, and whether this machine can't decrypt it. */
type Store = { readonly names: ReadonlyArray<string>; readonly locked: boolean };

const setCommand = (owner: string, name: string) => `office secrets set ${owner} ${name}`;

const removeCommand = (owner: string, name: string) => `office secrets remove ${owner} ${name}`;

/** The rows as aligned columns under a heading; a row's next command follows its state. */
function table(rows: ReadonlyArray<Row>): string {
  const lines = [["OWNER", "NAME", "KIND", "STATE", ""], ...rows.map(row => [row.owner, row.name, row.kind, row.state, row.next ?? ""])];
  const widths = [0, 1, 2, 3].map(column => Math.max(...lines.map(line => line[column].length)));

  return lines.map(line => line.map((cell, column) => column < 4 ? cell.padEnd(widths[column]) : cell).join("  ").trimEnd()).join("\n");
}

/** The office's rows first and server keys nobody declares last; every other owner where it first appears. */
function ordered(rows: ReadonlyArray<Row>): Array<Row> {
  const owners = [...new Set(rows.map(row => row.owner))];
  const rank = (owner: string) => owner === officeOwner ? -1 : owner === nobody ? owners.length : owners.indexOf(owner);

  return rows.toSorted((a, b) => rank(a.owner) - rank(b.owner));
}

export const list: Command<Settings> = {
  summary: "List every secret, its owner, kind (environment, provided, generated) and state, never a value",
  usage: "[--env]",
  result: ({ args, entries, settings, office, machineData }) => Effect.gen(function* () {
    if (args.length > 1 || (args.length === 1 && args[0] !== "--env")) {
      return yield* new PackageError({ message: "usage: office secrets list [--env]" });
    }
    const onlyEnvironment = args[0] === "--env";
    const all = declaredSecrets(entries, settings);
    // With --env, only environment declarations and the server's file are read.
    const declared = onlyEnvironment ? all.filter(entry => isEnvironment(entry.secret)) : all;
    const tools = yield* Effect.result(toolsOf(office.dir, machineData));
    const stores = new Map<string, Store>();

    const store = Effect.fnUntraced(function* (file: string) {
      const known = stores.get(file);

      if (known !== undefined) {
        return known;
      }
      const names = yield* Effect.result(storedNames(office.dir, file));

      const read: Store = Result.isFailure(names)
        ? { names: [], locked: true }
        : Option.isNone(names.success)
          ? { names: [], locked: false }
          : { names: names.success.value, locked: Result.isFailure(tools) || !(yield* decrypts(office.dir, file, tools.success)) };

      stores.set(file, read);

      return read;
    });

    const stateIn = Effect.fnUntraced(function* (file: string | undefined, owner: string, name: string) {
      const held = file === undefined ? { names: [], locked: false } : yield* store(file);

      if (held.locked) {
        return { state: "locked" } as const;
      }

      return held.names.includes(name) ? { state: "set" } as const : { state: "missing", next: setCommand(owner, name) } as const;
    });

    const rows: Array<Row> = [];

    for (const { owner, secret } of declared) {
      if (isGenerated(secret)) {
        const values = yield* readGenerated(generatedFile(machineData, owner));

        rows.push(Object.hasOwn(values, secret.name) ? { owner, name: secret.name, kind: "generated", state: "set" } : { owner, name: secret.name, kind: "generated", state: "missing", next: "office up" });
      } else if (isEnvironment(secret)) {
        rows.push({ owner, name: secret.name, kind: "environment", ...yield* stateIn(office.serverSecrets, owner, secret.name) });
      } else {
        rows.push({ owner, name: secret.name, kind: "provided", ...yield* stateIn(ownerFile(owner), owner, secret.name) });
      }
    }

    const owners = onlyEnvironment ? new Set<string>() : new Set([...declared.map(entry => entry.owner), ...(yield* storedOwners(office.dir)).owners]);

    for (const owner of owners) {
      const kept = new Set(declared.filter(entry => entry.owner === owner && !isGenerated(entry.secret) && !isEnvironment(entry.secret)).map(entry => entry.secret.name));

      for (const name of (yield* store(ownerFile(owner))).names) {
        if (!kept.has(name)) {
          rows.push({ owner, name, kind: "provided", state: "undeclared", next: removeCommand(owner, name) });
        }
      }
    }

    if (office.serverSecrets !== undefined) {
      const injected = new Set(declared.filter(entry => isEnvironment(entry.secret)).map(entry => entry.secret.name));

      for (const name of (yield* store(office.serverSecrets)).names) {
        if (!injected.has(name)) {
          rows.push({ owner: nobody, name, kind: "environment", state: "undeclared", next: removeCommand(officeOwner, name) });
        }
      }
    }

    return table(ordered(rows));
  }),
};
