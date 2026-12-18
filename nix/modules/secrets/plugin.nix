{ o, pkgs, lib }:
let
  sops = o.tools.sops.package or pkgs.sops;
in ''
  ${lib.optionalString (o.secretStore.directory == "secrets") ''
    substituteInPlace packages/secrets/applied.ts \
      --replace-fail 'secrets/provided' 'secrets' \
      --replace-fail '["secrets", "provided"]' '["secrets"]'
  ''}
  substituteInPlace packages/secrets/applied.ts \
    --replace-fail 'import { resolveTool } from "@office/core/tools/applied";' "" \
    --replace-fail 'import { floors } from "@office/core/office/floors";' "" \
    --replace-fail 'yield* resolveTool(officeRoot, { name: "sops", minimum: floors.sops, bin: "sops" }).pipe(Effect.result)' \
      'Result.succeed({status:"ready", path:"${sops}/bin/sops"})' \
    --replace-fail 'encoding: "utf8", maxBuffer' \
      ${lib.escapeShellArg "env: { SOPS_AGE_KEY_FILE: ${builtins.toJSON o.secretStore.identity} }, encoding: \"utf8\", maxBuffer"}
''
