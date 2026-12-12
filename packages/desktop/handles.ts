import { Schema } from "effect";
import type { Effect } from "effect";
import { Registry } from "@office/sdk";
import type { OfficeInfo, PackageServices } from "@office/sdk";

/** `path` starts with `/` after removing `/api/<package>`. The original request carries the query and body. */
export type DesktopApi = (inputs: {
  readonly office: OfficeInfo;
  readonly request: Request;
  readonly path: string;
}) => Effect.Effect<Response, Error, PackageServices>;

const Page = Schema.Struct({
  directory: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)*$/)),
});
const Api = Schema.Struct({
  handle: Schema.declare((value): value is DesktopApi => typeof value === "function", { message: "must be a function" }),
});

export const desktop = {
  pages: Registry.define({ id: "desktop.pages", schema: Page, key: () => "page crate", keyScope: "package" }),
  apis: Registry.define({ id: "desktop.apis", schema: Api, key: () => "API handler", keyScope: "package" }),
};
