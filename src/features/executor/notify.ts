// Notifications from the office's own jobs go to the Executor app office.yaml names under
// `executor.notifications`, through its `notifications.send` (the outbox a dashboard can read). A
// job still finishes without one, or when Executor can't be reached; it logs instead.
import { Effect } from "effect";

import { client, connection } from "./executor.ts";
import { plain } from "../../lib/plain.ts";
import { type Office, OfficeError } from "../../office.ts";
import { say } from "../../report/index.ts";

const send = Effect.fnUntraced(function* (office: Office, slug: string | undefined, input: { title: string; body: string }) {
  if (slug === undefined) return yield* new OfficeError({ message: "office.yaml names no app under executor.notifications" });

  const call = client(yield* connection(office));
  const request = <Result>(...args: Parameters<typeof call>) => Effect.tryPromise({ try: () => call<Result>(...args), catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }) });
  const { organization } = yield* request<{ organization: string }>("GET", "/api/context");
  const app = (yield* request<{ id: string; slug: string }[]>("GET", `/api/organizations/${organization}/apps`)).find((entry) => entry.slug === slug);

  if (app === undefined) return yield* new OfficeError({ message: `no Executor app ${slug}, which executor.notifications names` });

  yield* request("POST", `/api/organizations/${organization}/apps/${app.id}/tools/call`, { tool: "notifications.send", input });
});

export const notify = Effect.fn("executor.notify")(function* (office: Office, { title, body }: { title: string; body: string }) {
  const slug = office.notificationsApp;

  yield* send(office, slug, { title, body }).pipe(
    Effect.catchDefect(defect => Effect.fail(new OfficeError({ message: defect instanceof Error ? defect.message : String(defect) }))),
    Effect.matchEffect({
      onSuccess: () => plain(() => say(`notified the ${slug} app: ${title}`)),
      onFailure: error => plain(() => say(`couldn't notify (${error.message}): ${title}\n${body}`)),
    }),
  );
});
