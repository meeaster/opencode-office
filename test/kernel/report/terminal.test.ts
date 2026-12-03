import { expect, test } from "bun:test";

/** Runs `body`, the source of an Effect over `reporter` (the terminal renderer for office setup), in a Bun process of its own on a test clock; its output. */
async function rendered(body: string, before = "") {
  const program = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { TestClock } from "effect/testing";
    import { terminalReporter } from "./src/report/terminal.ts";
    ${before}
    await Effect.runPromise(Effect.gen(function* () {
      const reporter = yield* terminalReporter("office setup", "rerun");
      ${body}
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.provide(BunServices.layer)));
  `;

  const run = Bun.spawn([process.execPath, "--no-install", "-e", program], { stdout: "pipe" });
  const output = await new Response(run.stdout).text();

  expect(await run.exited).toBe(0);

  return output;
}

test("a burst paints one three-line log frame, and failure keeps output newer than that frame", async () => {
  const output = await rendered(`
    const stage = yield* reporter.stage("Tools", { key: "tools" });
    yield* stage.detail("installing packages");
    for (let i = 0; i < 100; i++) yield* stage.output("package-" + i + " downloaded");
    yield* TestClock.adjust(200);
    yield* stage.output("installer exited unexpectedly");
    yield* stage.fail("install failed");
  `);
  const frame = output.split("Tools failed")[0];

  expect(frame.split("installing packages")).toHaveLength(2);
  expect(frame.match(/package-\d+ downloaded/g)).toEqual(["package-97 downloaded", "package-98 downloaded", "package-99 downloaded"]);
  expect(output).toContain("installer exited unexpectedly");
});

test("rapid repo replacements share a frame sized in terminal columns", async () => {
  const output = await rendered(`
    const stage = yield* reporter.stage("Repos", { key: "repos" });
    yield* stage.expect(26);
    let repo = yield* stage.part("first", "cloning");
    yield* TestClock.adjust(300);
    for (let i = 0; i < 25; i++) {
      yield* repo.done("ok");
      repo = yield* stage.part("界".repeat(24), "cloning");
    }
    yield* TestClock.adjust(200);
    yield* repo.done("ok");
    yield* stage.done();
  `, `Object.defineProperty(process.stdout, "columns", { value: 40 });`);
  const labels = Array.from(output.matchAll(/(\d+\/26 done[^\u001B\r\n]*)/g), (match) => match[1]);

  expect(labels).toHaveLength(2);
  expect(labels[1]).toContain("25/26");
  expect(Bun.stringWidth(labels[1])).toBeLessThanOrEqual(28);
  expect(output.match(/✓/g)).toHaveLength(26);
});

test("the Tools indicator animates without erasing or repeating an unchanged label", async () => {
  const output = await rendered(`
    const tools = yield* reporter.stage("Tools", { key: "tools" });
    yield* tools.detail("checking the office's tools");
    yield* TestClock.adjust(1100);
    yield* tools.done();
  `);
  const label = "Tools: checking the office's tools";
  const live = output.slice(output.indexOf(label) + label.length, output.indexOf("\u001B[?25h"));

  expect(output.split(label)).toHaveLength(2);
  expect(live).toMatch(/◐|◓|◑/);
  expect(live).not.toContain("\u001B[J");
});

test("a stage's lines wait until something pauses it, and a long value wraps inside the closing box", async () => {
  const output = await rendered(`
    const stage = yield* reporter.stage("Checks", { key: "checks" });
    yield* stage.note("System check: ok");
    yield* stage.warn("one tool is missing");
    yield* TestClock.adjust(200);
    yield* stage.inherit("office check", Effect.sync(() => process.stdout.write("check output\\n")));
    yield* stage.done("passed");
    yield* reporter.finish([{ title: "Next steps", items: [{ label: "Open", value: "https://example.com/" + "a".repeat(40) }] }]);
  `, `Object.defineProperty(process.stdout, "columns", { value: 40 });`);
  const plain = output.replaceAll(/\u001B\[[0-9;?]*[A-Za-z]/g, "");
  const box = plain.split("\n").filter(line => line.startsWith("│  ") && line.endsWith("│"));

  expect(plain.indexOf("System check: ok")).toBeLessThan(plain.indexOf("office check"));
  expect(plain.indexOf("one tool is missing")).toBeLessThan(plain.indexOf("check output"));
  expect(box.length).toBeGreaterThan(3);
  expect(box.every(line => Bun.stringWidth(line) <= 40)).toBe(true);
  expect(plain).toContain("office setup is done.");
});
