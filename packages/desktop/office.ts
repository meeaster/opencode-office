import { Effect } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import type { Command, Lifecycle, PackageServices } from "@office/core/sdk";
import { systemd } from "@office/core/systemd/handles";
import { build, open, uninstall } from "./build.ts";
import { desktop } from "./handles.ts";
import { prepare, serve } from "./server.ts";
import { unit } from "./service.ts";
import { Settings } from "./settings.ts";

type Action = (inputs: Lifecycle<typeof Settings.Type>) => Effect.Effect<void, Error, PackageServices>;

const rebuild: Action = inputs => Effect.andThen(prepare(inputs), () => build(inputs));

function command(name: string, summary: string, action: Action): Command<typeof Settings.Type> {
  return {
    summary,
    run: inputs => inputs.args.length === 0 ? action(inputs) : Effect.fail(new PackageError({ message: `usage: office desktop ${name}` })),
  };
}

export default Package.define({
  settings: Settings,
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(desktop.pages);
    yield* ctx.registry(desktop.apis);
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* systemd.userUnits.add(ctx, unit(ctx.settings.port));
  }),
  sync: rebuild,
  commands: {
    "desktop build": command("build", "Build Office Desktop and install its launcher", rebuild),
    "desktop open": command("open", "Open Office Desktop", open),
    "desktop serve": command("serve", "Serve the local Office Desktop API", serve),
    "desktop uninstall": command("uninstall", "Remove Office Desktop and its launcher", uninstall),
  },
});
