import { Effect } from "effect";
import { type CommandInputs, PackageError } from "@office/sdk";
import { redactUrl } from "@office/sdk/redact-url";
import { references } from "../repositories.ts";

/** One line per reference: its name, URL and ref, and who claims it. Takes no arguments. */
export const listReferences = Effect.fn("references.list")(function* ({ args, entries }: CommandInputs) {
  if (args.length) return yield* new PackageError({ message: `office references list takes no arguments, not ${args.join(" ")}` });

  return entries(references).map(({ value, owner }) => `${value.name}\t${redactUrl(value.url)}${value.ref ? ` @ ${value.ref}` : ""}\t${owner === "office.yaml" ? owner : `package ${owner}`}`).join("\n");
});
