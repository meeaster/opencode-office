// Adapted from dmmulroy/anti-slop 13909c9e07590f5a85d93c62712259fe14a883f7 (MIT, see LICENSE): the Effect rules
// minus prefer-effect-match, as a plain plugin object so it needs no @oxlint/plugins.
import { noManualEffectErrorTagRule } from "./rules/no-manual-effect-error-tag.js";
import { noManualTagComparisonRule } from "./rules/no-manual-tag-comparison.js";
import { noManualTaggedConstructionRule } from "./rules/no-manual-tagged-construction.js";
import { noServiceConstructorImportsRule } from "./rules/no-service-constructor-imports.js";

export default {
  meta: { name: "effect" },
  rules: {
    "no-manual-effect-error-tag": noManualEffectErrorTagRule,
    "no-manual-tag-comparison": noManualTagComparisonRule,
    "no-manual-tagged-construction": noManualTaggedConstructionRule,
    "no-service-constructor-imports": noServiceConstructorImportsRule,
  },
};
