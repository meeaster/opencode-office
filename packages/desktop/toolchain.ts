import { dirname } from "node:path";
import { Effect, FileSystem, Path } from "effect";
import { PackageError } from "@office/core/sdk";
import { resolveTool } from "@office/core/tools/applied";

/** cargo-xwin as Desktop requires it: the GitHub release binary, which installs without a Rust toolchain. */
export const cargoXwin = { name: "github:rust-cross/cargo-xwin", minimum: "0.24.2", bin: "cargo-xwin" };

/** Where Ubuntu's LLVM 18 packages put their binaries; the build searches it after PATH. */
export const llvmBin = "/usr/lib/llvm-18/bin";

/** This process's PATH with the LLVM folder after it: where the build looks for the machine's tools. */
export const machinePath = () => `${process.env.PATH ?? ""}:${llvmBin}`;

/** The names in `names` no folder of `searchPath` holds as an executable file. */
const absent = Effect.fnUntraced(function* (searchPath: string, names: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folders = searchPath.split(":").filter(folder => folder.startsWith("/"));
  const missing: Array<string> = [];

  for (const name of names) {
    let found = false;

    for (const folder of folders) {
      const info = yield* fs.stat(path.join(folder, name)).pipe(Effect.orElseSucceed(() => undefined));

      if (info?.type === "File" && (info.mode & 0o111) !== 0) {
        found = true;
        break;
      }
    }

    if (!found) {
      missing.push(name);
    }
  }

  return missing;
});

/**
 * The PATH the Windows build runs rustup and cargo with: the office's applied cargo-xwin first, then
 * `searchPath`. Fails with one message naming everything this machine lacks for the build and how
 * to add each. clang stands in for clang-cl and the Rust toolchain's rust-lld for lld-link, as
 * cargo-xwin links them itself when they are absent.
 */
export const toolchain = Effect.fn("desktop.toolchain")(function* (officeDir: string, searchPath: string) {
  const problems: Array<string> = [];
  const rust = yield* absent(searchPath, ["cargo", "rustup"]);

  if (rust.length) {
    problems.push(`${rust.join(" and ")} not on PATH: add a rust = "<version>" line under [tools] in the office's machine.mise.toml (tested with 1.100.1) and run office up`);
  }
  const llvm = yield* absent(searchPath, ["clang", "llvm-ar", "llvm-rc"]);

  if (llvm.length) {
    problems.push(`${llvm.join(", ")} not on PATH or in ${llvmBin}: set the desktop setting system_llvm to true and run office setup (Ubuntu 24.04 under WSL), or install LLVM 18 yourself`);
  }
  const tool = yield* resolveTool(officeDir, cargoXwin).pipe(Effect.catchTag("AppliedToolsError", error => Effect.sync(() => {
    problems.push(error.message);

    return undefined;
  })));

  if (tool?.status === "missing") {
    problems.push("cargo-xwin isn't installed for this office yet: office up installs it, then builds Desktop");
  } else if (tool?.status === "upgrade-pending") {
    problems.push(`cargo-xwin ${tool.version} is below the ${cargoXwin.minimum} Desktop needs: run office up --upgrade`);
  } else if (tool?.status === "drifted") {
    problems.push(tool.message);
  }

  if (problems.length || tool?.status !== "ready") {
    return yield* new PackageError({ message: `Office Desktop can't build on this machine: ${problems.join("; ")}` });
  }

  return `${dirname(tool.path)}:${searchPath}`;
});