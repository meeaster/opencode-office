import { expect, test } from "bun:test";
import { toolPath } from "../../src/tool.ts";
import { packageProject } from "../support/package-project.ts";

type Project = Awaited<ReturnType<typeof packageProject>>;

export function consumer(o: Project, imports: string, value: string) {
  o.declare("consumer", `{
    setup: ctx => references.add(ctx, {name:${value},url:"https://example.invalid/r.git"}),
    commands:{"consumer show":{summary:"show",run: () => Console.log("value", ${value})}},
  }`, `import { references } from "@office/core/references/handles"; ${imports}`, ["provider", "references"]);
}

export function provider(o: Project) {
  o.declare("provider", '{commands:{"provider show":{summary:"show",run: () => Console.log("tools", typeof tools.require)}}}', 'import {tools} from "@office/core/tools/handles";', ["tools"]);
  o.select(["consumer", "provider"]);
}

export function published(o: Project): Array<unknown> {
  const record: unknown = JSON.parse(o.read(".office/data/references/resolved.json"));
  if (!record || typeof record !== "object" || !("references" in record) || !Array.isArray(record.references)) {
    throw new Error("Expected a published references array");
  }
  return record.references;
}

export function workspaceExports(launcher: "compiled" | "source") {
  test(`${launcher}: first sync and commands resolve workspace exports and refuse private files`, async () => {
    using o = await packageProject({ withInstaller: true });
    const cli = (status: number, ...args: Array<string>) => {
      if (launcher === "compiled") {
        return o.cli(status, ...args);
      }
      const result = Bun.spawnSync([toolPath("bin/office"), "--office", o.dir, ...args], { cwd: o.dir, env: o.env });
      const output = result.stdout.toString() + result.stderr.toString();
      expect(result.exitCode, output).toBe(status);
      return output;
    };
    const manifest = "packages/local/package.json";
    o.write(manifest, JSON.stringify({ ...JSON.parse(o.read(manifest)), exports: { ".": "./index.ts", "./token": "./lib/token.ts" } }));
    o.cli(0, "install", "--resolve");
    provider(o);
    o.write("packages/local/index.ts", 'export const value = "first";');
    o.write("packages/local/lib/token.ts", 'export const token = "token";');
    o.write("packages/local/private.ts", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(o.path("probe"))},"private"); export const hidden = "hidden";`);
    consumer(o, 'import {value} from "@fixture/local"; import {token} from "@fixture/local/token";', "`${value}-${token}`");

    cli(0, "sync", "--packages");
    expect(published(o)).toContainEqual(expect.objectContaining({ name: "first-token", owner: "consumer", url: "https://example.invalid/r.git" }));
    expect(cli(0, "provider", "show")).toContain("tools function");
    o.write("packages/local/index.ts", 'export const value = "edited";');
    expect(cli(0, "consumer", "show")).toContain("value edited-token");
    consumer(o, 'import {hidden} from "@fixture/local/private";', "hidden");
    expect(cli(1, "consumer", "show")).toContain("Cannot find package '@fixture/local'");
    expect(o.has("probe")).toBe(false);
  }, 60_000);
}
