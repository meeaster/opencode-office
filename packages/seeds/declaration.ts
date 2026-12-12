import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Seeds = Package.declare(import.meta.url, {
  id: "seeds",
  description: "Seeded files: files a package lays down once in the office, which are the owner's from then on, with receipts, a committed store of what was laid down, and the diff and settle commands for updates.",
}, definition);
