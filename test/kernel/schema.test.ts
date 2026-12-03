import { Result } from "effect";
import { expect, test } from "bun:test";

import { parse } from "yaml";

import { decode } from "../../src/parse.ts";
import { OfficeConfig, resolveTools } from "../../src/schema.ts";
import type { ResolvedTools } from "../../src/schema.ts";

const host = "opencode:\n  mode: host\n  url: http://127.0.0.1:49374\n";

/** The schema's errors for an office.yaml named t with `rest` after its name, and a host server unless `rest` names its own. */
function errors(rest: string): Array<string> {
  const result = decode(OfficeConfig, parse(`name: t\n${/^opencode:/m.test(rest) ? "" : host}${rest}`));

  return Result.isSuccess(result) ? [] : result.failure;
}

test("opencode names the server on this machine, which every office.yaml has", () => {
  expect(errors(host)).toEqual([]);
  expect(Result.isSuccess(decode(OfficeConfig, parse("name: t\n")))).toBe(false);

  for (const container of ["opencode: container\n", "opencode:\n"]) {
    expect(errors(container)).toEqual(["opencode: must be { mode: host, url: <the server's URL> }"]);
  }
  expect(errors("opencode: { mode: container }\n")).toEqual(["opencode.mode: must be host", "opencode.url: Missing key"]);
  expect(errors("opencode: { mode: host }\n")).toEqual(["opencode.url: Missing key"]);
  expect(errors("opencode: { mode: host, url: nope }\n")).toEqual(["opencode.url: must be a URL such as http://127.0.0.1:49374"]);
});

test("the wildcard listen host is opt-in for managed hosts with an IPv4 loopback client URL", () => {
  const listening = host + "  listen_host: 0.0.0.0\n";
  const managed = listening + "  managed: true\n";

  expect(errors(managed)).toEqual([]);
  expect(errors(listening).join("\n")).toContain("requires opencode.managed");
  expect(errors(managed.replace("127.0.0.1", "[::1]")).join("\n")).toContain("IPv4 loopback");
  expect(errors(managed.replace("127.0.0.1", "0.0.0.0")).join("\n")).toContain("loopback HTTP origin");
});

test("server commands and encrypted secrets need a managed server", () => {
  const commands = "  env_commands:\n    GITHUB_MCP_TOKEN: gh auth token\n";
  const secrets = "secrets:\n  server: secrets/server.enc.yaml\n";

  expect(errors(host + "  managed: true\n" + commands + secrets)).toEqual([]);
  expect(errors(host + commands).join("\n")).toContain("requires opencode.managed: true");
  expect(errors(host + secrets)).toEqual(["secrets.server: requires opencode.managed: true"]);
  expect(errors(host + "  managed: true\n" + "secrets:\n  server: secrets/./provided/office.enc.json\n")).toEqual(["secrets.server: can't be in secrets/provided/, which holds the stores read on demand"]);
  expect(errors(host + "  managed: true\n" + commands.replace("GITHUB_MCP_TOKEN", "PATH"))).not.toEqual([]);
  expect(errors(host.replace("127.0.0.1", "example.org") + "  managed: true\n").join("\n")).toContain("loopback HTTP origin");
});

/** The resolved tools of an office.yaml named t with `rest` after its name. */
function tools(rest: string) {
  const result = decode(OfficeConfig, parse(`name: t\n${host}${rest}`));

  if (Result.isFailure(result)) {
    throw new Error(result.failure.join("\n"));
  }

  return resolveTools(result.success);
}

test("tools takes a version or a mapping per runtime, and refuses unknown keys and enabled outside sfw", () => {
  expect(errors("minimum_release_age: 3d\ntools:\n  opencode: { version: 2.3.2, minimum_release_age: 0d }\n  mise: 2026.11.9\n  executor:\n    version: 2.0.0-beta.49\n    minimum_release_age: 7d\n  sfw: { version: 1.16.0, enabled: false }\n")).toEqual([]);
  expect(errors("tools:\n  node: 26.0.0\n")).toEqual(["tools: has an unknown key node: tools maps opencode, executor, mise and sfw"]);
  // Claude Code and Codex are packages now, which install and update them; tools pins neither.
  expect(errors("tools:\n  claude: 2.1.327\n  codex: { version: 0.170.0 }\n")).toEqual(["tools: has an unknown key claude: tools maps opencode, executor, mise and sfw", "tools: has an unknown key codex: tools maps opencode, executor, mise and sfw"]);
  expect(errors("tools:\n  opencode: { version: 2.3.2, age: 1d }\n")).toEqual(["tools.opencode: has an unknown key age: an entry maps version and minimum_release_age"]);
  expect(errors("tools:\n  executor: { version: 2.0.0-beta.49, enabled: false }\n")).toEqual(["tools.executor: has enabled, which only sfw (Socket Firewall) has"]);
  expect(errors("tools:\n  sfw: { version: 1.16.0, pinned: true }\n")).toEqual(["tools.sfw: has an unknown key pinned: an entry maps version, minimum_release_age and enabled"]);
  expect(errors("minimum_release_age: 3 days\n")).toEqual(["minimum_release_age: must be an age such as 36h, 1d or 2w"]);
  // The office's age is top-level; under tools it is an unknown key like any other.
  expect(errors("tools:\n  minimum_release_age: 3d\n")).toEqual(["tools: has an unknown key minimum_release_age: tools maps opencode, executor, mise and sfw"]);
  expect(errors("packages:\n  - name: demo\n    minimum_release_age: 0d\n  - name: other\n    minimum_release_age: soon\n")).toEqual(["packages[1].minimum_release_age: must be an age such as 36h, 1d or 2w"]);
  expect(errors("tools:\n  mise: 2026.11\n")).toEqual(["tools.mise: must be a version such as 2.3.0, or a mapping of version and minimum_release_age"]);
  expect(errors("tools:\n  opencode: { version: latest }\n")).toEqual(["tools.opencode.version: must be a version such as 2.3.0"]);
});

test("unknown keys in office.yaml are refused", () => {
  expect(errors("versions:\n  opencode: 2.3.2\n")).toEqual(["versions: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);
  // Cron's configuration is the cron package's settings: the keys before it are unknown like any other.
  expect(errors("cron:\n  heartbeat: { schedule: '@hourly', script: heartbeat.sh }\n")).toEqual(["cron: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);
  expect(errors("executor:\n  notifications: assistant\n")).toEqual(["executor: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);
  // References are the references package's settings.
  expect(errors("references:\n  - { name: docs, url: https://example.com/docs.git }\n")).toEqual(["references: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);

  expect(errors("packages:\n  - name: office\n    cron: { upgrade-tools: { enabled: false } }\n")).toEqual(["packages[0].cron: must be a mapping of the fields this schema knows"]);
});

test("empty lists and settings read as empty, a package from a repository carries its source, and each entry's problems are named", () => {
  const result = decode(OfficeConfig, parse("name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nplugins: ~\npackages:\n  - name: demo\n    settings:\n  - name: notes\n    repo: https://example.com/acme/packages.git\n    path: notes\n    ref: v1\n    track: v1.*\n    minimum_release_age: 1d\n"));

  expect(Result.isSuccess(result) && result.success).toEqual({
    name: "t",
    opencode: { mode: "host", url: "http://127.0.0.1:49374", managed: false },
    plugins: [],
    packages: [
      { name: "demo", settings: {}, source: undefined },
      { name: "notes", settings: {}, source: { repo: "https://example.com/acme/packages.git", path: "notes", ref: "v1", track: "v1.*" }, minimumReleaseAge: "1d" },
    ],
  });

  // One entry's wrong type doesn't hide another entry's failed rule.
  expect(errors("packages:\n  - name: demo\n    repo: https://example.com/acme/packages.git\n  - name: other\n    settings: 3\n")).toEqual([
    "packages[0]: needs repo, path and ref together, or none of them for a built-in package or one in packages/<name>/",
    "packages[1].settings: must map setting names to values",
  ]);
  expect(errors("packages:\n  - name: demo\n  - name: demo\n")).toEqual(["packages: lists a name twice"]);
});

test("tools defaults to a three-day age for everything, and a runtime without its own inherits the office's", () => {
  const runtime = { version: undefined, minimumReleaseAge: "3d" };
  const defaults: ResolvedTools["runtimes"] = { opencode: runtime, executor: runtime, mise: runtime, sfw: runtime };

  expect(tools("")).toEqual({ minimumReleaseAge: "3d", runtimes: defaults, pinsVersions: false, socketFirewall: true } satisfies ResolvedTools);

  const resolved = tools("minimum_release_age: 1d\ntools:\n  opencode: { version: 2.3.2, minimum_release_age: 0d }\n  mise: 2026.11.9\n  sfw:\n    enabled: false\n");

  expect(resolved.minimumReleaseAge).toBe("1d");
  expect(resolved.runtimes.opencode).toEqual({ version: "2.3.2", minimumReleaseAge: "0d" });
  expect(resolved.runtimes.mise).toEqual({ version: "2026.11.9", minimumReleaseAge: "1d" });
  expect(resolved.runtimes.sfw).toEqual({ version: undefined, minimumReleaseAge: "1d" });
  expect(resolved.pinsVersions).toBe(true);
  expect(resolved.socketFirewall).toBe(false);
});
