import { Effect, Result } from "effect";
import { PackageError } from "@office/sdk";
import type { CommandInputs } from "@office/sdk";
import { redactUrl } from "@office/sdk/redact-url";
import { references } from "../repositories.ts";
import { combine } from "../resolved.ts";
import type { settingsSchema } from "../settings.ts";

/** One line per reference: its name, URL and ref, and who claims it. Takes no arguments. */
export const listReferences = Effect.fn("references.list")(function* ({ args, entries, settings }: CommandInputs<typeof settingsSchema.Type>) {
  if (args.length) {
    return yield* new PackageError({ message: `office references list takes no arguments, not ${args.join(" ")}` });
  }
  const rows = combine(settings.entries, entries(references));

  if (Result.isFailure(rows)) {
    return yield* new PackageError({ message: rows.failure });
  }

  return rows.success.map(({ name, url, ref, owner }) => `${name}\t${redactUrl(url)}${ref ? ` @ ${ref}` : ""}\t${owner === "office.yaml" ? owner : `package ${owner}`}`).join("\n");
});
