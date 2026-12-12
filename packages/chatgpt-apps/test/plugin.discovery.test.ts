import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Queue } from "effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import { appliedSettingsPath } from "@office/core/sdk/applied-settings";
import { startDiscovery } from "../plugin/discovery.ts";

test("the direct route follows executor_app, regardless of whether Executor is selected", async () => {
  const office = mkdtempSync(join(tmpdir(), "chatgpt-discovery-"));

  // As office sync publishes them: a whole new snapshot renamed into place.
  const publish = (settings: { executor_app?: boolean }) => {
    const packages = { "chatgpt-apps": { connectors: ["mail"], ...settings }, executor: {} };
    writeFileSync(join(office, ".office/runtime/settings.next"), JSON.stringify({ packages }));
    renameSync(join(office, ".office/runtime/settings.next"), join(office, appliedSettingsPath));
  };

  mkdirSync(join(office, ".office/runtime"), { recursive: true });
  publish({});

  const program = Effect.gen(function* () {
    // What discovery does, in order: a reload of OpenCode's MCP servers, or a listing of the catalog.
    const steps = yield* Queue.unbounded<"reload" | "catalog">();
    let transform: ((editor: MCPEditor) => void) | undefined;

    const servers = () => {
      const names: Array<string> = [];

      transform?.({ set: name => names.push(name), get: () => undefined, list: () => [], update: () => {}, remove: () => {} });

      return names;
    };

    const next = (count: number) => Effect.forEach(Array.from({ length: count }), () => Queue.take(steps)).pipe(Effect.timeout("3 seconds"));

    const mcp = {
      reload: () => Queue.offer(steps, "reload").pipe(Effect.asVoid),
      transform: (edit: (editor: MCPEditor) => void) => Effect.sync(() => {
        transform = edit;

        return { dispose: Effect.void };
      }),
    };

    const catalog = () => Queue.offer(steps, "catalog").pipe(Effect.as({ connectors: [{ id: "mail", name: "Mail", slug: "mail" }], headers: {}, base: "http://127.0.0.1:1" }));

    yield* startDiscovery(mcp, office, catalog);

    expect(yield* next(3)).toEqual(["reload", "catalog", "reload"]);
    expect(servers()).toEqual(["chatgpt-mail"]);

    // Rediscovery drops the connectors and reloads once, without listing them.
    publish({ executor_app: true });
    expect(yield* next(1)).toEqual(["reload"]);
    expect(servers()).toEqual([]);

    publish({ executor_app: false });
    expect(yield* next(3)).toEqual(["reload", "catalog", "reload"]);
    expect(servers()).toEqual(["chatgpt-mail"]);
  });

  try {
    await Effect.runPromise(Effect.scoped(program));
  } finally {
    rmSync(office, { recursive: true });
  }
});
