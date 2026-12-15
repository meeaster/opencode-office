import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { Schema } from "effect";

import { toolPath } from "../../src/tool.ts";

const Package = Schema.fromJsonString(Schema.Struct({
  name: Schema.String, version: Schema.String,
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  bin: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)])),
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependenciesMeta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
}));

// Serve the installed runtime dependency closure, not the developer's pnpm metadata, config or store.
export function projectRegistry(root: string, compiler = false) {
  const documents = new Map<string, () => Response>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      return documents.get(path)?.() ?? new Response(`No fixture dependency ${path}`, { status: 404 });
    },
  });
  function add(pkg: typeof Package.Type, integrity: string, tarball: string) {
    const { name, version } = pkg;
    documents.set(`/${name}`, () => Response.json({
      name, "dist-tags": { latest: version }, time: { [version]: "2020-01-01T00:00:00.000Z" },
      versions: { [version]: { ...pkg, dist: { integrity, tarball: new URL(tarball, server.url).href } } },
    }));
  }
  const pack = (modules: string, name: string) => {
    if (documents.has(`/${name}`)) {
      return;
    }
    const dir = realpathSync(join(modules, name));
    const pkg = { ...Schema.decodeUnknownSync(Package)(readFileSync(join(dir, "package.json"), "utf8")) };
    const tarball = `${name}/-/${name.split("/").at(-1)}-${pkg.version}.tgz`;
    const file = join(root, `${documents.size}.tgz`);
    // Every project gets a private copy. Effect exports dist/; keep its JS and declarations for tsc.
    const exclude = name === "effect" ? ["--exclude=./src"] : [];
    execFileSync("tar", ["--exclude=*.map", ...exclude, "-I", "gzip -1", "-cf", file, String.raw`--transform=s,^\.,package,`, "-C", dir, "."]);
    const integrity = createHash("sha512").update(readFileSync(file)).digest("base64");
    documents.set(`/${tarball}`, () => new Response(Bun.file(file)));
    const siblings = name.startsWith("@") ? dirname(dirname(dir)) : dirname(dir);
    if (pkg.optionalDependencies) {
      pkg.optionalDependencies = Object.fromEntries(Object.entries(pkg.optionalDependencies).filter(([child]) => existsSync(join(siblings, child))));
    }
    add(pkg, `sha512-${integrity}`, tarball);
    for (const child of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      pack(siblings, child);
    }
  };
  for (const name of ["effect", "@effect/platform-bun", "yaml", ...(compiler ? ["typescript", "@types/bun"] : [])]) {
    pack(toolPath("node_modules"), name);
  }
  return server;
}
