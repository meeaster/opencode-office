import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Systemd = Package.declare(import.meta.url, {
  id: "systemd",
  description: "Native systemd user units and timers: packages ship or render their own unit text with systemd.userUnits.add, naming the tools and files whose change restarts the process, and add their timers with systemd.timers.add; office up installs, holds, upgrades and removes them as their one hash-backed owner, and office down removes them.",
}, definition);
