import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { mise } from "@office/core/mise-integration/handles";
import { Package, PackageError } from "@office/core/sdk";
import { seeds } from "@office/core/seeds/handles";
import { tools } from "@office/core/tools/handles";
import { marker } from "./pins.ts";

const plugins = ["git", "zsh-autosuggestions", "zsh-bat", "fast-syntax-highlighting"] as const;

export default Package.define({
  settings: Schema.Struct({
    theme: Schema.Literals(["powerlevel10k", "disabled"]).annotate({ description: "Zsh prompt theme" }).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("powerlevel10k" as const)),
    ),
    plugins: Schema.Array(Schema.Literals(plugins)).check(Schema.isUnique()).annotate({ description: "Oh My Zsh plugins in load order" }).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(plugins)),
    ),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    if (ctx.settings.plugins.includes("zsh-bat")) {
      yield* tools.require(ctx, { name: "bat", minimum: "0.26.1", bin: "bat" });
    }
    yield* mise.installs.add(ctx, {
      name: "install", description: "Oh My Zsh, Powerlevel10k and Zsh plugins",
      script: "scripts/install.ts", destination: "~/.local/share/office/shell",
      ready: `~/.local/share/office/shell/current/${marker}`, executable: false,
    });
    yield* mise.startup.add(ctx, { shell: "zsh", script: "init.zsh" });
    yield* seeds.add(ctx, { destination: "shell", source: "seed" });
  }),
  sync: ({ office, settings }) => Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = join(office.dir, ".office/data/shell");
    const theme = settings.theme === "disabled" ? "" : "powerlevel10k/powerlevel10k";
    const path = join(dir, "settings.zsh");
    const text = `ZSH_THEME='${theme}'\nplugins=(${settings.plugins.join(" ")})\n`;
    const current = yield* fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
    if (current?.type === "File" && Buffer.from(text).equals(yield* fs.readFile(path))) {
      return;
    }

    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path, text);
  }).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message })))),
});
