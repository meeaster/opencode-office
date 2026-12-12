import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Queue } from "effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import { appliedSettingsPath } from "@office/core/sdk/applied-settings";
import { registerAgentDesktop } from "../plugin/registration.ts";

test("the plugin registers only a release that meets the version applied from the package settings", async () => {
  const office = mkdtempSync(join(tmpdir(), "agent-desktop-tool-"));
  const tools = join(office, "tools");
  const generation = join(tools, "generations/test");
  const path = join(generation, "agent-desktop.exe");
  const contents = "fixture executable";
  const sha256 = `sha256:${createHash("sha256").update(contents).digest("hex")}`;

  const activate = (version: string) => {
    writeFileSync(join(generation, "applied.json"), JSON.stringify({
      tools: { "agent-desktop-windows": { version, identity: sha256, names: [], bin: { "agent-desktop.exe": { path, sha256 } } } },
      highest: {},
    }));
  };

  // As office sync publishes them: a whole new snapshot renamed into place.
  const settings = (version: string) => {
    writeFileSync(join(office, ".office/runtime/settings.next"), JSON.stringify({ packages: { "agent-desktop": { version } } }));
    renameSync(join(office, ".office/runtime/settings.next"), join(office, appliedSettingsPath));
  };

  const program = Effect.gen(function* () {
    const reloads = yield* Queue.unbounded<void>();
    let transform: ((editor: MCPEditor) => void) | undefined;

    const registrations = () => {
      const commands: Array<Array<string>> = [];

      transform?.({
        list: () => [],
        get: () => undefined,
        set(name, server) {
          if (name === "agent-desktop" && server.type === "local") {
            commands.push([...server.command]);
          }
        },
        update() {},
        remove() {},
      });

      return commands;
    };

    // A new applied version reaches the plugin through its watch, which reloads the servers.
    const applied = (version: string) => Effect.sync(() => settings(version)).pipe(Effect.andThen(Queue.take(reloads)), Effect.timeout("3 seconds"));

    yield* registerAgentDesktop({
      transform: callback => Effect.sync(() => {
        transform = callback;

        return { dispose: Effect.void };
      }),
      reload: () => Queue.offer(reloads, undefined).pipe(Effect.asVoid),
    }, "/package", office);

    activate("1.3.0");
    expect(registrations()).toEqual([]);

    yield* applied("1.3.0");
    expect(registrations()[0]?.[2]).toBe(path);

    activate("1.3.1");
    yield* applied("1.3.1");
    const key = createHash("sha256").update(office).digest("hex").slice(0, 16);

    expect(registrations()).toEqual([["/bin/bash", "/package/launch.sh", path, key, "mcp"]]);

    writeFileSync(join(generation, "applied.json"), "{");
    expect(registrations()[0]?.[2]).toBe(path);

    writeFileSync(path, "changed executable");
    expect(registrations()).toEqual([]);
  });

  try {
    mkdirSync(generation, { recursive: true });
    mkdirSync(join(office, ".office/runtime"), { recursive: true });
    writeFileSync(join(office, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools }));
    writeFileSync(path, contents, { mode: 0o755 });
    symlinkSync(generation, join(tools, "current"));
    settings("1.3.1");

    await Effect.runPromise(Effect.scoped(program));
  } finally {
    rmSync(office, { recursive: true, force: true });
  }
});
