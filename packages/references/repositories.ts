import { Registry } from "@office/core/sdk";
import { Repository } from "./settings.ts";

export type { Repository } from "./settings.ts";

export const references = Registry.define({ id: "references", schema: Repository, key: r => r.name });
