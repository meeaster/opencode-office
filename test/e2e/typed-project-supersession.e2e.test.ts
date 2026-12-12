import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { typedProject } from "../support/typed-project.ts";
import { referenceProject } from "../support/typed-references.ts";

test("interrupted and superseded setup cannot restore withdrawn references, even with the same office.ts", async () => {
  using o = await typedProject();
  const { configure, manual, definition, add, checkout } = referenceProject(o);
  configure([manual]);
  definition(add("manual"));
  o.cli(0, "sync");
  o.write("references/manual/document", "keep after withdrawal");
  const resolved = () => o.read(".office/data/references/resolved.json");
  const previous = resolved();
  definition(`${add("manual")} yield* Effect.promise(async () => { process.stderr.write("collection-paused\\n"); await Bun.stdin.text(); });`);
  const pause = async () => {
    const child = Bun.spawn([o.exe, "--office", o.dir, "sync", "--packages"], {
      env: o.env, cwd: o.dir, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true,
    });
    const reader = child.stderr.getReader();
    let output = "";
    while (!output.includes("collection-paused")) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error(`collector exited before barrier: ${output}${await new Response(child.stdout).text()}`);
      }
      output += Buffer.from(chunk.value).toString();
    }
    const remaining = async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          return output;
        }
        output += Buffer.from(chunk.value).toString();
      }
    };
    return { child, stderr: remaining() };
  };
  const { child: killed } = await pause();
  process.kill(-killed.pid, "SIGKILL");
  await killed.exited;
  expect(resolved()).toBe(previous);
  const { child: old, stderr } = await pause();
  try {
    definition("");
    o.cli(0, "sync", "--packages");
    const withdrawn = resolved();
    expect(withdrawn).not.toContain("manual");
    await old.stdin.end();
    expect(await old.exited).toBe(1);
    const text = await new Response(old.stdout).text() + await stderr;
    expect(text).toMatch(/superseded|inputs changed during evaluation/);
    expect(resolved()).toBe(withdrawn);
    o.cli(0, "applied", "references", "update");
    expect(readFileSync(join(checkout, "document"), "utf8")).toBe("keep after withdrawal");
  } finally {
    old.kill();
  }
}, 30_000);
