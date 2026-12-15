import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Effect } from "effect";
import { PackageError } from "@office/core/sdk";

import { connection, clientLayer } from "../request.ts";
import { sessionInstructions } from "../session-instructions.ts";
import { failureOf, run } from "../../../test/support/effect.ts";
import { fixtureOffice } from "../../../test/support/office.ts";

test("reads only the requested session's stored entries, preserving custom keys and multiline text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-session-instructions-"));

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      // Office sends its own headers alone, no trace context.
      if (request.headers.has("traceparent") || request.headers.has("b3")) {
        return new Response(null, { status: 400 });
      }

      if (request.method !== "GET" || request.headers.get("authorization") !== `Basic ${Buffer.from("opencode:fixture").toString("base64")}`) {
        return new Response(null, { status: 403 });
      }

      switch (new URL(request.url).pathname) {
        case "/api/experimental/session/ses_full/instructions/entries":
          return Response.json({ data: [{ key: "custom", value: "First line\n\n  indented\n" }, { key: "extra", value: "Last" }] });
        case "/api/experimental/session/ses_empty/instructions/entries":
          return Response.json({ data: [] });
        case "/api/experimental/session/ses_invalid/instructions/entries":
          return Response.json({ data: [{ key: "custom" }] });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });

  try {
    mkdirSync(join(dir, "opencode"));
    writeFileSync(join(dir, "opencode/service.json"), JSON.stringify({ url: server.url.origin, password: "fixture" }));
    const office = await fixtureOffice(dir, { name: "proof", state: ".", opencode: { url: server.url.origin } });
    const read = (id: string) => connection(office).pipe(Effect.flatMap(auth => sessionInstructions(auth, id)),
      Effect.provide(clientLayer), Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { XDG_STATE_HOME: dir } })));

    expect(await run(read("ses_full"))).toBe("## custom\n\nFirst line\n\n  indented\n\n\n## extra\n\nLast");
    expect(await run(read("ses_empty"))).toBe("No stored instruction entries for ses_empty.");
    expect(await failureOf(read("ses_missing"))).toEqual(new PackageError({ message: `no instruction-entry endpoint or session ses_missing at ${server.url.origin}; check the session ID and server version` }));
    expect(await failureOf(read("ses_invalid"))).toEqual(new PackageError({ message: `OpenCode at ${server.url.origin} did not return session instruction entries` }));
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requests without an opencode block name the missing configuration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-no-server-"));
  try {
    const office = await fixtureOffice(dir, { name: "proof" });
    expect(await failureOf(connection(office))).toEqual(new PackageError({ message: "no OpenCode server configured; set opencode.server in Standard() in office.ts" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
