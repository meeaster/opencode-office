import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";

import { opencode } from "@office/core/opencode/handles";
import { tools } from "@office/core/tools/handles";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { readUnit, syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";
import definition from "../office.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Settings = { site?: string; toolsets?: Array<string>; opencode_mcp?: boolean; pup?: boolean };

const own = <T>(rows: ReadonlyArray<{ value: T; owner: string }>) => rows.flatMap(row => row.owner === "datadog" ? [row.value] : []);

const server = (url: string) => ({ key: "mcp.servers.datadog", value: { type: "remote", url } });
const us1 = server("https://mcp.datadoghq.com/v1/mcp");
const pup = { name: "github:DataDog/pup", minimum: "3.2.1", bin: ["pup"] };

function office(settings?: Settings) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "datadog-package-")));
  scratch.push(root);
  const dir = join(root, "office");
  writeUnit(dir, {
    standard: { opencode: { server: { url: "http://127.0.0.1:49374" } } },
    imports: 'import { Datadog } from "@office/core/datadog";',
    program: `yield* Datadog(${settings === undefined ? "" : JSON.stringify(settings)});`,
  });
  return { root, dir };
}

async function registered(settings?: Settings) {
  const { gather } = await readUnit(office(settings).dir);

  return { config: own(gather.entries(opencode.config)), requirements: own(gather.entries(tools.requirements)) };
}

test("by default the office registers Datadog's US1 MCP server with OpenCode's OAuth and requires pup at the tested release", async () => {
  expect(await registered()).toEqual({ config: [us1], requirements: [pup] });
});

test.each([
  [{ site: "datadoghq.eu" }, [server("https://mcp.datadoghq.eu/v1/mcp")], [pup]],
  [{ site: "us5.datadoghq.com", toolsets: ["core", "apm"] }, [server("https://mcp.us5.datadoghq.com/v1/mcp?toolsets=core,apm")], [pup]],
  [{ opencode_mcp: false }, [], [pup]],
  [{ pup: false }, [us1], []],
])("settings shape the server address and each switch turns off only its part: %j", async (settings, config, requirements) => {
  expect(await registered(settings)).toEqual({ config, requirements });
});

test("a site that isn't a Datadog site serving MCP, or a repeated toolset, is rejected", () => {
  if (!definition.settings) {
    throw new Error("missing datadog settings");
  }
  const decode = Schema.decodeUnknownResult(definition.settings);

  for (const site of ["datadoghq.com", "us3.datadoghq.com", "ap2.datadoghq.com", "datadoghq.eu"]) {
    expect(decode({ site })._tag).toBe("Success");
  }
  for (const site of ["ddog-gov.com", "app.datadoghq.com", "https://datadoghq.com", "datadoghq.com/", "example.com"]) {
    expect(decode({ site })._tag).toBe("Failure");
  }
  expect(decode({ toolsets: ["core", "core"] })._tag).toBe("Failure");
  expect(decode({ toolsets: [] })._tag).toBe("Failure");
});

test("sync hands the managed server the datadog MCP server without credentials", async () => {
  const { root, dir } = office();
  writeFileSync(join(dir, "office.lock"), sharedToolsLock());
  await syncUnit(dir);

  expect(JSON.parse(readFileSync(join(root, "state/data/opencode/config.json"), "utf8"))).toEqual({ mcp: { servers: { datadog: us1.value } } });
});
