// Builds the button's one CommonJS bundle, dist/gui-experimental.cjs, which the desktop app evaluates. office sync
// installs it on the app's machine; office opencode gui dev warming installs each build while `pnpm run watch` runs.
import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  logLevel: "warn",
  plugins: gui({ entry: "src/gui.tsx" }),
});
