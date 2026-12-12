import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { definitionFixture } from "../../../test/support/package-definition.fixture.ts";
import { definitionText, writePackage } from "../../../test/support/test-package.ts";

const { exe, fixture } = definitionFixture({ second: false, initialize: false });

const connection = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  port: Schema.Int, token: Schema.NonEmptyString, office: Schema.String,
})));

test("compiled desktop serve authenticates package APIs with Office services and lets sync publish while serving", async () => {
  const f = fixture("desktop-test");
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const url = `http://127.0.0.1:${port}`;
  const file = join(f.home, ".local/share/office/desktop-test/data/desktop/connection.json");

  writePackage(join(f.dir, "packages/demo/office.ts"), definitionText(`{
    setup: ctx => desktop.apis.add(ctx, {
      handle: ({ office, request, path }) => Effect.gen(function* () {
        if (path === "/fail") return yield* new PackageError({ message: "private detail" });
        const fs = yield* FileSystem.FileSystem;
        const config = yield* fs.exists(office.dir + "/office.yaml");
        return Response.json({ config, path, query: new URL(request.url).search });
      }),
    }),
  }`, 'import { desktop } from "@office/desktop";'), { dependencies: ["desktop"] });
  // Stop the native build after publication and credential setup, before fetching Rune or touching Windows.
  f.select(`  - name: systemd\n  - name: desktop\n    settings: {port: ${port}, runeSource: ${f.home}/absent-rune}\n  - name: demo\n`);
  expect(f.cli(1, "sync", "--packages")).toContain("absent-rune");
  const endpoint = connection(readFileSync(file, "utf8"));
  expect(endpoint).toMatchObject({ port, office: "desktop-test" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const headers = { authorization: `Bearer ${endpoint.token}` };
  const child = Bun.spawn([exe, "--office", f.dir, "desktop", "serve"], { cwd: f.dir, env: f.env, stderr: "pipe", stdout: "pipe" });

  try {
    const deadline = Date.now() + 5000;
    while (child.exitCode === null && Date.now() < deadline) {
      if (await fetch(`${url}/health`).catch(() => undefined)) {
        break;
      }
      await Bun.sleep(25);
    }
    if (child.exitCode !== null) {
      throw new Error(await child.stderr.text());
    }
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ office: "desktop-test", launcher: expect.any(Number) });
    expect((await fetch(`${url}/health`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${url}/api/demo`)).status).toBe(401);
    expect((await fetch(`${url}/api/demo`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${url}/api/demo`, { headers: { ...headers, origin: "https://example.org" } })).status).toBe(403);
    expect((await fetch(`${url}/api/missing`, { headers })).status).toBe(404);
    const failed = await fetch(`${url}/api/demo/fail`, { headers });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Desktop API request failed" });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const rejected = await fetch(`${url}/api/demo/items/1`, { method, headers });
      expect(rejected.status).toBe(405);
      expect(rejected.headers.get("allow")).toBe("GET");
    }
    const result = await fetch(`${url}/api/demo/items/1?q=yes`, { headers });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ config: true, path: "/items/1", query: "?q=yes" });

    f.select("");
    f.cli(0, "sync", "--packages");
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill();
    await child.exited;
  }
});
