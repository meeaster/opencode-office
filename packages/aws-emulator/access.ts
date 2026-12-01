// What `office setup` reads before cloning anything: Floci's source, the reference the package adds
// unless `source_reference` is false. Settings here are office.yaml's as written, not yet checked.
import { Package } from "@office/sdk";
import { flociSource } from "./source.ts";

export default Package.access(settings => (settings.source_reference === false ? [] : [{ name: "floci", url: flociSource, access: "read" }]));
