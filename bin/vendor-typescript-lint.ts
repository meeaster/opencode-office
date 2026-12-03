// Regenerates the Oxlint preset the typescript-lint package carries in
// packages/typescript-lint/skills/typescript-lint/vendor/packages/, from this repository's exactly
// pinned devDependencies, so the skill's launcher loads Cloudflare's preset with nothing installed
// in the target. To move one, change its pin in package.json, run `pnpm install`, then
// `pnpm run vendor-typescript-lint`, and run the package's tests.
//
// Each package is copied as published, without its node_modules. The folder is vendor/packages/,
// not vendor/node_modules/: Git and office's package copy both leave out node_modules folders; the
// launcher copies it under a temporary node_modules on each run. vendor/effect/ is maintained by
// hand and left alone.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { parse } from "yaml";

const root = resolve(import.meta.dir, "..");
const vendor = join(root, "packages/typescript-lint/skills/typescript-lint/vendor");
const packages = join(vendor, "packages");
const lockfile = Schema.decodeUnknownSync(Schema.Struct({ packages: Schema.Record(Schema.String, Schema.Struct({ resolution: Schema.Struct({ integrity: Schema.String }) })) }))(parse(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")));

// The preset and what it imports at load time; nothing in them imports oxlint or tsrs.
const names = ["@cloudflare/oxlint-config", "@nkzw/oxlint-config", "@nkzw/eslint-plugin", "eslint-plugin-no-only-tests"];

/** The installed version of a package, its licence and its npm integrity, as pnpm locked it. */
function pinned(name: string) {
  const { version, license } = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String, license: Schema.String }))(JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")));
  const integrity = lockfile.packages[`${name}@${version}`]?.resolution.integrity;

  if (integrity === undefined) {
    throw new Error(`pnpm-lock.yaml has no ${name}@${version}; run pnpm install`);
  }

  return { name, version, license, integrity };
}

rmSync(packages, { recursive: true, force: true });

const vendored = names.map(pinned);

for (const { name } of vendored) {
  const source = join(root, "node_modules", name);

  cpSync(source, join(packages, name), { recursive: true, dereference: true, filter: path => !path.slice(source.length).split("/").includes("node_modules") });
}

const rows = vendored.map(({ name, version, license, integrity }) => `| [${name}](https://www.npmjs.com/package/${name}) | ${version} | ${license} (\`packages/${name}/LICENSE\`) | \`${integrity}\` |`);

writeFileSync(
  join(vendor, "README.md"),
  `# Vendored code

Third-party code the launcher loads, committed here so a run installs nothing in the target and needs no network.

## packages/

Cloudflare's Oxlint preset and the packages it imports, copied as published without their \`node_modules\` by \`pnpm run vendor-typescript-lint\` (\`bin/vendor-typescript-lint.ts\` in opencode-office) from the repository's pinned devDependencies; don't edit them by hand. The launcher copies this folder to a temporary \`node_modules\` on each run, so their own imports resolve.

| Package | Version | Licence | npm integrity |
|---|---|---|---|
${rows.join("\n")}

\`@nkzw/oxlint-config/quality/\` carries its own MIT licence: its rules are Dillon Mulroy's anti-slop rules, ported.

## effect/

Four Effect rules from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) at commit \`13909c9e07590f5a85d93c62712259fe14a883f7\` (MIT, \`effect/LICENSE\`), with their TypeScript types removed and the \`@oxlint/plugins\` wrappers dropped, so they load as a plain plugin object. \`prefer-effect-match\` is left out. Maintained by hand; the vendor script doesn't touch it.
`,
);

console.log(`vendored ${vendored.map(({ name, version }) => `${name} ${version}`).join(", ")} into ${packages}`);
