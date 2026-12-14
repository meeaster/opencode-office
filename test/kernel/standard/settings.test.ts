import { expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { Settings as OpenCode } from "../../../packages/opencode/settings.ts";
import { Settings as Secrets } from "../../../packages/secrets/declared.ts";
import { Settings as Tools } from "../../../packages/tools/settings.ts";

const strict = { onExcessProperty: "error" } as const;

test("only a tracked runtime can override the workspace age, and nothing has an off switch", () => {
  const decode = Schema.decodeUnknownResult(Tools, strict);

  for (const settings of [
    { executor: { pin: "1.2.3", track: "release" } },
    { mise: { pin: "1.2.3", minimum_release_age: "1d" } },
    { mise: { track: "release", enabled: false } },
    { sfw: { version: "1.2.3" } },
    { sfw: { pin: "latest" } },
    { ages: { github: "-1h" } },
  ]) {
    expect(Result.isFailure(decode(settings))).toBe(true);
  }
});

test("a listener has a loopback origin and can't replace startup variables", () => {
  const decode = Schema.decodeUnknownResult(OpenCode, strict);
  const url = "http://localhost:49374";

  for (const server of [
    { url: "http://example.org" },
    { url: url + "/api" },
    { url: "http://[::1]", listen_host: "0.0.0.0" },
    { url, env_commands: { PATH: "echo path" } },
    { url, env_commands: { OFFICE_ROOT: "pwd" } },
  ]) {
    expect(Result.isFailure(decode({ server }))).toBe(true);
  }
});

test("plugin checkouts have unique names and leave office's plugin alone", () => {
  const plugin = { name: "remote", repo: "https://example.org/plugin.git" };
  const decode = Schema.decodeUnknownResult(OpenCode, strict);

  expect(Result.isFailure(decode({ plugins: [plugin, plugin] }))).toBe(true);
  expect(Result.isFailure(decode({ plugins: [{ ...plugin, name: "office" }] }))).toBe(true);
});

test("server secrets cannot expose on-demand stores or the Executor owner's login", () => {
  const decode = Schema.decodeUnknownResult(Secrets, strict);

  for (const settings of [
    { server: "./secrets/../secrets/provided/github.enc.json" },
    { server: "secrets/executor-owner.enc.json" },
    { server: "private/owner.enc.json", executor_owner: "./private/owner.enc.json" },
  ]) {
    expect(Result.isFailure(decode(settings))).toBe(true);
  }
});
