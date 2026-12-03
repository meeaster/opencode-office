import { Effect } from "effect";

import type { Office } from "../../office.ts";
import type { PackageManifest } from "../../loader/sources/manifest-schema.ts";
import { systemVariables } from "../mise-integration/system.ts";
import type { WithSystem } from "../mise-integration/system.ts";

/** A package as its variables are read: its `host.env` and its system recipe. */
export type VariableSource = WithSystem & { readonly manifest: Pick<PackageManifest, "host"> };

/**
 * The variables a package sets in the office's environment file here: its `host.env` entries whose
 * `when` applies (`managed-host` only while office manages the server), then its applied system
 * recipe's.
 */
export const packageVariables = Effect.fnUntraced(function* (office: Office, item: VariableSource) {
  const managed = office.opencode.managed !== undefined;
  const own = Object.entries(item.manifest.host?.env ?? {}).flatMap(([name, entry]): Array<[string, string]> => {
    if (typeof entry === "string") {
      return [[name, entry]];
    }

    return entry.when === "managed-host" && !managed ? [] : [[name, entry.value]];
  });

  return [...own, ...(yield* systemVariables(office, item))];
});

/** A variable more than one package sets, with its setters in order. */
export type VariableConflict = { name: string; owners: Array<string> };

/** The variables two or more of `contributions` set: one name space for `host.env` and system recipes. */
export function variableConflicts(contributions: ReadonlyArray<{ name: string; variables: ReadonlyArray<readonly [string, string]> }>): Array<VariableConflict> {
  const setters = new Map<string, Array<string>>();

  for (const item of contributions) {
    for (const [name] of item.variables) {
      setters.set(name, [...(setters.get(name) ?? []), item.name]);
    }
  }

  return [...setters].flatMap(([name, owners]) => (owners.length > 1 ? [{ name, owners }] : []));
}

export function conflictMessage({ name, owners }: VariableConflict): string {
  return `variable ${name} set by both ${owners.map(owner => `package ${owner}`).join(" and ")}`;
}
