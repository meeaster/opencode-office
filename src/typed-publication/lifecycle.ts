import { Effect } from "effect";

import { up } from "../commands/compose.ts";
import { withReporter } from "../commands/invocation.ts";
import { shutdownApplied } from "../loader/lifecycle/shutdown.ts";
import { OfficeError } from "../office-error.ts";
import { readReceipt, verifyInstallation } from "../project/receipt.ts";
import { replayProject } from "./replay.ts";

export { checkRetirement } from "../loader/lifecycle/shutdown.ts";

export const runAppliedUp = Effect.fn("application.up")(function* (dir: string, args: ReadonlyArray<string>) {
  if (args.some(arg => arg !== "--upgrade" && arg !== "--verbose") || new Set(args).size !== args.length) {
    return yield* new OfficeError({ message: "Usage: office up [--upgrade] [--verbose]" });
  }
  const { office, gather, record } = yield* replayProject(dir, "up");
  yield* withReporter("up", office, reporter => Effect.gen(function* () {
    const stage = yield* reporter.stage("Services", { key: "services" });
    yield* stage.done((yield* up(office, { upgrade: args.includes("--upgrade"), gathered: gather, appliedRecord: record })).summary);
    yield* reporter.finish([]);
  }), { verbose: args.includes("--verbose") });
});

export const runAppliedDown = Effect.fn("application.down")(function* (dir: string) {
  const receipt = yield* readReceipt(dir);
  yield* shutdownApplied(yield* verifyInstallation(dir, receipt));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
