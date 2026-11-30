import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runtimeFolders } from "../host.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { run } from "../../../../test/support/effect.ts";

let dir: string;
const dataDir = process.env.MISE_DATA_DIR;

// mise's shims are found through MISE_DATA_DIR: point it into the test's folder, never the machine's.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-runtimes-"));
  process.env.MISE_DATA_DIR = join(dir, "mise");
});

afterEach(() => {
  if (dataDir === undefined) delete process.env.MISE_DATA_DIR;
  else process.env.MISE_DATA_DIR = dataDir;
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
  const mise = join(dir, "pinned/mise");

  mkdirSync(office);
  executable(join(installs, "node"), "#!/bin/sh\n");
  executable(join(hostFolders().miseShims, "node"), "#!/bin/sh\nexit 1\n");
  executable(mise, `#!/bin/sh\n[ "$1" = which ] && [ "$2" = node ] && [ "$PWD" = "${office}" ] && echo "${installs}/node" && exit 0\nexit 1\n`);

  expect(await run(runtimeFolders({ dir: office }, mise, { PATH: hostFolders().miseShims, HOME: dir }))).toEqual([installs]);
});
