import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { writeRuntimeLock } from "../../../../test/support/runtime-lock.ts";
import { executorEnvFile } from "../../../office.ts";
import type { Office } from "../../../office.ts";
import { resolveTools } from "../../../schema.ts";
import { forAdmission } from "../../tools/registry.ts";
import { installRegistryMise } from "../../tools/mise/pinned.ts";
import { fakeMise } from "../../../../test/support/mise.ts";
import { fakeGitHubReleases } from "../../../../test/support/github-releases.ts";
import { bootstrapOffice, commitIdentity } from "../bootstrap.ts";

const ask = () => Effect.die(new Error("unexpected prompt"));
let office: Office;
const source = 'throw new Error("owner entry already evaluated");\n';

beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-setup-"));
  writeFileSync(join(dir, "office.ts"), source);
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

test("first bootstrap needs consent and adds the default only to the bootstrap view", async () => {
  const error = await failureOf(bootstrapOffice(office, undefined, false));
  expectOfficeError(error, "--owner-email");
  expectOfficeError(error, 'Secrets({ executor_owner: "secrets/owner.enc.json" })');
  expectOfficeError(await failureOf(bootstrapOffice(office, () => Effect.succeed("no"), false)), "encrypted owner store");
  const accepted = await run(bootstrapOffice(office, () => Effect.succeed("yes"), false));
  expect(accepted.secrets).toEqual({ server: "secrets/server.enc.json", executor_owner: "secrets/executor-owner.enc.json" });
  expect(await run(bootstrapOffice(office, undefined, true))).toEqual(accepted);
  expect(office.secrets?.executor_owner).toBeUndefined();
  expect(commitIdentity(office)).toContain('git: { name: "Your Name", email: "you@example.com" }');
  expect(readFileSync(join(office.dir, "office.ts"), "utf8")).toBe(source);
});

test("a retry reuses the encrypted default, and an explicit path takes precedence", async () => {
  mkdirSync(join(office.dir, "secrets"));
  writeFileSync(join(office.dir, "secrets/executor-owner.enc.json"), "encrypted fixture");
  expect((await run(bootstrapOffice(office, undefined, false))).secrets?.executor_owner).toBe("secrets/executor-owner.enc.json");
  const configured = { ...office, secrets: { executor_owner: "secrets/custom.enc.json" } };
  expect(await run(bootstrapOffice(configured, undefined, true))).toMatchObject(configured);
});

test("token-only setup does not require an owner store even with an email", async () => {
  mkdirSync(office.state);
  writeFileSync(executorEnvFile(office), "EXECUTOR_TOKEN=fixture\n");
  expect(await run(bootstrapOffice(office, undefined, true))).toMatchObject(office);
});

test("even token-only setup requires matching runtime policies before asking or installing", async () => {
  mkdirSync(office.state);
  writeFileSync(executorEnvFile(office), "EXECUTOR_TOKEN=fixture\n");
  office.tools.runtimes.mise.minimumReleaseAge = "4d";
  expectOfficeError(await failureOf(bootstrapOffice(office, ask, true)), "mise; run office pin");
  rmSync(join(office.dir, "office.lock"));
  expectOfficeError(await failureOf(bootstrapOffice(office, ask, false)), "run office pin");
  expect(readFileSync(join(office.dir, "office.ts"), "utf8")).toBe(source);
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
