import { machineFixture } from "../../../test/support/machine.fixture.ts";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readUnit, syncUnit, unitMise, writeUnit } from "../../../test/support/typed-unit.ts";
import { Effect } from "effect";
import { publishedView } from "../../../src/gather.ts";
import { hostLayout } from "../../../src/features/tools/sfw.ts";
import { hostFolders } from "../../../test/support/machine-folders.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { admitTools } from "../../../src/features/tools/admission.ts";
import { run } from "../../../test/support/effect.ts";

const fixture = machineFixture();

test("the built-ins require their shared tools, age with both executables, and Bun for Browse and OpenCode", async () => {
  const { office } = fixture;
  mkdirSync(office);
  writeFileSync(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  writeUnit(office, {
    imports: 'import { Browser } from "@office/core/browser"; import { Aws } from "@office/core/aws";',
    program: 'yield* Browser(); yield* Aws();',
  });
  expect((await syncUnit(office)).join("\n")).toContain(`not selecting releases of tool aqua:aws/aws-cli, npm:agent-browser yet: Socket Firewall isn't installed at ${hostLayout(hostFolders(), "").sfw}`);

  const admitted = async () => {
    const { office: config, gather } = await readUnit(office);
    const installed = publishedView(config, gather).packages;
    return (await run(admitTools(config, installed).pipe(Effect.provide(unitMise(office))))).demands;
  };
  const demands = await admitted();

  expect([...demands.values()].map(demand => [demand.name, demand.floor, demand.bin, demand.consumers.map(consumer => consumer.package)])).toEqual([
    ["aqua:aws/aws-cli", "2.40.4", ["aws"], ["aws"]],
    ["npm:agent-browser", "0.43.0", ["agent-browser"], ["browser"]],
    ["core:bun", "1.4.4", ["bun"], ["browser", "opencode"]],
    ["aqua:getsops/sops", "3.13.3", ["sops"], ["office"]],
    ["aqua:FiloSottile/age", "1.3.2", ["age", "age-keygen"], ["office"]],
    ["aqua:cli/cli", "2.104.0", ["gh"], ["office"]],
  ]);

  // Browse off: OpenCode still requires Bun.
  writeUnit(office, { imports: 'import { Browser } from "@office/core/browser";', program: "yield* Browser({ browse: false });" });
  expect((await admitted()).get("core:bun")?.consumers.map(consumer => consumer.package)).toEqual(["opencode"]);
});
