import { expect, test } from "bun:test";
import { failureOf, run } from "../../support/effect.ts";
import { project } from "./publication/project.fixture.ts";

const access = 'access: "./access.ts"';
const modulePath = "packages/local/demo/access.ts";

test("access uses decoded defaults, distinguishes push from fetch and omits local-only entries", async () => {
  using p = project(`yield* Demo({ mirrors: [
    { name: "notes", url: "https://example.org/notes", push: true },
    { name: "wiki", url: "https://example.org/wiki" },
    { name: "diary" },
  ] });`);
  p.demo(`settings: Schema.Struct({ mirrors: Schema.Array(Schema.Struct({
    name: Schema.String, url: Schema.optionalKey(Schema.String),
    push: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  })) })`, access);
  p.write(modulePath, `
    import { Package } from "@office/core/sdk";
    export default Package.access(({ mirrors }) => mirrors.flatMap(({ name, url, push }) =>
      url ? [{ name, url, access: push === false ? "read" : "read-write" }] : []));
  `);
  expect((await run(p.gather)).access).toEqual([
    { owner: "demo", name: "notes", url: "https://example.org/notes", access: "read-write" },
    { owner: "demo", name: "wiki", url: "https://example.org/wiki", access: "read" },
  ]);
});

for (const [body, reason] of [
  ['Package.access(() => { throw new Error("no settings"); })', "no settings"],
  ["() => []", "expected Package.access"],
  ['Package.access(() => [{ name: "x" }])', "url"],
  ['Package.access(() => [{ name: "x", url: "remote", access: "admin" }])', "access"],
]) {
  test(`invalid access blocks admission and names the declaration: ${reason}`, async () => {
    using p = project();
    p.demo("", access);
    p.write(modulePath, `import { Package } from "@office/core/sdk"; export default ${body};`);
    const { message } = await failureOf(p.gather);
    expect(message).toContain(modulePath);
    expect(message.slice(message.indexOf(modulePath) + modulePath.length)).toContain(reason);
  });
}
