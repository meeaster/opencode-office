import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect } from "effect";
import { fixtureSfw, installedTree } from "../../../../src/launcher/test/project.fixture.ts";
import { installProject, verifyInstallation } from "../../../../src/project/install.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";

test("frozen installation uses the locked revision and refuses a stale ref, another path, or a contradictory full SHA before revoking it", async () => {
  const home = mkdtempSync(join(tmpdir(), "loader-lock-"));
  const root = join(home, "office");
  const tools = { pnpm: join(home, "bin/pnpm"), sfw: fixtureSfw(join(home, "data")) };
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  const config = ConfigProvider.fromEnv({ env: { HOME: home, XDG_STATE_HOME: join(home, "state") } });
  const install = installProject(root, { tools }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config));
  try {
    mkdirSync(root);
    const manifest = JSON.stringify({
      name: "studio", private: true, office: { format: 1 },
      dependencies: { "@office/core": "git+https://example.org/core.git#main", effect: "4.2.1", "@effect/platform-bun": "4.2.1" },
    });
    write("package.json", manifest);
    write("pnpm-workspace.yaml", `packages: ["packages/*"]
autoInstallPeers: false
strictPeerDependencies: true
blockExoticSubdeps: true
minimumReleaseAge: 4320
`);
    write("office.ts", 'throw new Error("installation evaluated office.ts");');
    await installedTree(home, root, join(home, "data"));
    const original = await run(install);
    expect(original.coreRevision).toBe("a".repeat(40));
    const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
    write("package.json", manifest.replace("#main", "#next"));
    expectOfficeError(await failureOf(install), "stale pnpm-lock.yaml");
    write("package.json", manifest);
    write("pnpm-lock.yaml", lock.replace('"type":"git"', '"type":"git","path":"/other"'));
    expectOfficeError(await failureOf(install), "wrong Git origin, path");
    const pin = "#" + "b".repeat(40);
    write("package.json", manifest.replace("#main", pin));
    write("pnpm-lock.yaml", lock.replace("#main", pin));
    expectOfficeError(await failureOf(install), "wrong Git origin, path, version or commit");
    expect(await run(verifyInstallation(root, original).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config)))).toEqual(original);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
