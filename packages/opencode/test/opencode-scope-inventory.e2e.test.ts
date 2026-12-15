import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { command, fixture, repoConfig, rootConfig, write } from "./opencode-scope.fixture.ts";

test("compiled offline inventory distinguishes scoped declarations, links and desktop; sync withdraws only its package bundle", async () => {
  let requests = 0;

  const trap = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;

    return new Response("unexpected request", { status: 500 });
  } });

  try {
    using f = await fixture();
    f.select("both", trap.url.origin);
    const path = (file: string) => join(f.dir, file);
    const link = path(".opencode/plugins/common");
    const sync = ["sync", "--packages"];
    const inspect = ["opencode", "inspect", "repos/builder/sample"];

    expect(await f.run(inspect)).toContain("desired registration: server declared, desktop declared: package common");
    await f.run(sync);
    expect(lstatSync(link).isDirectory()).toBe(true);
    symlinkSync("common", path(".opencode/plugins/owner-alias"));
    symlinkSync("../../packages/missing/elsewhere", path(".opencode/plugins/owner-dangling"));
    write(path("opencode.json"), JSON.stringify({ plugins: [
      "./.opencode/plugins/common", "https://hidden-user:hidden-password@hidden-host.invalid/hidden-path?hidden-query",
      "hidden-token-shaped-npm", "./hidden-opaque-component", "hidden-company@1.0.0", "hidden-company@2.0.0",
    ], providers: { fixture: { headers: { Authorization: "hidden-header" } } } }));
    const edited = rootConfig.replace("owner's comment", "edited comment");
    write(path(".opencode/opencode.jsonc"), edited);
    write(join(f.env.XDG_CONFIG_HOME, "opencode/opencode.json"), '{"plugins":["hidden-global-plugin"]}');
    write(f.imports, "");
    const report = await f.run(["--office", f.dir, "opencode", "inspect", relative(f.home, f.repo)], 0, f.home);
    expect(readFileSync(f.imports, "utf8")).toBe("setup\n");
    expect(await f.run(inspect)).toBe(report);
    expect(report).toContain("[folder repos/<folder-2>] configured local directory: repos/<folder-2>/.opencode/opencode.jsonc#plugins[0]");
    expect(report).toContain("[folder repos/<folder-2>/<folder-3>] native config: repos/<folder-2>/<folder-3>/opencode.json");
    expect(report).not.toMatch(/\bdesk\b|builder/);
    expect(report).toContain("Office package copy (declared package): .opencode/plugins/office");
    expect(report).toContain("convention plugin candidate (dangling)");
    const duplicates = report.split("possible duplicate source (same filesystem target; activation not checked):")[1];

    expect(duplicates).toContain("configured local directory: opencode.json#plugins[0]");
    expect(duplicates).toContain("Office package copy (declared package): .opencode/plugins/common");
    expect(report).toContain("same package name or ID; versions not resolved");
    expect(report).toContain("bundle present; listed in app-machine opencode.json");
    expect(report).not.toContain("hidden-");
    expect(report).toContain("runtime not checked");
    expect(readFileSync(f.imports, "utf8")).toBe("setup\nsetup\n");
    expect(requests).toBe(0);
    expect(await f.run(["opencode", "inspect", "repos/sibling"])).not.toContain("configured local directory: repos/");
    expect((await f.run(["opencode", "inspect", ".opencode"])).match(/native config: \.opencode\/opencode\.jsonc/g)).toHaveLength(1);
    const before = f.read(".opencode/plugins/common/index.js");
    f.write("packages/local/index.ts", 'throw Error("unread");\n' + f.read("packages/local/index.ts"));
    expect(await f.run(inspect, 1)).toContain("unread");
    expect(await f.run(sync, 1)).toContain("unread");
    expect(f.read(".opencode/plugins/common/index.js")).toBe(before);
    f.select();
    await f.run(sync);
    await f.run(["sync"]);
    expect(existsSync(link)).toBe(false);
    expect(readlinkSync(path(".opencode/plugins/owner-alias"))).toBe("common");
    expect(readlinkSync(path(".opencode/plugins/owner-dangling"))).toBe("../../packages/missing/elsewhere");
    expect(readFileSync(path("repos/builder/.opencode/plugins/independent.js"), "utf8")).toBe(command("native-command"));
    expect(readFileSync(path("repos/builder/.opencode/opencode.jsonc"), "utf8")).toBe(repoConfig);
    expect(readFileSync(path(".opencode/opencode.jsonc"), "utf8")).toBe(edited);
    expect(requests).toBe(0);
    // A redirected plugin folder is never followed, even for a declared package.
    rmSync(path(".opencode/plugins"), { recursive: true });
    symlinkSync(f.env.OFFICE_APP_CONFIG_DIR, path(".opencode/plugins"));
    expect(await f.run(sync, 1)).toContain("refusing to follow or replace it");
    expect(existsSync(join(f.env.OFFICE_APP_CONFIG_DIR, "office"))).toBe(false);
  } finally {
    await trap.stop(true);
  }
}, 60_000);

test("hostile inspect arguments cannot inject lines or disclose paths", async () => {
  using f = await fixture();
  expect(await f.run(["opencode", "inspect", ".."], 1)).toContain("inside the selected office");
  const flag = await f.run(["opencode", "inspect", "--hidden-flag\nINJECTED"], 1);
  const folder = join(f.home, "hidden-lookup\nINJECTED");
  const failed = await f.run(["opencode", "inspect", folder], 1);
  const explicit = await f.run(["--office", f.dir, "opencode", "inspect", folder], 1);
  expect(flag).toContain("usage: office opencode inspect [folder]");
  expect(flag).not.toContain("INJECTED");
  expect(explicit).toContain("inspect requires an existing folder");
  expect(explicit).not.toMatch(/hidden-lookup|INJECTED/);
  expect(failed).not.toMatch(/hidden-lookup|INJECTED/);
});
