import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Effect, Result } from "effect";

import { expectSyncRefusal, machineFixture, machineOffice as readOffice, syncMachineUnit as sync, write } from "../../../../test/support/machine.fixture.ts";
import { readUnit, syncUnit, unitPackage, writeUnit } from "../../../../test/support/typed-unit.ts";
import { parseManifest } from "../../../loader/sources/manifest-schema.ts";
import { globalConfD } from "../../mise-integration/machine-files.ts";
import { projectionPath } from "../../tools/applied.ts";
import { hostWrappers } from "../../tools/sfw.ts";
import { envScript, hostEnvironment, sourcedBy, sourceLine } from "../host-env.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { grantConsent } from "../record.ts";
import { configureStartup } from "../shell-startup.ts";
import { run } from "../../../../test/support/effect.ts";

const fixture = machineFixture({ scratchHome: true });
const yes = () => Effect.succeed("yes");

test("setup adds bash activation before an existing office source and doesn't prompt twice", async () => {
  const { dir } = fixture;

  const file = join(dir, "home/.bashrc");
  const original = `# eval "$(mise activate bash)"\nsource '${hostFolders().envFile}'\n`;
  write(file, original);
  expect(await run(configureStartup("bash", "mise", () => Effect.succeed("no")))).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(await run(configureStartup("bash", "mise", () => Effect.succeed("yes")))).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(original.replace("\nsource", '\neval "$(mise activate bash)"\nsource'));
  expect(await run(configureStartup("bash", "mise"))).toBe(false);
});

test("setup follows zsh's sourced activation and updates the linked rc in ZDOTDIR", async () => {
  const { dir } = fixture;

  const folder = join(dir, "zsh");
  const linked = join(folder, "dotfile");
  process.env.ZDOTDIR = folder;
  write(join(dir, "home/tools"), 'eval "$(mise activate zsh)"\n');
  write(linked, 'source "$HOME/tools"');
  symlinkSync(linked, join(folder, ".zshrc"));
  expect(await run(configureStartup("zsh", "mise", () => Effect.succeed("yes")))).toBe(false);
  expect(readFileSync(linked, "utf8")).toBe(`source "$HOME/tools"\n${await run(sourceLine())}\n`);
  expect(await run(configureStartup("zsh", "mise"))).toBe(false);
});

test("a Zsh startup provider preserves plain mise activation with wrappers first, only after consent", async () => {
  const folder = join(fixture.dir, "my zsh");
  process.env.ZDOTDIR = folder;
  const file = join(folder, ".zshrc");
  const path = join(folder, "init.zsh");
  const activation = 'eval "$(mise activate zsh)"\n';
  write(file, activation);
  write(path, `${await run(sourceLine())}\n`);
  expect(await run(configureStartup("zsh", "mise", () => Effect.succeed("no"), path))).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(activation);
  expect(await run(configureStartup("zsh", "mise", () => Effect.succeed("yes"), path))).toBe(false);
  expect(await run(configureStartup("zsh", "mise", undefined, path))).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(`${await run(sourceLine())}\n${activation}[ -r '${path}' ] && source '${path}'\n`);
});

test("Zsh setup recognizes its own quoted handoff and leaves indirect activation for manual setup", async () => {
  const file = join(fixture.dir, "home/.zshrc");
  const path = join(fixture.dir, "owner's office/init.zsh");
  write(path, "");
  expect(await run(configureStartup("zsh", "mise", yes, path))).toBe(false);
  const once = readFileSync(file, "utf8");
  expect(once).toContain("init.zsh");
  expect(await run(configureStartup("zsh", "mise", yes, path))).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(once);
  write(join(fixture.dir, "home/tools"), 'eval "$(mise activate zsh)"\n');
  write(file, 'source "$HOME/tools"');
  expect(await run(configureStartup("zsh", "mise", yes, path))).toBe(true);
  expect(readFileSync(file, "utf8")).toBe('source "$HOME/tools"');
});

function makeOffice(office: string, { firewall = true, path = [], env = {} }: { firewall?: boolean; path?: Array<string>; env?: Record<string, string | number> } = {}) {
  writeUnit(office, { packages: ["demo"] });
  write(join(office, "machine.mise.toml"), firewall ? '[tools]\n"github:SocketDev/sfw-free" = "1.16.1"\n' : "[tools]\n");
  unitPackage(office, "demo", JSON.stringify({ host: { path, env } }));
}

/** The release-age variables the environment file sets, as a shell that sources it sees them. */
const ageVariables = () => Bun.spawnSync(["sh", "-c", `. '${hostFolders().envFile}'; printf '%s|%s|%s|%s|%s' "$NPM_CONFIG_MIN_RELEASE_AGE" "$pnpm_config_minimum_release_age" "\${UV_EXCLUDE_NEWER-unset}" "\${PIP_UPLOADED_PRIOR_TO-unset}" "$MISE_MINIMUM_RELEASE_AGE"`], { env: { PATH: "/usr/bin:/bin" } }).stdout.toString();

test("the environment file carries the office's minimum release age, and sync rewrites it when the age changes", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(office, 36);

  expect(ageVariables()).toBe("2|2160|36 hours|P2D|36h");

  expect(await sync(office, 0)).toContain(`rewrote ${hostFolders().envFile}, the office's environment file`);
  expect(ageVariables()).toBe("0|0|unset|unset|0h");
});

test("with the firewall off, the environment file still carries the office's minimum release age", async () => {
  const { office } = fixture;

  makeOffice(office, { firewall: false });
  await run(grantConsent(await readOffice(office), ""));
  await sync(office);
  expect(ageVariables()).toBe("3|4320|3 days|P3D|72h");
});

test("a package's host PATH entries add package-relative, home-relative and absolute folders", async () => {
  const { dir, office } = fixture;

  makeOffice(office, { path: ["bin", "~/.local/bin", "/opt/demo/bin"] });
  await run(grantConsent(await readOffice(office), ""));
  await sync(office);

  const env = readFileSync(hostFolders().envFile, "utf8");

  expect(env).toContain(`__office_path '${join(office, ".office/packages/demo/bin")}'`);
  expect(env).toContain(`__office_path '${join(dir, "home/.local/bin")}'`);

  const sourced = Bun.spawnSync(["sh", "-c", `. '${hostFolders().envFile}'; printf '%s' "$PATH"`], { env: { PATH: "/usr/bin:/bin" } }).stdout.toString();

  expect(sourced).toBe(`${hostWrappers(hostFolders())}:${projectionPath(await readOffice(office))}:${join(process.env.MISE_DATA_DIR || join(dir, "home/.local/share/mise"), "shims")}:${join(dir, "home/.opencode/bin")}:${join(office, ".office/packages/demo/bin")}:${join(dir, "home/.local/bin")}:/opt/demo/bin:/usr/bin:/bin`);
});

test("a package's host variables reach the environment file with or without a server", async () => {
  const { office: dir } = fixture;

  makeOffice(dir, { env: { DEMO_HOME: "/opt/demo $HOME", DEMO_PORT: 8080, DEMO_MANAGED: "1", DEMO_HOST: "yes" } });
  const office = await readOffice(dir);
  await run(grantConsent(office, ""));
  await sync(dir);

  const sourced = Bun.spawnSync(["sh", "-c", `. '${hostFolders().envFile}'; printf '%s|%s|%s|%s' "$DEMO_HOME" "$DEMO_PORT" "\${DEMO_MANAGED-unset}" "$DEMO_HOST"`], { env: { PATH: "/usr/bin:/bin" } }).stdout.toString();

  expect(sourced).toBe("/opt/demo $HOME|8080|1|yes");

  const { gather: { packages } } = await readUnit(dir);
  const managed = { ...office, opencode: { url: "http://127.0.0.1:49999", containerUrl: "http://host.docker.internal:49999", directory: dir, envCommands: {} } };
  const variables = Object.fromEntries((await run(hostEnvironment(managed, packages))).environment.variables);

  expect(variables).toMatchObject({ DEMO_MANAGED: "1", DEMO_HOST: "yes", OPENCODE_DISABLE_AUTOUPDATE: "1" });
});

test("two packages setting one host variable are refused before publication, naming both", async () => {
  const { office } = fixture;
  makeOffice(office, { env: { DEMO_HOME: "/opt/demo" } });
  await run(grantConsent(await readOffice(office), ""));
  await sync(office);
  const env = readFileSync(hostFolders().envFile, "utf8");

  unitPackage(office, "other", '{ host: { env: { DEMO_HOME: "/opt/other" } } }');
  writeUnit(office, { packages: ["demo", "other"] });
  await expectSyncRefusal(office, "variable DEMO_HOME set by both package demo and package other");
  expect(readFileSync(hostFolders().envFile, "utf8")).toBe(env);
});

test("an office that selects claude turns off Claude Code's own updater in its environment file; one without claude doesn't", async () => {
  const { office: dir } = fixture;

  const script = async (claude: boolean) => {
    writeUnit(dir, claude ? { imports: 'import { Claude } from "@office/core/claude";', program: "yield* Claude();" } : {});
    const { office, gather } = await readUnit(dir);
    const managed = { ...office, opencode: { url: "http://127.0.0.1:49999", containerUrl: "http://host.docker.internal:49999", directory: dir, envCommands: {} } };
    const text = (target: typeof office) => run(Effect.gen(function* () {
      return envScript("test", "/env.sh", (yield* hostEnvironment(target, gather.packages)).environment);
    }));

    return { host: await text(office), managed: await text(managed) };
  };

  const selected = await script(true);

  expect(selected.managed).toContain("export DISABLE_AUTOUPDATER='1'\n");
  expect(selected.host).toContain("export DISABLE_AUTOUPDATER='1'\n");

  const unselected = await script(false);

  expect(unselected.managed).toContain("export OPENCODE_DISABLE_AUTOUPDATE='1'\n");
  expect(unselected.managed).not.toContain("DISABLE_AUTOUPDATER=");
});

test("a Standard package can contribute a host PATH entry without explicit settings", async () => {
  const { office: dir } = fixture;

  writeUnit(dir);
  const { office, gather: { packages } } = await readUnit(dir);
  const tools = packages.find(item => item.entry.name === "tools");

  if (!tools) {
    throw new Error("required tools package did not load");
  }
  Object.assign(tools.manifest, { host: { path: ["bin"] } });

  expect((await run(hostEnvironment(office, packages))).environment.path).toContain(join(tools.dir, "bin"));
});

const hostPackage = (office: string, name: string) => unitPackage(office, name, `{
  host: { path: ["${name}-bin"], env: { ${name.toUpperCase()}_HOME: "/opt/${name}" } },
  setup: ctx => mise.installs.add(ctx, { name: "install", description: "Install", destination: "~/.local/bin/${name}", ready: "~/.local/bin/${name}", script: "install.ts", executable: true }),
}`, 'import { mise } from "@office/core/mise-integration/handles";', ["mise-integration"]);

test("a package that fails setup stops sync: a deselected package's machine inputs stay with everyone else's", async () => {
  const { office } = fixture;

  writeUnit(office, { packages: ["demo", "other"] });
  for (const name of ["demo", "other"]) {
    hostPackage(office, name);
    write(join(office, `packages/${name}/install.ts`), "");
  }

  await run(grantConsent(await readOffice(office), ""));
  await syncUnit(office);
  const confD = await run(globalConfD());
  const link = (name: string) => join(confD, `office-t-1-${name}.toml`);
  const before = readFileSync(link("demo"), "utf8");
  expect(readFileSync(link("other"), "utf8")).toContain("other:install");
  expect(readFileSync(hostFolders().envFile, "utf8")).toContain("/other/other-bin");
  expect(readFileSync(hostFolders().envFile, "utf8")).toContain("export OTHER_HOME='/opt/other'\n");
  writeUnit(office, { packages: ["demo"] });
  unitPackage(office, "demo", '{ setup: () => Effect.fail(new PackageError({ message: "broken demo" })) }');
  const env = readFileSync(hostFolders().envFile, "utf8");
  await expectSyncRefusal(office, "broken demo");
  expect(readFileSync(link("demo"), "utf8")).toBe(before);
  expect(readFileSync(link("other"), "utf8")).toContain("other:install");
  expect(existsSync(join(office, ".office/mise/other.toml"))).toBe(true);
  expect(readFileSync(hostFolders().envFile, "utf8")).toBe(env);
  // Fixed, the next sync withdraws the deselected package's inputs.
  hostPackage(office, "demo");
  writeUnit(office, { packages: ["demo"] });
  await syncUnit(office);
  expect(lstatSync(link("other"), { throwIfNoEntry: false })).toBeUndefined();
  expect(readFileSync(hostFolders().envFile, "utf8")).not.toContain("/other/other-bin");
  expect(readFileSync(hostFolders().envFile, "utf8")).not.toContain("OTHER_HOME");
  expect(readFileSync(hostFolders().envFile, "utf8")).toContain("/demo/demo-bin");
});

function pathErrors(path: Array<string>) {
  const result = parseManifest("bad", { host: { path } });

  return Result.isSuccess(result) ? [] : result.failure;
}

test("host PATH entries cannot contain shell code, PATH separators or parent traversal", () => {
  expect(pathErrors(["$HOME/bin"])).toEqual([expect.stringContaining("host.path[0]: must be a folder such as ~/.local/bin")]);
  expect(pathErrors(["a:b"])).toHaveLength(1);
  expect(pathErrors(["../elsewhere"])).toEqual(["host.path[0]: must not climb out with .."]);
  expect(pathErrors(["bin", "~/x", "/opt/y"])).toEqual([]);
});

function envErrors(env: unknown) {
  const result = parseManifest("bad", { host: { env } });

  return Result.isSuccess(result) ? [] : result.failure;
}

test("host variables take a name office doesn't set itself and one line of plain text and reject when objects", () => {
  expect(envErrors({ PATH: "/bin" })).toEqual(["host.env.PATH: is set by office itself, or changes how a shell runs"]);
  expect(envErrors({ OFFICE_DIR: "x", OPENCODE_DISABLE_AUTOUPDATE: "0" })).toHaveLength(2);
  expect(envErrors({ "NOT-A-NAME": "x" })).toEqual(["host.env.NOT-A-NAME: must be an environment variable name"]);
  expect(envErrors({ DEMO: "two\nlines" })).toHaveLength(1);
  expect(envErrors({ DEMO: { value: "1", when: "sometimes" } })).toHaveLength(1);
  expect(envErrors({ DEMO: { when: "managed-host" } })).toHaveLength(1);
  expect(envErrors({ DISABLE_AUTOUPDATER: { value: 1, when: "managed-host" }, DEMO: true })).toHaveLength(1);
  expect(envErrors({ DISABLE_AUTOUPDATER: 1, DEMO: true })).toEqual([]);
});

test("check finds the line that sources the environment file through a linked startup file, or a file it sources, or the shell's own variable", async () => {
  const { dir } = fixture;

  const home = join(dir, "home");
  const dotfiles = join(dir, "dotfiles");

  expect(await run(sourceLine())).toBe(`[ -r '${hostFolders().envFile}' ] && . '${hostFolders().envFile}'`);
  expect(await run(sourcedBy())).toBeUndefined();

  // ~/.zshrc is a link into a dotfiles repository, which sources another file that names it.
  write(join(dotfiles, "zshrc"), `# . ${hostFolders().envFile} is commented here\nsource ~/.config/zsh/office.zsh\n`);
  mkdirSync(home, { recursive: true });
  symlinkSync(join(dotfiles, "zshrc"), join(home, ".zshrc"));

  expect(await run(sourcedBy())).toBeUndefined();

  write(join(home, ".config/zsh/office.zsh"), `${await run(sourceLine())}\n`);
  expect(await run(sourcedBy())).toBe(`${join(home, ".config/zsh/office.zsh")}, which ${join(home, ".zshrc")} sources`);

  write(join(dotfiles, "zshrc"), `${await run(sourceLine())}\n`);
  expect(await run(sourcedBy())).toBe(join(home, ".zshrc"));

  rmSync(join(home, ".zshrc"));
  process.env.OFFICE_ENV_FILE = hostFolders().envFile;
  expect(await run(sourcedBy())).toBe("this shell's environment (OFFICE_ENV_FILE)");
});
