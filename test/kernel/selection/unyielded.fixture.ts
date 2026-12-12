import { Effect } from "effect";
import { Package } from "../../../sdk/index.ts";
import { Office } from "../../../sdk/selection.ts";

const Simple = Package.declare(import.meta.url, { id: "simple", description: "An unused selection" }, Package.define({}));
void Simple();
export default Office.define({ name: "studio" }, Effect.void);
