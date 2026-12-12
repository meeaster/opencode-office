import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.ts";
import { commitProject as commit, standardProgram } from "./typed-project.ts";
import type { typedProject } from "./typed-project.ts";

const write = (file: string, text: string) => writeFileSync(file, text);
const headOf = (repo: string) => git(["rev-parse", "HEAD"], repo);

export function referenceProject(o: Awaited<ReturnType<typeof typedProject>>) {
  const { dir, home, cli, bin } = o;
  symlinkSync(o.exe, join(bin, "office"));
  const applied = join(dir, ".office/data/references/resolved.json");
  const checkout = join(dir, "references/manual");
  const floci = "https://github.com/floci-io/floci.git";
  const upstream = join(dir, "origin");
  const wanted = "../../origin";
  git(["init", "-qb", "main", upstream]);
  write(join(upstream, "document"), "first");
  const first = commit(upstream);
  write(join(home, ".gitconfig"), `[url "${upstream}"]\n\tinsteadOf = ${floci}\n`);

  const configure = (packages: Array<string>, owner = "z-owner") => o.write("office.ts", standardProgram(`
    import { AwsEmulator } from "@office/core/aws-emulator";
    import { Manual } from "@fixture/local";
  `, packages.join("\n"), JSON.stringify({ references: { entries: [owner, "a-owner"].map(name => ({ name, url: wanted })) } })));
  const aws = "yield* AwsEmulator();";
  const manual = "yield* Manual();";
  const definition = (body: string) => o.write("packages/local/index.ts", `
    import { Effect } from "effect";
    import { Package, PackageError } from "@office/core/sdk";
    import { references } from "@office/core/references/handles";
    export const Manual = Package.declare(import.meta.url, { id: "manual", description: "Manual" }, Package.define({
      setup: ctx => Effect.gen(function* () { ${body} }),
    }));
  `);
  const add = (name: string, url = wanted) => `yield* references.add(ctx, {name:"${name}",url:"${url}"});`;
  const broken = () => definition(`${add("partial")} return yield* new PackageError({message: "collector interrupted"});`);
  const list = () => cli(0, "references", "list");
  return { applied, checkout, floci, upstream, wanted, first, configure, aws, manual, definition, add, broken, list, headOf, write, commit };
}
