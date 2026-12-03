import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Queue, Result } from "effect";

import { parse } from "yaml";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { effectPluginContext, officePlugin, replacePackage, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import { composeProblems, spawnsLabel } from "../../../src/features/compose/services.ts";
import { EffectSettings, parseManifest, settingProperties, settingVariable } from "../../../src/loader/sources/manifest-schema.ts";
import definition from "../office.ts";
import { run } from "../../../test/support/effect.ts";

const packageDir = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "aws-emulator-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const composeText = readFileSync(join(packageDir, "compose.yaml"), "utf8");

type Compose = { services: { floci: { environment: Record<string, string>; networks: { default: { aliases: Array<string> } } } } };

const compose: Compose = parse(composeText);

// The loader reads an Effect definition's settings as their derived JSON Schema.
const manifest = parseManifest("aws-emulator", { ...definition, settings: definition.settings && new EffectSettings(definition.settings) });

test("office accepts the manifest and the compose file", () => {
  if (Result.isFailure(manifest)) {
    throw new Error(manifest.failure.join("\n"));
  }

  expect(manifest.success.namespace).toBe("floci");
  expect(composeProblems(manifest.success.namespace, composeText)).toEqual([]);
});

test("the spawns label is the namespace Floci labels what it starts with, so office down removes it", () => {
  if (Result.isFailure(manifest)) {
    throw new Error(manifest.failure.join("\n"));
  }

  expect(manifest.success.spawns?.label).toBe(`floci_namespace=${compose.services.floci.environment.FLOCI_DOCKER_RESOURCE_NAMESPACE}`);
  expect(spawnsLabel(manifest.success.spawns?.label ?? "", "personal")).toBe("floci_namespace=office-personal-floci");
});

test("the compose file uses only the package's settings and the office's name", () => {
  if (Result.isFailure(manifest)) {
    throw new Error(manifest.failure.join("\n"));
  }

  const { namespace, settings } = manifest.success;
  const used = new Set([...composeText.matchAll(/\$\{([A-Z0-9_]+)/g)].map((match) => match[1]));

  // source_reference reaches the compose file's environment too, but no service needs it.
  expect([...used].sort()).toEqual([...["port", "ui_port", "storage"].map(key => settingVariable(namespace, key)), "OFFICE_NAME"].sort());
  expect(Object.keys(settingProperties(settings)).sort()).toEqual(["port", "source_reference", "storage", "ui_port"]);
});

type Settings = { port: number; ui_port: number; storage: string };

const registered = { dispose: Effect.void };

/** The plugin started in an office that applied `packages`: its skill as each load would see it, and its reloads in order. */
async function started(office: string, packages: Parameters<typeof officePlugin>[2]) {
  const plugin = await officePlugin<Plugin.Plugin>("aws-emulator", office, packages);
  const reloads = Effect.runSync(Queue.unbounded<string | undefined>());
  let transform: ((editor: SkillEditor) => void) | undefined;

  const skill = () => {
    let content: string | undefined;

    transform?.(skillEditor(added => { content = added.content; }));

    return content;
  };

  const close = await startPlugin(plugin, effectPluginContext({
    skill: {
      transform: callback => Effect.sync(() => ((transform = callback), registered)),
      // The skill a reload would load, taken as the reload is asked for.
      reload: () => Effect.suspend(() => Queue.offer(reloads, skill())).pipe(Effect.asVoid),
    },
  }));

  /** The skill the next reload loaded. */
  const reloaded = () => Effect.runPromise(Queue.take(reloads).pipe(Effect.timeout("3 seconds")));

  return { skill, reloaded, pending: () => Effect.runSync(Queue.size(reloads)), close };
}

/** The skill as the plugin registers it, delivered to an office that applied these settings. */
async function registeredSkill(settings: Settings, office: string) {
  const plugin = await officePlugin<Plugin.Plugin>("aws-emulator", office, { "aws-emulator": settings });
  const added: Array<Skill.Info> = [];
  const close = await startPlugin(plugin, effectPluginContext({
    skill: { transform: callback => Effect.sync(() => (callback(skillEditor(skill => { added.push(skill); })), registered)), reload: () => Effect.void },
  }));

  await close();

  return added;
}

/** FLOCI_BASE_URL as Compose gives it to Floci for a port. */
function composeEndpoint(port: number): string {
  return compose.services.floci.environment.FLOCI_BASE_URL.replace("${FLOCI_PORT}", String(port));
}

test("the plugin registers the floci skill with this office's addresses", async () => {
  const skills = await registeredSkill({ port: 4566, ui_port: 4500, storage: "memory" }, join(scratch, "host"));

  expect(skills.map((skill) => String(skill.id))).toEqual(["floci"]);
  expect(String(skills[0].name)).toBe("floci");
  expect(skills[0].description).toStartWith("Run AWS CLI and SDK calls against the office's local AWS emulator");
  expect(String(skills[0].path)).toBe(join(scratch, "host/.office/packages/aws-emulator/skills/floci/SKILL.md"));
  expect(skills[0].content).toContain("- Endpoint: http://localhost.floci.io:4566\n");
  expect(skills[0].content).toContain("- Console: http://floci.localhost:4500\n");
  expect(skills[0].content).toContain("a restart of Floci starts empty");
  expect(skills[0].content).not.toContain("name: floci");
});

test("other ports give the endpoint Floci advertises and the console's own port, and kept state names its storage mode", async () => {
  const [skill] = await registeredSkill({ port: 14_566, ui_port: 14_500, storage: "hybrid" }, join(scratch, "ports"));

  expect(skill.content).toContain(`- Endpoint: ${composeEndpoint(14_566)}\n`);
  expect(skill.content).toContain("- Console: http://floci.localhost:14500\n");
  expect(skill.content).toContain("storage mode hybrid");
});

test("Floci advertises the endpoint name, which its service answers to on the compose network", () => {
  expect(composeEndpoint(4566)).toBe("http://localhost.floci.io:4566");
  expect(compose.services.floci.networks.default.aliases).toEqual(["localhost.floci.io"]);
  expect(compose.services.floci.environment.FLOCI_PORT).toBe("${FLOCI_PORT}");
});

test("the skill reloads when sync applies new settings for the package, not for another package or the same ones", async () => {
  const office = join(scratch, "watch");
  const settings = { port: 4566, ui_port: 4500, storage: "memory" };
  const session = await started(office, { "aws-emulator": settings, design: { port: 41_441 } });

  try {
    // As sync publishes: a whole new file renamed over the old one. Had another package's change
    // or the same values reloaded, that reload would come first, with the old port.
    await run(writeAppliedSnapshot(office, { "aws-emulator": settings, design: { port: 41_442 } }));
    await run(writeAppliedSnapshot(office, { "aws-emulator": { ...settings, port: 4600 }, design: { port: 41_442 } }));
    expect(await session.reloaded()).toContain("- Endpoint: http://localhost.floci.io:4600\n");
    expect(session.pending()).toBe(0);
  } finally {
    await session.close();
  }
});

test("a plugin linked before its settings are applied registers the skill once a sync applies them, and follows new skill text in a new package set", async () => {
  const office = join(scratch, "unapplied");
  // As a sync that couldn't fetch another package leaves a newly selected one: linked, with no entry.
  const session = await started(office, { office: {} });

  try {
    expect(session.skill()).toBeUndefined();

    await run(writeAppliedSnapshot(office, { "aws-emulator": { port: 4600, ui_port: 4500, storage: "memory" }, office: {} }));
    expect(await session.reloaded()).toContain("- Endpoint: http://localhost.floci.io:4600\n");

    // Only the skill's text changes, as in a new release of the package.
    replacePackage(office, "aws-emulator", folder => {
      const file = join(folder, "skills/floci/SKILL.md");

      writeFileSync(file, `${readFileSync(file, "utf8")}\nNew guidance.\n`);
    });
    expect(await session.reloaded()).toContain("New guidance.");
    expect(session.pending()).toBe(0);
  } finally {
    await session.close();
  }
});
