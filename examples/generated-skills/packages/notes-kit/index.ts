import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export default Package.declare(import.meta.url, {
  id: "notes-kit",
  description: "Offers a meeting-notes skill folder; it needs no tools",
  requires: ["skills"],
}, definition);
