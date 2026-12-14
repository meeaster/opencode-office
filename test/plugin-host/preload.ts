import { ensurePluginRuntime } from "@opencode/plugin/runtime";

ensurePluginRuntime();

// The test fixtures use Bun services to prepare the office before loading a plugin.
const platform = await import("@effect/platform-bun");

Bun.plugin({
  name: "plugin-test-platform",
  setup(build) {
    build.module("@effect/platform-bun", () => ({ exports: platform, loader: "object" }));
    build.module("@effect/platform-bun/BunServices", () => ({ exports: platform.BunServices, loader: "object" }));
  },
});
