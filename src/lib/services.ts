import * as BunServices from "@effect/platform-bun/BunServices";
import { Layer } from "effect";

import { UserSystemd } from "../features/systemd/user-systemd.ts";
import { httpClient } from "./http.ts";

/** The services the CLI provides every command. Building a layer here does no I/O. */
export const cliLayer = Layer.mergeAll(BunServices.layer, httpClient, UserSystemd.layer.pipe(Layer.provide(BunServices.layer)));
