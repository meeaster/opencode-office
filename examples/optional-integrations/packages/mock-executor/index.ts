import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export default Package.declare(import.meta.url, {
  id: "mock-executor",
  description: "A stand-in app host: a registry of apps and their tools, listed without calling a service",
}, definition);
