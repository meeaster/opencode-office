import { Result } from "effect";
import { expect, test } from "bun:test";

import { decode } from "../../src/parse.ts";
import { OfficeConfig, resolveTools } from "../../src/schema.ts";
import type { ResolvedTools } from "../../src/schema.ts";

const opencode = { url: "http://127.0.0.1:49374" };

function errors(input: unknown): Array<string> {
  const result = decode(OfficeConfig, input);
  return Result.isSuccess(result) ? [] : result.failure;
}

test("opencode is optional, requires a URL, and rejects the former mode and managed keys", () => {
  expect(errors({ name: "t" })).toEqual([]);
  expect(errors({ name: "t", opencode })).toEqual([]);
  expect(errors({ name: "t", opencode: {} })).toEqual(["opencode.url: Missing key"]);
  expect(errors({ name: "t", opencode: { url: "nope" } })).toEqual(["opencode.url: must be a URL such as http://127.0.0.1:49374"]);
  for (const [key, value] of Object.entries({ mode: "host", managed: true })) {
    expect(errors({ name: "t", opencode: { ...opencode, [key]: value } })).toEqual([`opencode.${key}: Expected no excess property`]);
  }
});

test("managed server settings require a loopback origin and secrets require a server", () => {
  const secrets = { server: "secrets/server.enc.yaml" };
  expect(errors({ name: "t", opencode: { ...opencode, env_commands: { GITHUB_MCP_TOKEN: "gh auth token" } }, secrets })).toEqual([]);
  expect(errors({ name: "t", opencode: { ...opencode, listen_host: "0.0.0.0" } })).toEqual([]);
  expect(errors({ name: "t", opencode: { url: "http://[::1]:49374", listen_host: "0.0.0.0" } }).join("\n")).toContain("IPv4 loopback");
  expect(errors({ name: "t", opencode: { url: "http://example.org:49374" } }).join("\n")).toContain("loopback HTTP origin");
  expect(errors({ name: "t", secrets }).join("\n")).toContain("requires an OpenCode server in office.ts");
  expect(errors({ name: "t", opencode, secrets: { server: "secrets/./provided/office.enc.json" } })).toEqual(["secrets.server: can't be in secrets/provided/, which holds the stores read on demand"]);
  expect(errors({ name: "t", opencode: { ...opencode, env_commands: { PATH: "gh auth token" } } })).not.toEqual([]);
});

test("tools takes a version or a mapping per runtime, and refuses unknown keys and enabled outside sfw", () => {
  expect(errors({ name: "t", minimum_release_age: "3d", tools: { mise: "2026.11.9", executor: { version: "2.0.0-beta.49", minimum_release_age: "7d" }, sfw: { version: "1.16.0", enabled: false } } })).toEqual([]);
  expect(errors({ name: "t", tools: { node: "26.0.0" } })).toEqual(["tools: has an unknown key node: tools maps executor, mise and sfw"]);
  // Claude Code and Codex are packages now, which install and update them; tools pins neither.
  expect(errors({ name: "t", tools: { claude: "2.1.327", codex: { version: "0.170.0" } } })).toEqual(["tools: has an unknown key claude: tools maps executor, mise and sfw", "tools: has an unknown key codex: tools maps executor, mise and sfw"]);
  expect(errors({ name: "t", tools: { opencode: "2.3.2" } })).toEqual(["tools: has an unknown key opencode: tools maps executor, mise and sfw"]);
  expect(errors({ name: "t", tools: { mise: { version: "2.3.2", age: "1d" } } })).toEqual(["tools.mise: has an unknown key age: an entry maps version and minimum_release_age"]);
  expect(errors({ name: "t", tools: { executor: { version: "2.0.0-beta.49", enabled: false } } })).toEqual(["tools.executor: has enabled, which only sfw (Socket Firewall) has"]);
  expect(errors({ name: "t", tools: { sfw: { version: "1.16.0", pinned: true } } })).toEqual(["tools.sfw: has an unknown key pinned: an entry maps version, minimum_release_age and enabled"]);
  expect(errors({ name: "t", minimum_release_age: "3 days" })).toEqual(["minimum_release_age: must be an age such as 36h, 1d or 2w"]);
  // The office's age is top-level; under tools it is an unknown key like any other.
  expect(errors({ name: "t", tools: { minimum_release_age: "3d" } })).toEqual(["tools: has an unknown key minimum_release_age: tools maps executor, mise and sfw"]);
  expect(errors({ name: "t", packages: [{ name: "demo", minimum_release_age: "0d" }, { name: "other", minimum_release_age: "soon" }] })).toEqual(["packages[1].minimum_release_age: must be an age such as 36h, 1d or 2w"]);
  expect(errors({ name: "t", tools: { mise: 2026.11 } })).toEqual(["tools.mise: must be a version such as 2.3.0, or a mapping of version and minimum_release_age"]);
  expect(errors({ name: "t", tools: { mise: { version: "latest" } } })).toEqual(["tools.mise.version: must be a version such as 2.3.0"]);
});

test("unknown keys in the office config are refused", () => {
  expect(errors({ name: "t", versions: { opencode: "2.3.2" } })).toEqual(["versions: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);
  // Cron's configuration is the cron package's settings: the keys before it are unknown like any other.
  expect(errors({ name: "t", cron: { heartbeat: { schedule: "@hourly", script: "heartbeat.sh" } } })).toEqual(["cron: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);
  expect(errors({ name: "t", executor: { notifications: "assistant" } })).toEqual(["executor: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);
  // References are the references package's settings.
  expect(errors({ name: "t", references: [{ name: "docs", url: "https://example.com/docs.git" }] })).toEqual(["references: must be a mapping of name, state, opencode, git, secrets, minimum_release_age, tools, plugins and packages"]);

  expect(errors({ name: "t", packages: [{ name: "office", cron: { "upgrade-tools": { enabled: false } } }] })).toEqual(["packages[0].cron: must be a mapping of the fields this schema knows"]);
});

test("empty lists and settings read as empty, a package from a repository carries its source, and each entry's problems are named", () => {
  const result = decode(OfficeConfig, {
    name: "t", opencode, plugins: null,
    packages: [
      { name: "demo", settings: null },
      { name: "notes", repo: "https://example.com/acme/packages.git", path: "notes", ref: "v1", track: "v1.*", minimum_release_age: "1d" },
    ],
  });

  expect(Result.isSuccess(result) && result.success).toEqual({
    name: "t",
    opencode: { url: "http://127.0.0.1:49374" },
    plugins: [],
    packages: [
      { name: "demo", settings: {}, source: undefined },
      { name: "notes", settings: {}, source: { repo: "https://example.com/acme/packages.git", path: "notes", ref: "v1", track: "v1.*" }, minimumReleaseAge: "1d" },
    ],
  });

  // One entry's wrong type doesn't hide another entry's failed rule.
  expect(errors({ name: "t", packages: [{ name: "demo", repo: "https://example.com/acme/packages.git" }, { name: "other", settings: 3 }] })).toEqual([
    "packages[0]: needs repo, path and ref together, or none of them for a built-in package or one in packages/<name>/",
    "packages[1].settings: must map setting names to values",
  ]);
  expect(errors({ name: "t", packages: [{ name: "demo" }, { name: "demo" }] })).toEqual(["packages: lists a name twice"]);
});

test("tools defaults to a three-day age for everything, and a runtime without its own inherits the office's", () => {
  const runtime = { version: undefined, minimumReleaseAge: "3d" };
  const defaults: ResolvedTools["runtimes"] = { executor: runtime, mise: runtime, sfw: runtime };

  expect(resolveTools({})).toEqual({ minimumReleaseAge: "3d", runtimes: defaults, pinsVersions: false, socketFirewall: true } satisfies ResolvedTools);

  const result = decode(OfficeConfig, { name: "t", minimum_release_age: "1d", tools: { mise: "2026.11.9", sfw: { enabled: false } } });
  if (Result.isFailure(result)) {
    throw new Error(result.failure.join("\n"));
  }
  const resolved = resolveTools(result.success);

  expect(resolved.minimumReleaseAge).toBe("1d");
  expect(resolved.runtimes.executor).toEqual({ version: undefined, minimumReleaseAge: "1d" });
  expect(resolved.runtimes.mise).toEqual({ version: "2026.11.9", minimumReleaseAge: "1d" });
  expect(resolved.runtimes.sfw).toEqual({ version: undefined, minimumReleaseAge: "1d" });
  expect(resolved.pinsVersions).toBe(true);
  expect(resolved.socketFirewall).toBe(false);
});
