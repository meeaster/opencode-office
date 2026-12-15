import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";

import { cron } from "../../../../packages/cron/handles.ts";
import { secrets } from "../../../../packages/secrets/handles.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { fakeMise, pinnedWorld } from "../../../../test/support/mise.ts";
import { gatherProject } from "../../../typed-gather.ts";

const core = resolve(import.meta.dir, "../../../..");
const explicit = "yield* Tools(); yield* MiseIntegration(); yield* OpenCode(); yield* Workspace(); yield* Cron();";

function project(program: string, files: Record<string, string> = {}) {
  return Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "typed-"));
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(root, { recursive: true, force: true })));
    const local = join(root, "packages/local");
    mkdirSync(join(root, "node_modules/@office"), { recursive: true });
    mkdirSync(local, { recursive: true });
    symlinkSync(core, join(root, "node_modules/@office/core"));
    symlinkSync(join(core, "node_modules/effect"), join(root, "node_modules/effect"));
    for (const [file, code] of Object.entries(files)) {
      mkdirSync(dirname(join(local, file)), { recursive: true });
      writeFileSync(join(local, file), code);
    }
    writeFileSync(join(root, "office.ts"), `
      import { Effect } from "effect";
      import { Office } from "@office/core";
      import { Standard } from "@office/core/standard";
      import { Tools } from "@office/core/tools";
      import { MiseIntegration } from "@office/core/mise-integration";
      import { OpenCode } from "@office/core/opencode";
      import { Workspace } from "@office/core/office";
      import { Cron } from "@office/core/cron";
      import { Secrets } from "@office/core/secrets";
      ${files["custom/index.ts"] ? 'import { Custom } from "./packages/local/custom/index.ts";' : ""}
      ${files["bad/index.ts"] ? 'import { Bad } from "./packages/local/bad/index.ts";' : ""}
      export default Office.define({ name: "studio" }, Effect.gen(function* () { ${program} }));
    `);
    return yield* gatherProject({
      root, minimumReleaseAgeHours: 24,
      collections: [{ name: "@office/core", folder: core, commit: "a".repeat(40) }, { name: "@team/custom", folder: local }],
    }).pipe(Effect.provide(fakeMise(pinnedWorld(join(root, "office.ts"))).layer));
  }).pipe(Effect.scoped);
}

test("a yielded preset projects the host config and gathers real registrations in order", async () => {
  const result = await run(project(`yield* Standard({
    tools: { sfw: { pin: "1.2.3", enabled: false }, ages: { office: "7d" } },
    opencode: { server: { url: "http://localhost:1234" }, plugins: [{ name: "lint", repo: "https://example.org/lint.git" }] },
    secrets: { server: "secrets/server.enc.json" },
  })`));
  const { office, gather } = result;
  expect([...gather.selected]).toEqual(["tools", "mise-integration", "opencode", "office", "references", "seeds", "cron", "systemd", "secrets"]);
  expect(office.opencode?.containerUrl).toBe("http://host.docker.internal:1234");
  expect(office.plugins[0]?.url).toBe("https://example.org/lint.git");
  expect(office.secrets?.server).toBe("secrets/server.enc.json");
  expect(office.socketFirewall).toBe(false);
  expect(office.tools.runtimes.sfw.version).toBe("1.2.3");
  expect(office.tools.minimumReleaseAge).toBe("24h");
  expect(office.packages.find(item => item.name === "office")?.minimumReleaseAge).toBe("7d");
  expect(gather.entries(cron.jobs).map(row => row.owner)).toContain("office");
});

test("smaller selection: generated secrets retain ownership, inactive adapters stay unloaded", async () => {
  const result = await run(project(`yield* Custom(); ${explicit} yield* Secrets();`, {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      export const Custom = Package.declare(import.meta.url, {
        id: "custom", description: "local", integrations: { optional: "./bad.ts" }
      }, Package.define({ secrets: { CUSTOM_KEY: { generate: "hex", bytes: 32 } } }));`,
    "custom/bad.ts": 'throw new Error("dormant")',
  }));
  expect([...result.gather.selected]).toEqual(["custom", "tools", "mise-integration", "opencode", "office", "cron", "secrets"]);
  expect(result.gather.entries(secrets).map(row => [row.owner, row.value.name])).toContainEqual(["custom", "CUSTOM_KEY"]);
});

test("a wrapper cannot stand in for the selected declaration during replay", async () => {
  const { message } = await failureOf(project("yield* Standard(); yield* Custom();", {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      const inner = Package.declare(import.meta.url, { id: "custom", description: "local" }, Package.define({}));
      export function Custom() { return inner(); }`,
  }));
  expect(message).toContain("expected one Package.declare export");
});

test("an empty selection needs no canonical registries or office tool floors", async () => {
  const { office, gather } = await run(project(""));
  expect(gather.complete).toBe(true);
  expect([...gather.selected]).toEqual([]);
  expect(office.opencode).toBeUndefined();
  expect(office.socketFirewall).toBe(false);
  expect(office.tools.minimumReleaseAge).toBe("24h");
});

test("reports selected packages’ missing prerequisites before any setup", async () => {
  const { message } = await failureOf(project("yield* Workspace();"));
  expect(message).toContain("office requires tools");
  expect(message).toContain("office requires cron");
});

test("active adapters all load before the first setup", async () => {
  const { message } = await failureOf(project("yield* Custom(); yield* Standard(); yield* Bad();", {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      export const Custom = Package.declare(import.meta.url, { id: "custom", description: "local" },
        Package.define({ setup: () => { throw new Error("setup ran"); } }));`,
    "bad/index.ts": `import { Package } from "@office/core/sdk";
      export const Bad = Package.declare(import.meta.url, {
        id: "bad", description: "local", integrations: { cron: "./bad.ts" }
      }, Package.define({}));`,
    "bad/bad.ts": 'throw new Error("active adapter failed")',
  }));
  expect(message).toContain("active adapter failed");
  expect(message).not.toContain("setup ran");
});

test("rejects a same-ID substitute for the secrets policy even without additions", async () => {
  const { message } = await failureOf(project(`${explicit} yield* Custom();`, {
    "custom/index.ts": `import { Package, Registry } from "@office/core/sdk";
      import { Schema } from "effect";
      export const Custom = Package.declare(import.meta.url, { id: "secrets", description: "local" },
        Package.define({ setup: ctx => ctx.registry(Registry.define({ id: "secrets", schema: Schema.Unknown })) }));`,
  }));
  expect(message).toContain("secrets: expected the canonical registry");
});

test("active integrations see decoded settings and contribute under the base owner before the provider runs", async () => {
  const { access, gather } = await run(project("yield* Custom(); yield* Standard();", {
    "custom/index.ts": `import { Effect, Schema } from "effect";
      import { Package } from "@office/core/sdk";
      import { cron } from "@office/core/cron/handles";
      export const Custom = Package.declare(import.meta.url, {
        id: "custom", description: "local", access: "./access.ts", integrations: { cron: "./cron.ts" }
      }, Package.define({
        settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("digest"))) }),
        setup: ctx => cron.jobs.add(ctx, { name: "base", schedule: "0 5 * * *", script: "base.sh" })
      }));`,
    "custom/access.ts": `import { Package } from "@office/core/sdk";
      export default Package.access(({ label }) => [{ name: label, url: "https://example.org/content", access: "read" }]);`,
    "custom/cron.ts": `import { Package } from "@office/core/sdk";
      import { cron } from "@office/core/cron/handles";
      export default Package.integration()({
        setup: ctx => cron.jobs.add(ctx, { name: ctx.settings.label, schedule: "0 6 * * *", script: "digest.sh" })
      });`,
  }));
  expect(access).toContainEqual({ owner: "custom", name: "digest", url: "https://example.org/content", access: "read" });
  const jobs = gather.entries(cron.jobs).filter(row => row.owner === "custom");
  expect(jobs.map(row => row.value.name)).toEqual(["base", "digest"]);
  expect(jobs[0].folder).toEndWith("/packages/local/custom");
  expect(jobs[0].root).toEndWith("/.office/packages/custom");
});

test("a private Effect in the adapter scope fails before its module loads", async () => {
  const { message } = await failureOf(project("yield* Standard(); yield* Custom();", {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      export const Custom = Package.declare(import.meta.url, {
        id: "custom", description: "local", integrations: { cron: "./nested/cron.ts" }
      }, Package.define({}));`,
    "custom/nested/cron.ts": 'throw new Error("should not load")',
    "custom/nested/node_modules/effect/index.js": "export const Effect = { gen() {} };",
  }));
  expect(message).toContain("foreign Effect");
});

test("projection rejects age overrides for an omitted package and a server store without a listener", async () => {
  const age = await failureOf(project('yield* Standard({ tools: { ages: { github: "10d" } } });'));
  expect(age.message).toContain("tools.ages.github");
  const server = await failureOf(project('yield* Standard({ secrets: { server: "secrets/server.enc.json" } });'));
  expect(server.message).toContain("secrets.server");
});

test("a declaration outside the installed collections cannot contribute", async () => {
  const { message } = await failureOf(project("yield* Custom(); yield* Standard();", {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      export const Custom = Package.declare(new URL("../../../office.ts", import.meta.url).href,
        { id: "custom", description: "wrong origin" }, Package.define({}));`,
  }));
  expect(message).toContain("must be inside a directly installed collection");
});

test("command aliases conflict before setup", async () => {
  const { message } = await failureOf(project("yield* Custom(); yield* Standard();", {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      import { Effect } from "effect";
      export const Custom = Package.declare(import.meta.url, { id: "custom", description: "local" },
        Package.define({
          commands: { custom: { aliases: ["cron list"], summary: "custom", result: () => Effect.succeed("ok") } },
          setup: () => { throw new Error("setup ran"); },
        }));`,
  }));
  expect(message).toContain("command cron list claimed by both");
  expect(message).not.toContain("setup ran");
});

test("an office replacement must supply the CLI tool floors", async () => {
  const { message } = await failureOf(project("yield* Tools(); yield* MiseIntegration(); yield* OpenCode(); yield* Custom(); yield* Cron(); yield* Secrets();", {
    "custom/index.ts": `import { Package } from "@office/core/sdk";
      export const Custom = Package.declare(import.meta.url, { id: "office", description: "local" }, Package.define({}));`,
  }));
  expect(message).toContain("package office: must require age");
  expect(message).toContain("age-keygen");
});
