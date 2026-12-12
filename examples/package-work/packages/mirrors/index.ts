import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export default Package.declare(import.meta.url, {
  id: "mirrors",
  description: "Repositories the office reads or pushes to, checked at each full sync",
  access: "./access.ts",
}, definition);
