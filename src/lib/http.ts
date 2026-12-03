// The HTTP client the CLI's commands send their requests with: Bun's fetch. A request made inside a
// span would also carry Effect's trace headers (`traceparent`, `b3`); nothing collects them, and
// the servers office talks to get exactly the headers office sets.
import { Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

export const httpClient = Layer.merge(FetchHttpClient.layer, Layer.succeed(HttpClient.TracerPropagationEnabled, false));
