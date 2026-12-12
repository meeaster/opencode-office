// What `office setup` reads before cloning anything: each working repository with a URL, read-write
// because the office pushes to it. A local-only entry declares nothing.
import { Result } from "effect";
import { Package } from "@office/core/sdk";
import { readEntries } from "./settings.ts";

export default Package.access(settings => {
  const entries = readEntries(settings);

  // An access declaration is a plain function: setup reports what it throws as its failure.
  if (Result.isFailure(entries)) {
    throw new Error(entries.failure);
  }

  return entries.success.flatMap(({ name, url }) => (url === undefined ? [] : [{ name, url, access: "read-write" as const }]));
});
