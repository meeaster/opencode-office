import type { CommandInputs } from "@office/sdk/legacy";
import { redactUrl } from "@office/sdk/redact-url";
import { references } from "../repositories.ts";

/** One line per reference: its name, URL and ref, and who claims it. Takes no arguments. */
export function listReferences(inputs: CommandInputs): string {
  if (inputs.args.length) throw new Error(`office references list takes no arguments, not ${inputs.args.join(" ")}`);

  return inputs.entries(references).map(({ value, owner }) => `${value.name}\t${redactUrl(value.url)}${value.ref ? ` @ ${value.ref}` : ""}\t${owner === "office.yaml" ? owner : `package ${owner}`}`).join("\n");
}
