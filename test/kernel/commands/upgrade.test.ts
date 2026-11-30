import { Result } from "effect";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse } from "yaml";

import { decode } from "../../../src/parse.ts";
import { OfficeConfig, resolveTools } from "../../../src/schema.ts";
import { ageFor, setVersions } from "../../../src/commands/upgrade.ts";
import { toolPath } from "../../../src/tool.ts";
import { readOffice } from "../../support/office.ts";

/** `setVersions`' text, for an edit it can make. */
const edited = (...args: Parameters<typeof setVersions>) => Result.getOrThrow(setVersions(...args));

/** The runtimes' versions an office.yaml asks for, read back through the schema (with a server, which these texts leave out). */
function versionsOf(text: string) {
  const result = decode(OfficeConfig, { opencode: { mode: "host", url: "http://127.0.0.1:49374" }, ...parse(text) });

  if (Result.isFailure(result)) throw new Error(result.failure.join("\n"));

  return Object.fromEntries(Object.entries(resolveTools(result.success).runtimes).map(([tool, runtime]) => [tool, runtime.version]));
}

test("upgrade-tools changes only the version of each form of a tools entry, keeping comments, quotes and layout", () => {
  const text = `name: t
# The tools.
tools:
  opencode: { version: 2.3.2, minimum_release_age: 0d }  # flow
  mise: '2026.11.9'  # short, quoted
  executor:
    # Betas almost daily.
    minimum_release_age: 7d
    version: "2.0.0-beta.49"
  sfw: { enabled: false }
# After tools.
references: []
`;

  const result = edited(text, [
    { tool: "opencode", to: "2.3.5" },
    { tool: "executor", to: "2.0.0-beta.52" },
    { tool: "mise", to: "2026.11.10" },
    { tool: "sfw", to: "1.17.0" },
  ]);

  expect(result).toBe(`name: t
# The tools.
tools:
  opencode: { version: 2.3.5, minimum_release_age: 0d }  # flow
  mise: '2026.11.10'  # short, quoted
  executor:
    # Betas almost daily.
    minimum_release_age: 7d
    version: "2.0.0-beta.52"
  sfw: { version: 1.17.0, enabled: false }
# After tools.
references: []
`);
  expect(versionsOf(result)).toEqual({ opencode: "2.3.5", executor: "2.0.0-beta.52", mise: "2026.11.10", sfw: "1.17.0" });

  const block = "name: t\ntools:\n  mise: 2026.11.9\n  opencode:\n    minimum_release_age: 1d\nreferences: []\n";

  expect(edited(block, [{ tool: "mise", to: "2026.11.10" }, { tool: "opencode", to: "2.3.5" }])).toBe("name: t\ntools:\n  mise: 2026.11.10\n  opencode:\n    version: 2.3.5\n    minimum_release_age: 1d\nreferences: []\n");
});

test("a runtime tools doesn't list is added after its last entry, in the short form", () => {
  const text = "name: t\ntools:\n  executor:\n    version: 2.0.0-beta.49\n    minimum_release_age: 7d\n# Next.\nreferences: []\n";

  expect(edited(text, [{ tool: "opencode", to: "2.3.5" }])).toBe("name: t\ntools:\n  executor:\n    version: 2.0.0-beta.49\n    minimum_release_age: 7d\n  opencode: 2.3.5\n# Next.\nreferences: []\n");
  expect(edited("name: t\ntools:\n    opencode: 2.3.2", [{ tool: "sfw", to: "1.17.0" }])).toBe("name: t\ntools:\n    opencode: 2.3.2\n    sfw: 1.17.0\n");
});

test("a tools block the writer can't edit safely is left for the user", () => {
  expect(setVersions("name: t\ntools: { opencode: 2.3.2 }\n", [{ tool: "sfw", to: "1.17.0" }])).toEqual(Result.fail("set tools.sfw to 1.17.0 in office.yaml by hand"));
});

test("batch lookup honors the age and leaves ranges and failed installs alone; machine.toml waits until the packages load", () => {
  const dir = mkdtempSync(join(tmpdir(), "office-upgrade-"));
  const project = '[tools]\nnode = "20"\njq = "1.7.1" # required\ngh = "2.75.0"\n';
  const machine = '[tools]\nnode = "18.0.0"\n';

  try {
    writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nminimum_release_age: 5d\n");
    writeFileSync(join(dir, "mise.toml"), project);
    writeFileSync(join(dir, "machine.toml"), machine);
    writeFileSync(join(dir, "mise"), `#!/bin/sh
case "$1" in
  --version) echo 9999.1.0 ;;
  outdated)
    echo "$MISE_MINIMUM_RELEASE_AGE $*" >> batches
    case "$*" in
      *node@20*) echo '{"node":{"requested":"20","current":"20.5.0","latest":"24.0.0"},"jq":{"requested":"1.7.1","current":"1.7.1","latest":"1.8.0"},"gh":{"requested":"2.75.0","current":"2.75.0","latest":"2.80.0"}}' ;;
      *) echo '{"node":{"requested":"18.0.0","current":null,"latest":"24.0.0"}}' ;;
    esac ;;
  latest) [ "$2" = node@18.0.0 ] && echo 18.0.0 ;;
  install) [ "$2" != gh@2.80.0 ] ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

    const result = Bun.spawnSync([process.execPath, toolPath("src/cli.ts"), "upgrade-tools"], {
      cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, XDG_DATA_HOME: dir },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("gh 2.75.0 → 2.80.0: install failed");
    expect(result.stdout.toString()).toContain("so their shared tools aren't bumped and machine.toml is left as it is");
    expect(readFileSync(join(dir, "batches"), "utf8").trim().split("\n")).toEqual([
      "5d outdated --bump --json -- node@20 jq@1.7.1 gh@2.75.0",
    ]);
    expect(readFileSync(join(dir, "mise.toml"), "utf8")).toBe(project.replace("1.7.1", "1.8.0"));
    expect(readFileSync(join(dir, "machine.toml"), "utf8")).toBe(machine);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrade-tools waits a runtime's own age, else the office's, and the office's for every mise tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-upgrade-ages-"));

  try {
    writeFileSync(join(dir, "office.yaml"), "name: ages\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
    expect(ageFor(await readOffice(dir))).toBe("3d");
    expect(ageFor(await readOffice(dir), "sfw")).toBe("3d");

    writeFileSync(join(dir, "office.yaml"), "name: ages\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nminimum_release_age: 1d\ntools:\n  opencode: { version: 2.3.2, minimum_release_age: 0d }\n  executor:\n    version: 2.0.0-beta.49\n    minimum_release_age: 7d\n  mise: 2026.11.9\n");

    const office = await readOffice(dir);

    expect(ageFor(office)).toBe("1d");
    expect(ageFor(office, "opencode")).toBe("0d");
    expect(ageFor(office, "executor")).toBe("7d");
    expect(ageFor(office, "mise")).toBe("1d");
    expect(ageFor(office, "sfw")).toBe("1d");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
