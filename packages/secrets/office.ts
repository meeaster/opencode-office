import { Package } from "@office/sdk";
import { decryptCommand, get } from "./commands.ts";
import { secrets } from "./handles.ts";

export default Package.define({
  commands: {
    "secrets get": get,
    "secrets decrypt": decryptCommand,
  },
  setup: ctx => ctx.registry(secrets),
});
