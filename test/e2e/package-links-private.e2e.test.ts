import { expect, test } from "bun:test";
import { packageProject } from "../support/package-project.ts";
import { consumer, provider } from "./package-links.fixture.ts";

test("a workspace with an empty exports map shares nothing, even a file that exists", async () => {
  using o = await packageProject({ withInstaller: true });
  const manifest = "packages/local/package.json";
  o.write(manifest, JSON.stringify({ ...JSON.parse(o.read(manifest)), exports: {} }));
  o.cli(0, "install", "--resolve");
  provider(o);
  o.write("packages/local/private.ts", `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(o.path("probe"))}, "ran"); export default "private";`);
  consumer(o, 'import hidden from "@fixture/local/private.ts";', "hidden");
  expect(o.sync(1)).toContain("Cannot find package '@fixture/local'");
  expect(o.has("probe")).toBe(false);
}, 30_000);
