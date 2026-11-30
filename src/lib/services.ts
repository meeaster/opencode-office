import * as BunServices from "@effect/platform-bun/BunServices";
import { Layer } from "effect";

import { GitHubReleases } from "../features/tools/github-releases.ts";
import { Mise } from "../features/tools/mise/mise.ts";
import { httpClient } from "./http.ts";

/** The services the CLI provides every command. Building a layer here does no I/O. */
export const cliLayer = Layer.mergeAll(
  BunServices.layer,
  httpClient,
  GitHubReleases.layer.pipe(Layer.provide(Layer.merge(BunServices.layer, httpClient))),
  Mise.layer.pipe(Layer.provide(BunServices.layer)),
);
