import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { opencode } from "@office/core/opencode/handles";
import { tools } from "@office/core/tools/handles";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { readUnit, syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";
import list from "../releases.json";
import { releases } from "../office.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Settings = { opencode_mcp?: boolean; twg?: boolean; twg_version?: string; enable_skills?: boolean };

const own = <T>(rows: ReadonlyArray<{ value: T; owner: string }>) => rows.flatMap(row => row.owner === "atlassian" ? [row.value] : []);

const server = { key: "mcp.servers.atlassian", value: { type: "remote", url: "https://mcp.atlassian.com/v2/mcp" } };

function office(settings?: Settings) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "atlassian-package-")));
  scratch.push(root);
  const dir = join(root, "office");
  writeUnit(dir, {
    standard: { opencode: { server: { url: "http://127.0.0.1:49374" } } },
    imports: 'import { Atlassian } from "@office/core/atlassian";',
    program: `yield* Atlassian(${settings === undefined ? "" : JSON.stringify(settings)});`,
  });
  return { root, dir };
}

async function registered(settings?: Settings) {
  const { gather } = await readUnit(office(settings).dir);

  return {
    config: own(gather.entries(opencode.config)),
    providers: own(gather.entries(tools.providers)),
    plugins: own(gather.entries(opencode.plugins)),
    requirements: own(gather.entries(tools.requirements)),
  };
}

test("by default the office registers the atlassian MCP server with OpenCode's OAuth and installs twg at the tested release", async () => {
  const { config, providers, plugins, requirements } = await registered();

  expect(config).toEqual([server]);
  expect(providers).toMatchObject([{ name: "twg", versionSetting: "twg_version", install: { task: "stage-twg" }, bin: ["twg"] }]);
  expect(plugins).toEqual([{ directory: "plugin" }]);
  expect(requirements).toMatchObject([{ name: "twg", postinstall: "collect-skills.sh" }]);
});

test.each([
  [{ opencode_mcp: false }, [], ["twg"], true],
  [{ twg: false }, [server], [], false],
  [{ enable_skills: false }, [server], ["twg"], false],
  [{ opencode_mcp: false, twg: false }, [], [], false],
])("each setting turns off only its part: %j", async (settings, config, provided, skills) => {
  const registrations = await registered(settings);

  expect(registrations.config).toEqual(config);
  expect(registrations.providers.map(entry => entry.name)).toEqual(provided);
  expect(registrations.plugins).toHaveLength(skills ? 1 : 0);
  expect(registrations.requirements).toHaveLength(skills ? 1 : 0);
});

test("sync hands the managed server the atlassian MCP server without credentials", async () => {
  const { root, dir } = office();
  writeFileSync(join(dir, "office.lock"), sharedToolsLock());
  await syncUnit(dir);

  expect(JSON.parse(readFileSync(join(root, "state/data/opencode/config.json"), "utf8"))).toEqual({ mcp: { servers: { atlassian: server.value } } });
});

test("each listed twg release states its publication time and a binary digest for every platform the stage task downloads", () => {
  const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

  expect(list.length).toBeGreaterThan(0);
  for (const release of list) {
    expect(Number.isNaN(Date.parse(release.published))).toBe(false);
    expect(Object.keys(release.sha256).toSorted()).toEqual(platforms);
    for (const [platform, digest] of Object.entries(release.sha256)) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(releases(platform)).toContainEqual({ version: release.version, published: release.published, digests: { twg: `sha256:${digest}` } });
    }
  }
  expect(releases("win32-x64")).toEqual([]);
});
