import * as BunServices from "@effect/platform-bun/BunServices";
import { Layer } from "effect";

import { UserSystemd } from "../features/systemd/user-systemd.ts";
import { GitHubReleases } from "../features/tools/github-releases.ts";
import { httpClient } from "./http.ts";

const platform = Layer.merge(BunServices.layer, httpClient);

/** The services the CLI provides every command. Building a layer here does no I/O. */
export const cliLayer = Layer.mergeAll(platform, GitHubReleases.layer.pipe(Layer.provide(platform)), UserSystemd.layer.pipe(Layer.provide(platform)));
