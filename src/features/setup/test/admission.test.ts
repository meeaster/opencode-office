import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { writeRuntimeLock } from "../../../../test/support/runtime-lock.ts";
import type { Office } from "../../../office.ts";
import { resolveTools } from "../../../schema.ts";
import { forAdmission } from "../../tools/registry.ts";
import { installRegistryMise } from "../../tools/mise/pinned.ts";
import { fakeMise } from "../../../../test/support/mise.ts";
import { fakeGitHubReleases } from "../../../../test/support/github-releases.ts";

let office: Office;

beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-setup-"));
  office = {
    name: "demo", dir, state: join(dir, "state"), opencode: undefined, git: undefined,
    tools: resolveTools({}), socketFirewall: true, plugins: [], packages: [],
    secrets: { server: "secrets/server.enc.json" },
  };
  await writeRuntimeLock(office);
});

afterEach(() => {
  rmSync(office.dir, { recursive: true, force: true });
});

test("setup --install-deps cannot install an unbound admission version before bootstrap", async () => {
  office.tools.runtimes.mise.version = "2026.11.15";
  const admission = await run(forAdmission(office));
  const mise = fakeMise();
  const github = fakeGitHubReleases({});
  const install = installRegistryMise(admission).pipe(Effect.provide([github.layer, mise.layer]));
  expectOfficeError(await failureOf(install), "mise; run office pin");
  expect(github.asked).toEqual([]);
  expect(mise.calls).toEqual([]);
});
