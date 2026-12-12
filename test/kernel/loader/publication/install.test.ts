import { expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, FileSystem } from "effect";
import { existsSync, rmSync, symlinkSync } from "node:fs";

import { publicationLease } from "../../../../src/checkout-lease.ts";
import { publicationBusy, readLock } from "../../../../src/versions.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { holdLease } from "../../../support/lease.ts";
import { project } from "./project.fixture.ts";

test("replacing a package retires stale assets without rewriting owner inputs or runtime resolutions", async () => {
  using p = project();
  p.write("packages/local/demo/obsolete", "old");
  p.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  p.write("skills.lock", "skills: {}\n");
  const inputs = () => ["office.ts", "pnpm-lock.yaml", "skills.lock"].map(p.read);
  const before = inputs();
  await run(p.sync);
  const pins = await run(readLock(p.root));
  expect(p.read(".office/packages/demo/obsolete")).toBe("old");
  rmSync(p.path("packages/local/demo/obsolete"));
  p.write("packages/local/demo/current", "new");
  p.write(".office/packages/unrelated/user", "mine");
  await run(p.sync);
  expect(p.read(".office/packages/demo/current")).toBe("new");
  expect(existsSync(p.path(".office/packages/demo/obsolete"))).toBe(false);
  expect(p.read(".office/packages/unrelated/user")).toBe("mine");
  expect(await run(readLock(p.root))).toEqual(pins);
  expect(inputs()).toEqual(before);
});

test("interruption during the first retirement finishes the folder switch but does not certify the application", async () => {
  using p = project("yield* Demo(); yield* Other();", "", 'import { Other } from "./packages/local/other/index.ts";');
  p.write("packages/local/other/index.ts", `
    import { Package } from "@office/core/sdk";
    export const Other = Package.declare(import.meta.url, { id: "other", description: "Other" }, Package.define({}));
  `);
  const names = ["demo", "other"];
  for (const name of names) {
    p.write(`packages/local/${name}/edition`, "old");
  }
  await run(p.sync);
  for (const name of names) {
    p.write(`packages/local/${name}/edition`, "new");
  }
  const next = await run(p.candidate);

  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const moving = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const rename: FileSystem.FileSystem["rename"] = (from, to) => from === p.path(".office/packages/demo")
      ? Deferred.succeed(moving, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(fs.rename(from, to)))
      : fs.rename(from, to);
    const fiber = yield* p.publish(next).pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, rename }), Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(moving), Fiber.join(fiber).pipe(Effect.andThen(Effect.die("no retirement"))));
    const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(interrupted);
    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
  }));

  expect(names.map(name => p.read(`.office/packages/${name}/edition`))).toEqual(["new", "new"]);
  expectOfficeError(await failureOf(p.current), "incomplete");
  await run(p.publish(next));
  expect((await run(p.current)).phase).toBe("complete");
});

test("a native lock edit during staging supersedes publication and survives it", async () => {
  using p = project();
  const desired = await run(p.candidate);
  const edited = p.read("office.lock") + "# owner edit\n";
  const error = await failureOf(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const makeTempDirectoryScoped: FileSystem.FileSystem["makeTempDirectoryScoped"] = options =>
      fs.makeTempDirectoryScoped(options).pipe(Effect.tap(() => fs.writeFileString(p.path("office.lock"), edited)));
    return yield* p.publish(desired).pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, makeTempDirectoryScoped }));
  }));
  expectOfficeError(error, "superseded");
  expect(p.read("office.lock")).toBe(edited);
  expect(existsSync(p.path(".office/packages/demo"))).toBe(false);
});

test("redirected destinations and unknown lock keys fail before switching any package", async () => {
  using p = project();
  const desired = await run(p.candidate);
  const installed = p.path(".office/packages");
  symlinkSync(p.path("packages/local"), installed);
  expectOfficeError(await failureOf(p.publish(desired)), "expected a real folder");
  expect(existsSync(p.path("packages/local/office"))).toBe(false);
  rmSync(installed);
  p.write("office.lock", "extra: true\n");
  expectOfficeError(await failureOf(p.publish(desired)), "extra");
  expect(existsSync(installed)).toBe(false);
});

test("publication respects the lock writer's lease and releases the application lease on refusal", async () => {
  using p = project();
  const desired = await run(p.candidate);
  {
    await using _held = await holdLease(p.root, publicationLease);
    expectOfficeError(await failureOf(p.publish(desired)), publicationBusy);
    expect(existsSync(p.path(".office/packages/demo"))).toBe(false);
  }
  await run(p.publish(desired));
  expect((await run(p.current)).phase).toBe("complete");
});
