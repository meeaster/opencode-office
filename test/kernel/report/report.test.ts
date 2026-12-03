import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";

import { CommandFailed, stream, streamChecked } from "../../../src/report/index.ts";
import { PlainReporter } from "../../../src/report/plain.ts";
import { displayLines } from "../../../src/report/reporter.ts";
import { failureOf, run } from "../../support/effect.ts";

function plain(verbose = false) {
  const out: Array<string> = [];
  const err: Array<string> = [];
  const into = (lines: Array<string>) => (line: string) => Effect.sync(() => {
    lines.push(line);
  });

  return { out, err, reporter: new PlainReporter("office setup", verbose, into(out), into(err)) };
}

test("the plain renderer writes one line per event, prefixed with the stage's key, and nothing else", async () => {
  const { out, err, reporter } = plain();

  await run(Effect.gen(function* () {
    yield* reporter.begin("office personal · ~/office");

    const stage = yield* reporter.stage("Tools", { key: "tools" });

    expect(reporter.active).toBe(stage);
    yield* stage.detail("checking docker");
    yield* stage.output("mise node@24 download");
    yield* stage.note("installed\nby mise");
    yield* stage.warn("one tool is missing");
    yield* stage.error("FAILED package demo: broken");
    expect(yield* stage.inherit("office check", Effect.succeed(42))).toBe(42);
    yield* stage.done("3 tools");
    expect(reporter.active).toBeUndefined();
    yield* reporter.note("between stages");
    yield* reporter.finish([{ title: "Next steps", items: [{ label: "Pair", value: "office pair" }, { label: "Add this line:" }, { label: "", value: "source ~/env.sh" }] }]);
  }));

  expect(out).toEqual([
    "office setup: office personal · ~/office",
    "tools: checking docker",
    "tools: installed",
    "tools: by mise",
    "tools: warning: one tool is missing",
    "tools: FAILED package demo: broken",
    "tools: office check",
    "tools: done: 3 tools",
    "office setup: between stages",
    "office setup: done (0s)",
    "next: Pair: office pair",
    "next: Add this line",
    "next: source ~/env.sh",
  ]);
  expect(err).toEqual([]);
  // No escape codes, ever.
  expect(out.join("\n")).not.toMatch(/\u001b/);
});

test("the plain renderer keeps subprocess output back unless the stage or part fails, then shows its last lines", async () => {
  const { out, reporter } = plain();

  await run(Effect.gen(function* () {
    const stage = yield* reporter.stage("Services", { key: "services" });

    for (let index = 1; index <= 15; index++) {
      yield* stage.output(`line ${index}`);
    }

    expect(out).toEqual([]);
    yield* stage.fail("docker compose failed");
  }));
  expect(out.slice(0, 2)).toEqual(["services: | line 4", "services: | line 5"]);
  expect(out).toHaveLength(13);
  expect(out.at(-1)).toBe("services: FAILED: docker compose failed");

  out.length = 0;

  await run(Effect.gen(function* () {
    const repos = yield* reporter.stage("Repositories and packages", { key: "repos" });
    const good = yield* repos.part("references/a", "cloning");
    const bad = yield* repos.part("references/b", "updating");

    yield* good.output("hidden");
    yield* bad.output("fatal: couldn't find remote ref dev");
    yield* good.done("cloned");
    yield* bad.fail("Command failed: git fetch");
  }));

  expect(out).toEqual([
    "repos: cloning references/a",
    "repos: updating references/b",
    "repos: references/a: cloned",
    "repos: references/b: FAILED: Command failed: git fetch",
    "repos: | references/b: fatal: couldn't find remote ref dev",
  ]);
});

test("verbose plain output prints every subprocess line as it comes", async () => {
  const { out, reporter } = plain(true);

  await run(Effect.gen(function* () {
    const stage = yield* reporter.stage("Services", { key: "services" });

    yield* stage.output("Container office-t-executor-1 Started");
    yield* Effect.flatMap(stage.part("references/a", "cloning"), part => part.output("Receiving objects: 100%"));
  }));

  expect(out).toEqual(["services: | Container office-t-executor-1 Started", "services: cloning references/a", "services: | references/a: Receiving objects: 100%"]);
});

test("the plain renderer never prompts, and a stop or an interruption goes to stderr", async () => {
  const { out, err, reporter } = plain();

  await expect(run(reporter.ask({ kind: "confirm", message: "Install?" }))).rejects.toThrow("no prompt opens without a terminal");
  await run(Effect.andThen(reporter.stopped("sync failed\n  - references/b"), reporter.interrupted()));

  expect(out).toEqual([]);
  expect(err).toEqual(["office setup: stopped: sync failed", "office setup:   - references/b", "office setup: interrupted; run office setup again to continue"]);
});

test("display lines split progress meters on carriage returns and drop escape codes and blank lines", () => {
  expect(displayLines("Receiving objects:  10%\rReceiving objects: 100%, done.\r\n\u001b[1;32mok\u001b[0m\n\n  \nlast")).toEqual(["Receiving objects:  10%", "Receiving objects: 100%, done.", "ok", "last"]);
});

test("stream gives each line to its callback as the command runs and returns the whole output", async () => {
  const lines: Array<string> = [];
  const line = (text: string) => Effect.sync(() => {
    lines.push(text);
  });
  const result = await run(stream("sh", ["-c", String.raw`printf 'one\rtwo\rthree\n'; printf 'err\n' >&2; printf 'tail'`], { line }));

  expect(result.status).toBe(0);
  // A meter's updates (carriage returns) at most once a second; whole lines always.
  expect(lines.sort()).toEqual(["err", "one", "tail", "three"]);
  expect(result.stderr).toBe("err\n");

  const failed = await failureOf(streamChecked("sh", ["-c", "echo fatal: no >&2; exit 3"]));

  expect(failed).toBeInstanceOf(CommandFailed);
  expect(failed.message).toMatch(/^Command failed: sh -c echo fatal: no >&2; exit 3\nfatal: no$/);
  expect((await run(stream("/nonexistent/command", []))).status).toBe(1);
});

test("stream stops its command past the timeout, and when its fiber is interrupted", async () => {
  const started = Date.now();
  const timedOut = await run(stream("sh", ["-c", "echo begun; exec sleep 30"], { timeout: 300 }));

  expect(timedOut).toEqual({ status: 1, stdout: "begun\n", stderr: "" });
  expect(Date.now() - started).toBeLessThan(5000);

  const pid = await run(Effect.gen(function* () {
    const begun = yield* Deferred.make<string>();
    const fiber = yield* stream("sh", ["-c", "echo $$; exec sleep 30"], { line: text => Deferred.succeed(begun, text).pipe(Effect.asVoid) }).pipe(Effect.forkChild({ startImmediately: true }));
    const pid = yield* Deferred.await(begun);

    yield* Fiber.interrupt(fiber);

    return Number(pid);
  }));

  expect(() => process.kill(pid, 0)).toThrow();
});

/** Runs `body`, the source of an Effect over `reporter`, under `reported` in a Bun process of its own, as `office sync` would without a terminal. */
function reportedProcess(body: string) {
  const program = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { OfficeError } from "./src/office.ts";
    import { reported, say, stream } from "./src/report/index.ts";
    await Effect.runPromise(reported("sync", "office t · ~/t", reporter => Effect.gen(function* () { ${body} })).pipe(Effect.provide(BunServices.layer))).catch(() => {});
  `;

  return Bun.spawn([process.execPath, "--no-install", "-e", program], { stdout: "pipe", stderr: "pipe" });
}

test("a reported command that stops says why on stderr with status 1; a cancelled prompt ends it with 130", async () => {
  const stopped = reportedProcess(`yield* reporter.stage("Packages", { key: "packages" }); yield* say("noted"); return yield* new OfficeError({ message: "sync failed\\n  - references/b" });`);

  expect(await stopped.exited).toBe(1);
  expect(await new Response(stopped.stdout).text()).toBe("office sync: office t · ~/t\npackages: noted\npackages: FAILED\n");
  expect(await new Response(stopped.stderr).text()).toBe("office sync: stopped: sync failed\noffice sync:   - references/b\n");

  const cancelled = reportedProcess(`yield* Effect.interrupt;`);

  expect(await cancelled.exited).toBe(130);
  expect(await new Response(cancelled.stderr).text()).toBe("");
});

test("SIGTERM to a reported command stops the children it started, says it was interrupted and dies of the signal", async () => {
  const child = reportedProcess(`yield* reporter.stage("Services", { key: "services" }); yield* stream("sh", ["-c", "echo $$ >&2; exec sleep 30"], { line: text => Effect.sync(() => console.log("child " + text)) });`);
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let seen = "";

  while (!/child \d+\n/.test(seen)) {
    const { value, done } = await reader.read();

    if (done) {
      break;
    }
    seen += value;
  }

  const pid = Number(/child (\d+)/.exec(seen)?.[1]);

  child.kill("SIGTERM");

  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
  expect(await new Response(child.stderr).text()).toBe("office sync: interrupted; run office sync again to continue\n");
  expect(() => process.kill(pid, 0)).toThrow();
});
