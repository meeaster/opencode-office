import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Systemd = Package.declare(import.meta.url, {
  id: "systemd",
  description: "Native systemd user units: packages ship or render their own unit text with systemd.userUnits.add, naming the tools and files whose change restarts the process; office up installs, holds, upgrades and removes them as the units' one hash-backed owner.",
}, definition);
