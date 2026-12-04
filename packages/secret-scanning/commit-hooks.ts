import { Package } from "@office/sdk";
import { seeds } from "@office/seeds";
import type definition from "./office.ts";

// The gitleaks hook, which runs only where commit-hooks installs pre-commit's git hook.
export default Package.integration<typeof definition>()({
  setup: ctx => seeds.add(ctx, { destination: ".pre-commit-config.yaml", source: "seed/.pre-commit-config.yaml" }),
});
