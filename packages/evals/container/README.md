# Build image

`image.ts` assembles a local image for feature builds from paths already in the
Nix store. It copies their closure and downloads nothing.

```sh
bun packages/evals/container/image.ts office-evals-build:local /nix/store/...-bash /nix/store/...
```

Pass store paths that provide `sh`, `env`, `sleep`, `tar`, `git`, `bun`,
`opencode`, coreutils, findutils, grep, sed and awk, plus glibc, libstdc++ and CA
certificates. Add `claude` for Claude Agent builds and `node` when the repository
needs it. Earlier paths win when two provide the same command. The command prints
the image ID to use in cases.

- `LD_LIBRARY_PATH` includes libstdc++. OpenCode's file watcher needs it and only
  logs an error without it. Build and check containers both inherit it.
- Use the OpenCode and Claude Code versions of this machine. The runner refuses builds and
  judge sessions in an image with others, because a Claude alias can mean another model there.

## Test the whole path offline

A scripted provider takes the model's place, in a synthetic repository:

```sh
env -i HOME="$(mktemp -d)" PATH="$PATH" BUILD_IMAGE=sha256:... \
  bun --no-install --no-env-file --config=/dev/null test ./packages/evals/test/build.integration.ts
```

It takes about 15 minutes and leaves no containers, networks or images behind. One test
plays OpenAI and Claude to the real OpenCode and Claude Code in the image and checks that
neither is offered web search or fetch. Run it again after building a new image.
