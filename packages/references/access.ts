// What `office setup` reads before cloning anything: each of the office's own references, read
// only. A package that adds a reference declares it in its own access declaration. Settings here
// are office.ts's as written, not yet checked; a wrong entry stops setup, naming it.
import { Result } from "effect";
import { Package } from "@office/core/sdk";
import { readEntries } from "./settings.ts";

export default Package.access(settings => {
  const entries = readEntries(settings);

  // An access declaration is a plain function: setup reports what it throws as its failure.
  if (Result.isFailure(entries)) {
    throw new Error(entries.failure);
  }

  return entries.success.map(({ name, url }) => ({ name, url, access: "read" as const }));
});
