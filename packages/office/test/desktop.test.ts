import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { chooseVersion, debugApp, officeSettings, serverVersion } from "../skills/opencode-plugin/scripts/desktop.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-"));

  scratch.push(dir);

  return dir;
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const gate = "return!e.packaged||e.channel===`beta`";

/** An extracted app in a cache folder, its app.asar holding `main` between header and trailer bytes. */
function extracted(main: string) {
  const cache = temporary();
  const stock = join(cache, "2.4.3-x86_64");

  write(join(stock, "squashfs-root/ai.opencode"), "#!/bin/sh\n");
  write(join(stock, "squashfs-root/resources/app.asar"), `HEADER{"offset":"0"}${main}TRAILER`);
  write(join(stock, "squashfs-root/resources/app.asar.unpacked/native.node"), "native");
  symlinkSync("ai.opencode", join(stock, "squashfs-root/AppRun"));

  return { cache, stock };
}

test("debugApp patches the one gate at the same length in a copy and leaves the stock app as it was", () => {
  const { cache, stock } = extracted(`x;function d(e){${gate}};y`);
  const before = readFileSync(join(stock, "squashfs-root/resources/app.asar"), "latin1");
  const folder = debugApp(stock);
  const after = readFileSync(join(folder, "squashfs-root/resources/app.asar"), "latin1");

  expect(folder).toBe(`${stock}-debug`);
  expect(after).toBe(before.replace(gate, "return!0".padEnd(gate.length)));
  expect(after.length).toBe(before.length);
  expect(readFileSync(join(stock, "squashfs-root/resources/app.asar"), "latin1")).toBe(before);
  expect(statSync(join(folder, "squashfs-root/ai.opencode")).ino).toBe(statSync(join(stock, "squashfs-root/ai.opencode")).ino);
  expect(readFileSync(join(folder, "squashfs-root/resources/app.asar.unpacked/native.node"), "utf8")).toBe("native");
  expect(readFileSync(join(folder, "squashfs-root/AppRun"), "utf8")).toBe("#!/bin/sh\n");
  expect(readdirSync(cache).sort()).toEqual(["2.4.3-x86_64", "2.4.3-x86_64-debug"]);
});

test.each([
  ["no", "x;function d(e){return!0};y", /found no debugBuild\(\) gate/],
  ["two", `x;function d(e){${gate}};function f(t){${gate.replaceAll("e.", "t.")}};y`, /found 2 matches/],
])("debugApp with %s gates fails and writes nothing", (_, main, message) => {
  const { cache, stock } = extracted(main);
  const before = readFileSync(join(stock, "squashfs-root/resources/app.asar"));

  expect(() => debugApp(stock)).toThrow(message);
  expect(readdirSync(cache)).toEqual(["2.4.3-x86_64"]);
  expect(readFileSync(join(stock, "squashfs-root/resources/app.asar"))).toEqual(before);
});

test("chooseVersion prefers --version, then the running server, then the installed version", () => {
  expect(chooseVersion({ flag: "2.3.0", server: "2.4.4", installed: "2.4.3" })).toEqual({ version: "2.3.0" });
  expect(chooseVersion({ server: "2.4.4", installed: "2.4.3" })).toEqual({ version: "2.4.4" });
  expect(chooseVersion({ installed: "2.4.3" })).toEqual({ version: "2.4.3" });
  expect(chooseVersion({})).toEqual({ version: undefined });
});

test("installedVersion prefers the native installation, falls back to PATH, and rejects invalid output", () => {
  const root = temporary();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const native = join(home, ".opencode/bin/opencode");
  const pathBinary = join(bin, "opencode");
  const module = new URL("../skills/opencode-plugin/scripts/desktop.ts", import.meta.url).href;

  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  write(pathBinary, "#!/bin/sh\nprintf '2.4.3\\n'\n");
  chmodSync(pathBinary, 0o755);
  write(native, "#!/bin/sh\nif [ -n \"$BUN_BE_BUN\" ]; then printf '1.4.4\\n'; else printf 'opencode v2.4.4\\n'; fi\n");
  chmodSync(native, 0o755);

  const readVersion = (bunBeBun = false) => {
    const result = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", `import { installedVersion } from ${JSON.stringify(module)}; console.log(installedVersion() ?? "missing")`], {
      env: { ...process.env, HOME: home, PATH: bin, BUN_BE_BUN: bunBeBun ? "1" : "" },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };

  expect(readVersion()).toBe("2.4.4");
  expect(readVersion(true)).toBe("2.4.4");
  write(native, "#!/bin/sh\nprintf 'not-a-release\\n'\n");
  expect(readVersion()).toBe("2.4.3");
  rmSync(native);
  expect(readVersion()).toBe("2.4.3");
  write(pathBinary, "#!/bin/sh\nprintf '2.4.3\\n'\nexit 1\n");
  expect(readVersion()).toBe("missing");
  rmSync(pathBinary);
  expect(readVersion()).toBe("missing");
});

test("serverVersion asks <url>/api/info with the password OpenCode registered for that server, and is undefined without a release version", async () => {
  const state = temporary();
  let version = "2.4.4";
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      calls++;
      return new URL(request.url).pathname === "/api/info" && request.headers.get("authorization") === `Basic ${btoa("opencode:secret")}`
        ? Response.json({ version, pid: 2 })
        : new Response("", { status: 401 });
    },
  });
  const url = `http://localhost:${server.port}`;

  try {
    expect(await serverVersion(url, state)).toBeUndefined();
    write(join(state, "opencode/service.json"), JSON.stringify({ url: "http://127.0.0.1:1", password: "other" }));
    expect(await serverVersion(url, state)).toBeUndefined();
    expect(calls).toBe(0);
    write(join(state, "opencode/service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}`, password: "secret", version }));
    expect(await serverVersion(url, state)).toBe("2.4.4");
    version = "../../escape";
    expect(await serverVersion(url, state)).toBeUndefined();
  } finally {
    await server.stop(true);
  }

  expect(await serverVersion(url, state)).toBeUndefined();
});

const settings = (url: string) => JSON.stringify({ packages: { opencode: { server: { url } } } });

test("officeSettings discovers only the nearest format-1 office's applied loopback address", () => {
  const office = temporary();
  const folder = join(office, "packages/projects");
  write(join(office, "package.json"), '{"office":{"format":1}}');
  write(join(office, "office.ts"), 'throw new Error("never evaluate")');
  write(join(folder, "package.json"), '{"name":"@me/projects"}');
  write(join(office, ".office/runtime/settings.json"), settings("http://127.0.0.1:4096"));
  expect(officeSettings(folder)).toEqual({ url: "http://127.0.0.1:4096" });
  write(join(office, "packages/package.json"), '{"office":{"format":1}}');
  expect(officeSettings(folder)).toEqual({});
  write(join(office, "packages/.office/runtime/settings.json"), settings("http://remote.invalid"));
  expect(officeSettings(folder)).toEqual({});
  rmSync(join(office, "packages/.office"), { recursive: true });
  symlinkSync(join(office, ".office"), join(office, "packages/.office"));
  expect(officeSettings(folder)).toEqual({});
});
