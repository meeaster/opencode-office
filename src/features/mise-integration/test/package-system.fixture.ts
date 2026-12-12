// The office the package-system test files share: each file calls systemOffice() once, at the top
// level, so each of its tests gets its own office folder and home on a supported platform.
import { afterEach, beforeEach } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { machineFixture, write } from "../../../../test/support/machine.fixture.ts";
import { readUnit, unitPackage, writeUnit } from "../../../../test/support/typed-unit.ts";
import { publishedView } from "../../../gather.ts";
import { systemPlatformVariable } from "../../../lib/env.ts";
import type { Recipe } from "../../../../packages/mise-integration/handles.ts";
import { fragmentNotes } from "../delivery.ts";
import { settingsSchema } from "../../../../test/support/test-package.ts";
import { run } from "../../../../test/support/effect.ts";

export { write };

export let dir: string;

export let office: string;

export function systemOffice(): void {
  const savedPlatform = process.env[systemPlatformVariable];

  const fixture = machineFixture({ scratchHome: true });

  beforeEach(() => {
    ({ dir, office } = fixture);
    process.env[systemPlatformVariable] = "ubuntu-24.04-amd64-wsl";
  });

  afterEach(() => {
    process.env[systemPlatformVariable] = savedPlatform;
  });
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
  unitPackage(office, "demo", `{
    settings: ${schema},
    setup: ctx => Effect.gen(function* () {
      if (ctx.settings.host) yield* mise.installs.add(ctx, { name: "install", description: "Demo", destination: "~/.local/bin/demo", ready: "~/.local/bin/demo", script: "scripts/install.ts", executable: true });
      yield* mise.recipes.add(ctx, ${JSON.stringify(system)});
    }),
  }`, 'import { mise } from "@office/core/mise-integration/handles";', ["mise-integration"]);
  write(join(office, "packages/demo/scripts/install.ts"), "");
  write(join(office, "packages/demo/scripts/prepare.sh"), "");
  write(join(office, "packages/demo/system/bootstrap.toml"), '# Demo\'s packages.\n[bootstrap.packages]\n"apt:demo-browser" = "latest"\n\n[bootstrap.files."/etc/demo.conf"]\nos = "linux"\ncontent = "on\\n"\n');
}

export const on = { system: true };

export function mode(settings: { host?: boolean; system?: boolean } = {}, other = false): void {
  const packages = [{ name: "demo", settings }];
  if (other) {
    packages.push({ name: "other", settings: on });
  }
  writeUnit(office, { packages });
}

/** demo's fragment, or "" when it has none. */
export const fragment = () => (existsSync(join(office, ".office/mise/demo.toml")) ? readFileSync(join(office, ".office/mise/demo.toml"), "utf8") : "");

export async function notes() {
  const { office: loaded, gather } = await readUnit(office);
  const item = publishedView(loaded, gather).packages.find((candidate) => candidate.entry.name === "demo");

  if (item === undefined) {
    throw new Error("demo isn't installed");
  }

  return run(fragmentNotes(loaded, item));
}
