import { Package } from "@office/core/sdk";
import { seeds } from "@office/core/seeds/handles";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => seeds.add(ctx, { destination: ".opencode/opencode.jsonc", source: "seed/.opencode/opencode.jsonc" }),
});
