// Waiting for Executor before `up` deploys: a starting Executor is waited for, a refusal is not.
import { afterEach, expect, test } from "bun:test";

import { Effect, Predicate, Redacted } from "effect";
import { client } from "../../../src/features/executor/executor.ts";
import { run } from "../../../test/support/effect.ts";
import { ready } from "../ready.ts";
import { effectRequest, opencode } from "./fake-executor.ts";

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(() => server?.stop(true));

/** An Executor answering /api/context with each status of `statuses` in turn, then 200; returns how many requests it got. */
function executor(statuses: Array<number>) {
  const seen = { count: 0 };

  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      const status = statuses[seen.count++] ?? 200;

      return status === 200 ? Response.json({ organization: "proof" }) : new Response("not now", { status });
    },
  });

  const access = { request: effectRequest(client({ url: server.url.origin, token: Redacted.make("fixture") })), opencode, linkOpenCode: () => Effect.die("unused") };

  return { access, seen };
}

test("a starting Executor that answers 503 is waited for", async () => {
  const { access, seen } = executor([503, 503]);

  await run(ready(access, { pause: "1 millis" }));
  expect(seen.count).toBe(3);
});

test("a refused token fails at once, without retrying", async () => {
  const { access, seen } = executor([401]);

  const failure = await run(Effect.flip(ready(access, { pause: "1 millis" })));

  expect(Predicate.isTagged(failure, "ExecutorRequestError")).toBe(true);
  expect(failure.status).toBe(401);
  expect(failure.message).toStartWith("GET /api/context: HTTP 401");
  expect(seen.count).toBe(1);
});

test("an Executor that keeps failing is tried the given number of times, then its last error fails", async () => {
  const { access, seen } = executor([503, 503, 503, 503]);
  const failure = await run(Effect.flip(ready(access, { attempts: 3, pause: "1 millis" })));

  expect(failure.status).toBe(503);
  expect(seen.count).toBe(3);
});
