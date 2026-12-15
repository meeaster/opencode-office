import { Effect } from "effect";
import { PackageError } from "@office/core/sdk";
import { Office, withSlot } from "../sdk/selection.ts";
import { Cron } from "@office/core/cron";
import { MiseIntegration } from "@office/core/mise-integration";
import { Workspace } from "@office/core/office";
import { OpenCode } from "@office/core/opencode";
import { References } from "@office/core/references";
import { Secrets } from "@office/core/secrets";
import { Seeds } from "@office/core/seeds";
import { Systemd } from "@office/core/systemd";
import { Tools } from "@office/core/tools";

const configurable = { tools: Tools, opencode: OpenCode, references: References, cron: Cron, secrets: Secrets };
type Options = { readonly [K in keyof typeof configurable]?: Parameters<typeof configurable[K]>[0] };

export const Standard = Office.preset("Standard", (...args: [options?: Options]) => Effect.gen(function* () {
  const options = args.length === 0 ? {} : args[0];

  if (args.length > 1 || !options || typeof options !== "object" || Array.isArray(options)) {
    return yield* new PackageError({ message: "Standard expects at most one options object" });
  }
  for (const key of Object.keys(options)) {
    if (!Object.hasOwn(configurable, key)) {
      return yield* new PackageError({ message: `Standard: unknown settings slot ${key}` });
    }
  }

  return Object.freeze({
    tools: yield* withSlot("Standard.tools", options.tools === undefined ? Tools() : Tools(options.tools)),
    mise: yield* withSlot("Standard.mise", MiseIntegration()),
    opencode: yield* withSlot("Standard.opencode", options.opencode === undefined ? OpenCode() : OpenCode(options.opencode)),
    office: yield* withSlot("Standard.office", Workspace()),
    references: yield* withSlot("Standard.references", options.references === undefined ? References() : References(options.references)),
    seeds: yield* withSlot("Standard.seeds", Seeds()),
    cron: yield* withSlot("Standard.cron", options.cron === undefined ? Cron() : Cron(options.cron)),
    systemd: yield* withSlot("Standard.systemd", Systemd()),
    secrets: yield* withSlot("Standard.secrets", options.secrets === undefined ? Secrets() : Secrets(options.secrets)),
  });
}));
