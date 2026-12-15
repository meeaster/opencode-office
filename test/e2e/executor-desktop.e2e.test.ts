import { expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeExecutor } from "../../packages/executor/test/fake-executor.ts";
import { cargoXwin } from "../../packages/desktop/toolchain.ts";
import { installer } from "../support/typed-project.ts";
import { projectRegistry } from "../support/typed-registry.ts";
import { installFirewall, launchUnit, lifecycleProject } from "./lifecycle-project.fixture.ts";

test("Executor and Desktop share an office without OpenCode", async () => {
  using f = await lifecycleProject(true, true, true, [{
    short: cargoXwin.name, tool: cargoXwin.name, version: cargoXwin.minimum, bin: [cargoXwin.bin],
  }]);
  const executor = fakeExecutor();
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const origin = socket.url.origin;
  await socket.stop(true);
  const unit = "office-studio-pkg-desktop.api.service";
  const desktop = launchUnit(f, unit);
  try {
    // Only the Windows build is replaced: the unit runs Desktop's delivered serve.sh.
    cpSync(join(import.meta.dir, "../../packages/desktop"), join(f.dir, "packages/local"), {
      recursive: true, filter: path => !path.endsWith("/test"),
    });
    f.write("packages/local/build.ts", 'import { Effect } from "effect"; export const build = (_inputs: unknown) => Effect.void; export const open = build; export const uninstall = build;');
    for (const name of ["cargo", "rustup", "clang", "llvm-ar", "llvm-rc"]) {
      writeFileSync(join(f.bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    f.write("office.ts", `
      import { Effect } from "effect";
      import { Office } from "@office/core";
      import { Workspace } from "@office/core/office";
      import { Tools } from "@office/core/tools";
      import { Cron } from "@office/core/cron";
      import { Secrets } from "@office/core/secrets";
      import { Systemd } from "@office/core/systemd";
      import { MiseIntegration } from "@office/core/mise-integration";
      import { Executor } from "@office/core/executor";
      import { Desktop } from "./packages/local/declaration.ts";
      export default Office.define({ name: "studio", state: ${JSON.stringify(f.state)} }, Effect.gen(function* () {
        yield* Tools();
        yield* Cron({ overrides: { "package.office.upgrade-tools": { enabled: false } } });
        yield* Workspace(); yield* Secrets(); yield* Systemd(); yield* MiseIntegration();
        yield* Desktop({ port: ${new URL(origin).port} });
        yield* Executor({ port: ${new URL(executor.url).port} });
      }));
    `);
    const cli = async (...args: Array<string>) => {
      const child = Bun.spawn([f.exe, "--office", f.dir, ...args], {
        cwd: f.dir, env: { ...f.env, EXECUTOR_TOKEN: "fixture" }, stdout: "pipe", stderr: "pipe",
      });
      const [status, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      expect(status, args.join(" ") + "\n" + out + err).toBe(0);
      return out + err;
    };
    const manifest = JSON.parse(f.read("package.json"));
    manifest.devDependencies = JSON.parse(readFileSync(join(import.meta.dir, "../../template/office/package.json"), "utf8")).devDependencies;
    f.write("package.json", JSON.stringify(manifest));
    const registry = projectRegistry(f.root, true);
    const mise = join(f.bin, "mise");
    const shim = readFileSync(mise);
    try {
      installer(f.root, f.env, registry.url.origin, false);
      await cli("install", "--resolve");
    } finally {
      await registry.stop(true);
      writeFileSync(mise, shim);
    }
    installFirewall(f);
    f.write("office.lock", f.read("office.lock").replace("tools:\n", `tools:\n  ${cargoXwin.name}: { version: ${cargoXwin.minimum} }\n`));
    await cli("typecheck");
    await cli("plan");
    const desired: { packages: Array<{ id: string }> } = JSON.parse(f.read(".office/runtime/desired.json"));
    expect(desired.packages.map(pkg => pkg.id).sort()).toEqual([
      "cron", "desktop", "executor", "mise-integration", "office", "secrets", "systemd", "tools",
    ]);
    await cli("setup", "--manage-machine", "--generate-age-key");
    await cli("sync");
    await cli("up");
    expect(f.take().join("\n")).toContain(`${f.state}/packages/executor/include.yaml up -d`);
    expect(await (await fetch(origin + "/health")).json()).toMatchObject({
      office: "studio", launcher: Number(readFileSync(desktop.marker, "utf8")),
    });
    expect(await cli("check")).not.toMatch(/WARN|FAIL/);
    expect(f.files()).toEqual([unit]);
    expect(readFileSync(join(f.env.OFFICE_MACHINE_DIR, "env.sh"), "utf8")).not.toMatch(/\.opencode\/bin|OPENCODE_/);
    for (const path of [".opencode", ".office/opencode", ".office/packages/opencode"]) {
      expect(existsSync(join(f.dir, path)), path).toBe(false);
    }
    await cli("down");
    expect(f.take().join("\n")).toContain(`${f.state}/packages/executor/include.yaml down`);
    expect(f.files()).toEqual([]);
  } finally {
    desktop.stop();
    await executor.stop();
  }
}, 60_000);
