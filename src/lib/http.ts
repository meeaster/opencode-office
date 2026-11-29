// The HTTP client the CLI's commands send their requests with: Bun's fetch. A request made inside a
// span would also carry Effect's trace headers (`traceparent`, `b3`); nothing collects them, and
// the servers office talks to get exactly the headers office sets.
import { Layer } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

export const httpClient = Layer.merge(FetchHttpClient.layer, Layer.succeed(HttpClient.TracerPropagationEnabled, false));
