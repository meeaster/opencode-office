import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("setup evaluates the owner once and replays the applied gathering once before starting hooks", async () => {
  using o = await lifecycleProject(true);
  o.consent();
  o.pkg("counted", `{
    setup: () => step("setup"), sync: () => step("sync"),
    up: () => step("up"), check: () => step("check").pipe(Effect.as([]))
  }`, String.raw`const step = name => Effect.sync(() => appendFileSync(join(process.env.HOME,"trace"),name+"\n"));`);
  o.select(["counted"], {
    imports: 'import { appendFileSync } from "node:fs";',
    before: String.raw`appendFileSync(process.env.HOME + "/trace","owner\n");`,
  });
  writeFileSync(join(o.state, "office-executor.env"), "EXECUTOR_TOKEN=fixture\nEXECUTOR_ORGANIZATION=org\n");
  const executor = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/health") {
        return new Response("ok");
      }
      return path === "/api/context" ? Response.json({ organization: "org" }) : new Response("unexpected", { status: 404 });
    },
  });
  try {
    const child = Bun.spawn([o.exe, "--office", o.dir, "setup"], {
      cwd: o.dir, env: { ...o.env, EXECUTOR_PORT: String(executor.port) }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status, stdout + stderr).toBe(0);
    expect(o.read("../home/trace")).toBe("owner\nsetup\nsync\nsetup\nup\ncheck\n");
  } finally {
    await executor.stop(true);
  }
}, 40_000);
