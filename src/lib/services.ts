import { layer as bunServices } from "@effect/platform-bun/BunServices";
import { Layer } from "effect";

import { UserSystemd } from "../features/systemd/user-systemd.ts";
import { GitHubReleases } from "../features/tools/github-releases.ts";
import { Mise } from "../features/tools/mise/mise.ts";
import { httpClient } from "./http.ts";
import { traceableSpawner } from "./trace.ts";

// The spawner the layers below capture is the traceable one, so their child processes show in a trace. provideMerge, not a
// second BunServices.layer in a merge: that cost every start about a millisecond.
const platform = Layer.merge(traceableSpawner.pipe(Layer.provideMerge(bunServices)), httpClient);

/** The services the CLI provides every command. Building a layer here does no I/O. */
export const cliLayer = Layer.mergeAll(platform, GitHubReleases.layer.pipe(Layer.provide(platform)), UserSystemd.layer.pipe(Layer.provide(platform)), Mise.layer.pipe(Layer.provide(platform)));
