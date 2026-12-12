import { Schema } from "effect";
import { Package } from "@office/core/sdk";
import type { AccessSource } from "@office/core/sdk";
import { settingsSchema } from "./settings.ts";

const decode = Schema.decodeUnknownSync(settingsSchema);

export default Package.access(settings =>
  decode(settings).mirrors.flatMap(({ name, url, push }): Array<AccessSource> =>
    url === undefined ? [] : [{ name, url, access: push ? "read-write" : "read" }]));
