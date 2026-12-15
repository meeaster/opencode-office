import { existsSync, readFileSync, readdirSync } from "node:fs";
import { Schema } from "effect";
import { dirname, join, resolve } from "node:path";

// Only the fixture command API and project-local discovery, in a fresh runtime per folder.
const [root, cwd] = process.argv.slice(2);
const dirs: Array<string> = [];
for (let dir = cwd; ; dir = dirname(dir)) {
  dirs.unshift(dir);
  if (dir === root) {
    break;
  }
  if (dirname(dir) === dir) {
    throw new Error("outside fixture");
  }
}

const decode = Schema.decodeUnknownSync(Schema.Struct({
  commands: Schema.optionalKey(Schema.Struct({ "scope-setting": Schema.Struct({ description: Schema.String }) })),
  plugins: Schema.optionalKey(Schema.Array(Schema.Struct({ package: Schema.String }))),
}));
const commands: Array<string> = [];
const plugins: Array<string> = [];
let setting: string | undefined;
for (const prefix of ["", ".opencode"]) {
  for (const dir of dirs) {
    const folder = join(dir, prefix);
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const path = join(folder, name);
      if (!existsSync(path)) {
        continue;
      }
      const config = decode(Bun.JSONC.parse(readFileSync(path, "utf8")));
      setting = config.commands?.["scope-setting"]?.description ?? setting;
      for (const plugin of config.plugins ?? []) {
        plugins.push(resolve(folder, plugin.package, "index.js"));
      }
    }
  }
}
for (const dir of dirs) {
  const folder = join(dir, ".opencode/plugins");
  if (!existsSync(folder)) {
    continue;
  }
  for (const name of readdirSync(folder)) {
    if (name === "office" || name === "opencode" || name === "references") {
      continue;
    }
    plugins.push(name.endsWith(".js") ? join(folder, name) : join(folder, name, "index.js"));
  }
}
const editor = { add: ({ name }: { name: string }) => commands.push(name) };
const host = { command: { transform: (edit: (value: typeof editor) => void) => edit(editor) } };
type Setup = (ctx: typeof host) => Promise<void>;
const decodePlugin = Schema.decodeUnknownSync(Schema.Struct({
  default: Schema.Struct({ setup: Schema.declare((value): value is Setup => typeof value === "function") }),
}));
for (const path of plugins) {
  const plugin = decodePlugin(await import(path));
  await plugin.default.setup(host);
}
process.stdout.write(JSON.stringify({ commands: commands.sort(), setting }));
