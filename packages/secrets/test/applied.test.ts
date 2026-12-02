import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Fiber, Queue, Redacted, Stream } from "effect";
import { run } from "../../../test/support/effect.ts";
import { readSecret, watchSecret } from "../applied.ts";
import { storeValue } from "../store.ts";
import { identity, recipient, sopsConfig, sopsOffice } from "./sops.fixture.ts";

let office: Awaited<ReturnType<typeof sopsOffice>>;

beforeEach(async () => {
  office = await sopsOffice("office-secrets-applied-");
});

afterEach(() => {
  rmSync(office.dir, { recursive: true, force: true });
  rmSync(office.state, { recursive: true, force: true });
});

const key = { package: "design", name: "DOOP_AGENT_KEY" };
const store = (name: string, value: string) => run(storeValue(office.dir, "secrets/provided/design.enc.json", name, Redacted.make(value), { sops: "sops", identity: identity() }));
const read = () => run(readSecret(office.dir, key));

test("readSecret: missing without the file or the name, ready with the exact value, locked when it can't be decrypted here", async () => {
  expect(await read()).toEqual({ state: "missing" });
  await store("DOOP_OTHER", "x");
  expect(await read()).toEqual({ state: "missing" });

  await store("DOOP_AGENT_KEY", "dpk_value\n");
  const ready = await read();

  expect(ready.state === "ready" && Redacted.value(ready.value)).toBe("dpk_value\n");
  expect(String(ready)).not.toContain("dpk_value");

  rmSync(join(office.dir, "secrets/provided/design.enc.json"));
  sopsConfig(office.dir, recipient(join(office.state, "elsewhere.txt")));
  await store("DOOP_AGENT_KEY", "dpk_value");
  expect(await read()).toEqual({ state: "locked", reason: "secrets/provided/design.enc.json can't be decrypted here; this machine has no age identity for it" });
});

test("readSecret is locked, not missing, while the office's sops isn't applied, and for a file that isn't SOPS JSON", async () => {
  await store("DOOP_AGENT_KEY", "dpk_value");
  rmSync(join(office.dir, ".office/runtime/tools.json"));
  expect(await read()).toEqual({ state: "locked", reason: "the office's sops isn't ready here; office up applies it" });

  writeFileSync(join(office.dir, "secrets/provided/design.enc.json"), '{"DOOP_AGENT_KEY":"plain"}');
  expect(await read()).toEqual({ state: "locked", reason: "secrets/provided/design.enc.json isn't a SOPS JSON file" });
});

test("watchSecret follows the file from before secrets/ and secrets/provided/ exist, through its creation, a write in place, a replacement by rename and its removal", async () => {
  const events = await run(Effect.scoped(Effect.gen(function* () {
    const seen = yield* Queue.unbounded<void>();
    const fiber = yield* watchSecret(office.dir, "design").pipe(Stream.runForEach(() => Queue.offer(seen, undefined)), Effect.forkScoped({ startImmediately: true }));
    // Each step waits for an event after it, with any earlier step's later events dropped first.
    const next = Queue.take(seen);
    let count = 0;

    // The start, without the folders; then, once both are made one after the other, the store folder's start.
    yield* next;
    mkdirSync(join(office.dir, "secrets"));
    mkdirSync(join(office.dir, "secrets/provided"));
    yield* next;
    count++;
    yield* Queue.clear(seen);
    yield* Effect.promise(() => store("DOOP_AGENT_KEY", "dpk_one"));
    yield* next;
    count++;
    yield* Queue.clear(seen);
    yield* Effect.promise(() => store("DOOP_AGENT_KEY", "dpk_two"));
    yield* next;
    count++;
    yield* Queue.clear(seen);
    copyFileSync(join(office.dir, "secrets/provided/design.enc.json"), join(office.dir, "secrets/provided/design.enc.json.new"));
    renameSync(join(office.dir, "secrets/provided/design.enc.json.new"), join(office.dir, "secrets/provided/design.enc.json"));
    yield* next;
    count++;
    // Bun's watch drops a rename event identical to the one just before it, so a write comes between.
    yield* Queue.clear(seen);
    yield* Effect.promise(() => store("DOOP_AGENT_KEY", "dpk_three"));
    yield* next;
    count++;
    yield* Queue.clear(seen);
    rmSync(join(office.dir, "secrets/provided/design.enc.json"));
    yield* next;
    count++;
    yield* Fiber.interrupt(fiber);

    return count;
  })));

  expect(events).toBe(6);
});

test("watchSecret waits in secrets/ for secrets/provided/ when only the first exists", async () => {
  mkdirSync(join(office.dir, "secrets"));
  writeFileSync(join(office.dir, "secrets/server.enc.yaml"), "not a store\n");

  await run(Effect.scoped(Effect.gen(function* () {
    const seen = yield* Queue.unbounded<void>();

    yield* watchSecret(office.dir, "design").pipe(Stream.runForEach(() => Queue.offer(seen, undefined)), Effect.forkScoped({ startImmediately: true }));
    yield* Queue.take(seen);
    yield* Effect.promise(() => store("DOOP_AGENT_KEY", "dpk_one"));
    yield* Queue.take(seen);
  })));

  const ready = await read();

  expect(ready.state === "ready" && Redacted.value(ready.value)).toBe("dpk_one");
});
