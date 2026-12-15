import { Schema } from "effect";
import type { OfficeInfo } from "@office/core/sdk";
import { Registry } from "@office/core/sdk";

const App = Schema.Struct({ directory: Schema.String.check(Schema.isMinLength(1)) });

/** An app a package offers: a folder of its own holding the app's `package.json`. */
export type App = typeof App.Type;

const ModulePath = Schema.NonEmptyString.check(Schema.makeFilter(path => {
  const parts = path.split("/");
  return !/[\\\0]/.test(path) && !/^[A-Za-z]:/.test(path) &&
    parts.every(part => !["", ".", "..", ".git", "node_modules"].includes(part)) &&
    !["package.json", "package.ts", ".office-catalog"].includes(path) && !path.startsWith("ui/public/");
}, { message: "must be a normalized relative module path outside reserved app files and public assets" }));

const GeneratedModule = Schema.Struct({
  path: ModulePath,
  render: Schema.declare((fn): fn is (office: OfficeInfo) => string => typeof fn === "function"),
});

const AccountLink = Schema.Struct({
  requirement: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/)),
  matchesLabel: Schema.declare((fn): fn is (label: string) => boolean => typeof fn === "function"),
});

export const executor = {
  generatedModules: Registry.define({ id: "executor.generated-modules", schema: GeneratedModule, key: module => module.path }),
  accountLinks: Registry.define({ id: "executor.account-links", schema: AccountLink, key: link => link.requirement }),
  apps: Registry.define({ id: "executor.apps", schema: App }),
};
