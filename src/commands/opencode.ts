// `office opencode inspect`: the office-local OpenCode config and plugin sources on disk.
import { Console, Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";
import { resolve } from "node:path";

import { contributedAssets } from "../../packages/opencode/assets.ts";
import { inspectProject } from "../features/opencode/inspect.ts";
import { commandProject, OfficeFlag } from "./invocation.ts";

const inspectCommand = Command.make(
  "inspect",
  { folder: Argument.String("folder").pipe(Argument.withDescription("relative to --office's folder, or the current one; that folder by default"), Argument.optional) },
  ({ folder }) => Effect.gen(function* () {
    const { office, gather } = yield* commandProject;
    const path = resolve(office.dir, Option.getOrElse(folder, () => "."));
    const lines = yield* inspectProject(path, office, { selected: gather.selected, assets: contributedAssets(gather.entries) });
    yield* Console.log(lines.join("\n"));
  }),
).pipe(Command.withDescription("list office-local native config and plugin sources on disk (offline)"));

export const opencodeCommand = Command.make("opencode").pipe(
  Command.withDescription("the office's OpenCode configuration"),
  Command.withSubcommands([inspectCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
