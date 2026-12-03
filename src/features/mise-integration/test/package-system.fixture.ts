// The office the package-system test files share: each file calls systemOffice() once, at the top
// level, so each of its tests gets its own office folder and home on a supported platform.
import { afterEach, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gatherPackages } from "../../../gather.ts";
import { systemPlatformVariable } from "../../../lib/env.ts";
import type { Recipe } from "../../../../packages/mise-integration/handles.ts";
import { fragmentNotes } from "../delivery.ts";
import { definitionText, settingsSchema, writePackage } from "../../../../test/support/test-package.ts";
import { run } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";

export let dir: string;

export let office: string;

export function systemOffice(): void {
  const savedPlatform = process.env[systemPlatformVariable];

  const savedHome = process.env.HOME;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "office-package-system-"));
    office = join(dir, "office");
    process.env.HOME = join(dir, "home");
    process.env[systemPlatformVariable] = "ubuntu-24.04-amd64-wsl";
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    process.env[systemPlatformVariable] = savedPlatform;
    process.env.HOME = savedHome;
  });
}

export function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The ready path a test creates to stand for the setup having been applied. */
export const ready = () => join(dir, "root/usr/bin/demo-browser");

export function recipe(overrides: Partial<Recipe> = {}): Recipe {
  return {
    name: "demo", setting: "system", description: "Demo Browser from the distribution",
    platforms: ["ubuntu-24.04-amd64-wsl", "debian-13-arm64"], prepare: "scripts/prepare.sh",
    bootstrap: "system/bootstrap.toml", ready: [ready()], env: { DEMO_BROWSER: "/usr/bin/demo-browser" },
    ...overrides,
  };
}

/** A local package `demo` with an install switched by `host` and a recipe switched by `system`. */
export function demo(system = recipe(), schema = settingsSchema({ host: true, system: false })): void {
  writePackage(join(office, "packages/demo/office.ts"), definitionText(`{
    settings: ${schema},
    setup: ctx => Effect.gen(function* () {
      if (ctx.settings.host) yield* installs.add(ctx, { name: "install", description: "Demo", destination: "~/.local/bin/demo", ready: "~/.local/bin/demo", script: "scripts/install.ts", executable: true });
      yield* recipes.add(ctx, ${JSON.stringify(system)});
    }),
  }`, `
    const installs = Registry.define({ id: "mise-integration.installs", schema: Schema.Struct({}) });
    const recipes = Registry.define({ id: "mise-integration.recipes", schema: Schema.Struct({}) });
  `));
  write(join(office, "packages/demo/scripts/install.ts"), "");
  write(join(office, "packages/demo/scripts/prepare.sh"), "");
  write(join(office, "packages/demo/system/bootstrap.toml"), '# Demo\'s packages.\n[bootstrap.packages]\n"apt:demo-browser" = "latest"\n\n[bootstrap.files."/etc/demo.conf"]\nos = "linux"\ncontent = "on\\n"\n');
}

/** office.yaml listing demo with `settings` (YAML under its entry). */
export function mode(settings = ""): void {
  const opencode = "opencode:\n  mode: host\n  url: http://127.0.0.1:49999\n";

  write(join(office, "office.yaml"), `name: t\n${opencode}packages:\n  - name: demo\n${settings}`);
}

export const on = "    settings:\n      system: true\n";

/** demo's fragment, or "" when it has none. */
export const fragment = () => (existsSync(join(office, ".office/mise/demo.toml")) ? readFileSync(join(office, ".office/mise/demo.toml"), "utf8") : "");

export async function notes() {
  const loaded = await readOffice(office);
  const item = (await run(gatherPackages(loaded, { machine: true }))).packages.find((candidate) => candidate.entry.name === "demo");

  if (item === undefined) {
    throw new Error("demo isn't installed");
  }

  return run(fragmentNotes(loaded, item));
}
