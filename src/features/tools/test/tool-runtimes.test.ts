import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { runtimeFolders } from "../host.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { run } from "../../../../test/support/effect.ts";
import { fakeMise } from "../../../../test/support/mise.ts";

let dir: string;
const saved = { MISE_DATA_DIR: process.env.MISE_DATA_DIR, PATH: process.env.PATH };

// mise's shims are found through MISE_DATA_DIR: point it into the test's folder, never the machine's.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-runtimes-"));
  process.env.MISE_DATA_DIR = join(dir, "mise");
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  rmSync(dir, { recursive: true, force: true });
});

function executable(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

test("on a host whose node only mise resolves, with nothing but mise's shims on PATH, the runtimes are the folders the office's mise names", async () => {
  const office = join(dir, "office");
  const installs = join(dir, "installs/node/26/bin");
  const mise = fakeMise({ resolved: { node: join(installs, "node") } });

  executable(join(hostFolders().miseShims, "node"), "#!/bin/sh\nexit 1\n");
  process.env.PATH = hostFolders().miseShims;

  expect(await run(runtimeFolders({ dir: office }, "/pinned/mise").pipe(Effect.provide(mise.layer)))).toEqual([installs]);
  expect(mise.calls).toEqual([{ operation: "resolve", args: ["/pinned/mise", office, "node"] }, { operation: "resolve", args: ["/pinned/mise", office, "pnpm"] }]);
});

test("a runtime mise doesn't resolve is the first on PATH outside mise's shims and the office's Socket Firewall wrappers; one the host has neither way is left out", async () => {
  const runtimes = join(dir, "runtimes");

  executable(join(hostFolders().miseShims, "pnpm"), "#!/bin/sh\nexit 1\n");
  executable(join(runtimes, "pnpm"), "#!/bin/sh\n");
  process.env.PATH = `${hostFolders().miseShims}:${runtimes}`;

  expect(await run(runtimeFolders({ dir }, "/pinned/mise").pipe(Effect.provide(fakeMise().layer)))).toEqual([runtimes]);
});
