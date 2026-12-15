import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fixture, write } from "./opencode-scope.fixture.ts";

test("gui dev evaluates once and watches the declared panel, refusing redirected assets", async () => {
  using f = await fixture();
  const pkg = join(f.dir, "packages/local");
  const panel = join(f.env.OFFICE_APP_PANELS_DIR, "common/gui-experimental.cjs");
  const sync = ["sync", "--packages"];
  const setups = () => readFileSync(f.imports, "utf8").split("\n").filter(Boolean).length;
  f.select("both");
  await f.run(sync);
  const settled = setups();
  const dev = Bun.spawn([f.exe, "opencode", "gui", "dev", "common"], { cwd: f.dir, env: f.env, stdout: "pipe", stderr: "pipe" });
  const timeout = setTimeout(() => dev.kill("SIGKILL"), 10_000);

  try {
    let watching = "";
    const reader = dev.stdout.getReader();

    while (!watching.includes("watching packages/local/desktop/built.cjs")) {
      const next = await reader.read();

      if (next.done) {
        throw new Error(await new Response(dev.stderr).text());
      }
      watching += new TextDecoder().decode(next.value);
    }

    write(join(pkg, "desktop/built.cjs"), "// watched build");

    for (let i = 0; i < 80 && readFileSync(panel, "utf8") !== "// watched build"; i++) {
      await Bun.sleep(50);
    }
    expect(readFileSync(panel, "utf8")).toBe("// watched build");
    expect(setups()).toBe(settled + 1);
    f.write("office.ts", 'throw Error("must not re-evaluate");');
    write(join(pkg, "desktop/built.cjs"), "// still disk only");

    for (let i = 0; i < 80 && readFileSync(panel, "utf8") !== "// still disk only"; i++) {
      await Bun.sleep(50);
    }
    expect(readFileSync(panel, "utf8")).toBe("// still disk only");
    expect(setups()).toBe(settled + 1);
  } finally {
    clearTimeout(timeout);
    dev.kill();
    await dev.exited;
  }

  // A bundle folder or a bundle that leads elsewhere through a link is refused before any copy.
  f.select("both");
  await f.run(sync);
  const synced = readFileSync(panel, "utf8");
  write(join(f.dir, "builds/desktop/built.cjs"), "// built elsewhere");
  rmSync(join(pkg, "desktop"), { recursive: true });
  symlinkSync("../../builds/desktop", join(pkg, "desktop"));
  expect(await f.run(["opencode", "gui", "dev", "common"], 1)).toContain("panel's folder leads outside the package");
  rmSync(join(pkg, "desktop"));
  mkdirSync(join(pkg, "desktop"));
  write(join(pkg, "other.cjs"), "// another file");
  symlinkSync("../other.cjs", join(pkg, "desktop/built.cjs"));
  expect(await f.run(["opencode", "gui", "dev", "common"], 1)).toContain("without redirected paths: desktop/built.cjs");
  expect(readFileSync(panel, "utf8")).toBe(synced);
}, 60_000);
