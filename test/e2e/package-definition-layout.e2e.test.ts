import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { sharedToolsLock } from "../support/test-package.ts";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

setDefaultTimeout(30_000);

const browserLine = (output: string) => output.split("\n").find(line => /^(?:ok|FAIL)\s+package browser:/.test(line)) ?? "";

test("consenting host sync and bound check agree on Browser's stable mise fragment", async () => {
  using f = await typedProject();
  const { dir, home, env, cli } = f;
  const path = join(dir, ".office/mise/browser.toml");
  const stable = ".office/packages/browser";
  f.write("office.ts", standardProgram('import { Browser } from "@office/core/browser";', "yield* Browser();", "{ tools: { sfw: { track: 'release', enabled: false } } }"));
  f.write("office.lock", sharedToolsLock("  core:bun: { version: 1.4.4 }", "  npm:agent-browser: { version: 0.43.0 }"));
  cli(0, "pin");
  mkdirSync(env.OFFICE_MACHINE_DIR, { recursive: true });
  writeFileSync(env.OFFICE_MACHINE_RECORD, JSON.stringify({ office: { name: "studio", dir }, consented: "fixture", files: [] }));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  // Only presence is checked. Don't actually install or invoke Browse.
  writeFileSync(join(home, ".local/bin/browse"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  cli(0, "sync", "--packages");
  const original = readFileSync(path, "utf8");

  expect(original).toContain(`${stable}/scripts/install-browse.ts`);
  expect(original).not.toContain(".office/generations/");
  expect(readlinkSync(join(env.OFFICE_MISE_CONFIG_DIR, "conf.d/office-studio-1-browser.toml"))).toBe(path);
  // Check exits 1 for unrelated host prerequisites in this fixture; require Browser itself to pass.
  expect(browserLine(cli(1, "check"))).toMatch(/^ok\s+package browser:.*mise setup in \.office\/mise\/browser\.toml/);

  utimesSync(path, 1, 1);
  expect(cli(0, "sync", "--packages")).toContain("already in sync");
  expect(statSync(path).mtimeMs).toBe(1000);
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(browserLine(cli(1, "check"))).toMatch(/^ok\s+package browser:.*mise setup in \.office\/mise\/browser\.toml/);

  writeFileSync(path, original.replaceAll(stable, ".office/tmp/browser"));
  expect(browserLine(cli(1, "check"))).toMatch(/^FAIL package browser:.*lacks or differs from the package's host install or system setup/);
  cli(0, "sync", "--packages");
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(browserLine(cli(1, "check"))).toMatch(/^ok\s+package browser:.*mise setup in \.office\/mise\/browser\.toml/);
});

test("sync installs the package layout and refuses a link at the packages folder", async () => {
  using f = await typedProject();
  const { dir, cli } = f;
  const packages = join(dir, ".office/packages");
  f.write("packages/local/index.ts", declaration("sample", "{}"));
  f.write("office.ts", standardProgram('import Sample from "@fixture/local";', "yield* Sample();"));
  cli(0, "sync", "--packages");
  expect(statSync(join(packages, "office")).isDirectory()).toBe(true);
  expect(f.read(".office/packages/sample/index.ts")).toBe(f.read("packages/local/index.ts"));
  expect(realpathSync(join(dir, "node_modules/@fixture/local"))).toBe(join(dir, "packages/local"));
  expect(realpathSync(join(dir, "node_modules/@office/core"))).toStartWith(join(dir, "node_modules/.pnpm/"));
  expect(existsSync(join(dir, "node_modules/@office/core/sdk/index.ts"))).toBe(true);
  expect(existsSync(join(dir, ".office/node_modules"))).toBe(false);
  expect(existsSync(join(dir, "packages/node_modules"))).toBe(false);
  for (const file of ["current", "generations", "publishing.json", "generation-ticket"]) {
    expect(existsSync(join(dir, ".office", file))).toBe(false);
  }

  renameSync(packages, `${packages}.saved`);
  symlinkSync("packages.saved", packages);
  expect(cli(1, "sync", "--packages")).toContain(`cannot use ${packages}: expected a real folder`);
  expect(readlinkSync(packages)).toBe("packages.saved");
  rmSync(packages);
  renameSync(`${packages}.saved`, packages);
  cli(0, "references", "list");
});

test("checking out a tracked package tree blocks writers; switching back restores installed copies and plugins", async () => {
  using f = await typedProject();
  const { dir, cli } = f;
  const commit = () => {
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "history"], dir);
    return git(["rev-parse", "HEAD"], dir);
  };
  cli(0, "sync", "--packages");
  const packages = join(dir, ".office/packages");
  const saved = join(packages, "artifact-share/renderer");
  rmSync(packages, { recursive: true });
  f.write(".office/packages/artifact-share/renderer", "tracked renderer");
  f.write(".gitignore", f.read(".gitignore") + "\n/.office/\n");
  git(["add", "-f", ".office/packages"], dir);
  const legacy = commit();
  git(["rm", "-qr", ".office/packages"], dir);
  commit();
  git(["checkout", "-q", legacy], dir);
  expect(cli(1, "sync", "--packages")).toContain("Cannot publish tracked or unverifiable Office outputs: .office/packages/artifact-share/renderer");
  expect(readFileSync(saved, "utf8")).toBe("tracked renderer");
  const index = join(dir, ".git/index");
  const good = readFileSync(index);

  try {
    writeFileSync(index, "invalid index");
    writeFileSync(saved, "uncommitted change");
    expect(cli(1, "sync", "--packages")).toContain("cannot list authoring inputs with Git");
    expect(readFileSync(saved, "utf8")).toBe("uncommitted change");
  } finally {
    writeFileSync(index, good);
    f.write(".office/packages/artifact-share/renderer", "tracked renderer");
  }

  git(["checkout", "-q", "-"], dir);
  expect(existsSync(packages)).toBe(false);
  f.write("office.ts", standardProgram('import { Knowledge } from "@office/core/knowledge";', "yield* Knowledge();"));
  cli(0, "sync", "--packages");
  expect(statSync(packages).isDirectory()).toBe(true);
  expect(f.read(".office/packages/knowledge/plugin/index.ts")).toBe(f.read("node_modules/@office/core/packages/knowledge/plugin/index.ts"));
  expect(f.read(".opencode/plugins/knowledge/index.js")).toContain("__officePluginBinding");
});
