// What `office setup` reads before cloning anything: Floci's source, the reference the package adds
// while the emulator is on, unless `source_reference` is false.
import { Package } from "@office/core/sdk";
import { flociSource } from "./source.ts";

export default Package.access(settings => (settings.emulator === true && settings.source_reference !== false ? [{ name: "floci", url: flociSource, access: "read" }] : []));
