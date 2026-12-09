import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { OfficeError } from "../../../src/office.ts";

import { requestOpenCode } from "../../../src/features/opencode/opencode-request.ts";
import { sessionInstructions } from "../../../src/commands/session-instructions.ts";
import { httpClient } from "../../../src/lib/http.ts";
import { failureOf, run } from "../../support/effect.ts";
import { readOffice } from "../../support/office.ts";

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
    writeFileSync(join(dir, "office.yaml"), `name: proof\nstate: .\nopencode: { url: "${server.url.origin}" }\n`);
    writeFileSync(join(dir, "secrets.env"), "OPENCODE_PASSWORD=fixture\n");
    const office = await readOffice(dir);
    const read = (id: string) => sessionInstructions(office, id).pipe(Effect.provide(httpClient));

    expect(await run(read("ses_full"))).toBe("## custom\n\nFirst line\n\n  indented\n\n\n## extra\n\nLast");
    expect(await run(read("ses_empty"))).toBe("No stored instruction entries for ses_empty.");
    expect(await failureOf(read("ses_missing"))).toEqual(new OfficeError({ message: `no instruction-entry endpoint or session ses_missing at ${server.url.origin}; check the session ID and server version` }));
    expect(await failureOf(read("ses_invalid"))).toEqual(new OfficeError({ message: `OpenCode at ${server.url.origin} did not return session instruction entries` }));
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requests without an opencode block name the missing configuration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-no-server-"));
  try {
    writeFileSync(join(dir, "office.yaml"), "name: proof\n");
    const office = await readOffice(dir);
    expect(await failureOf(requestOpenCode(office, "GET", "/api/info"))).toEqual(new OfficeError({ message: "no OpenCode server configured; add opencode: to office.yaml" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
