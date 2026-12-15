# Package onboarding

Use `setup` to register contributions whenever Office gathers the selection. Use `onboard` for work that needs running services or a question for the owner. Only `office setup` runs it: after all of `office up`, before system verification and `office check`. Required packages and selected integration providers run before their consumers.

For example, a package whose service needs an account can implement this field in [its definition](../README.md#packages). Here `hasAccount` and `createAccount` are the package's own Effects:

```ts
onboard: ({ machineData, interactive, ask, progress }) => Effect.gen(function* () {
  if (yield* hasAccount(machineData)) return;
  if (!interactive) {
    return yield* new PackageError({ message: "Run office setup interactively to create an account" });
  }
  const email = yield* ask({
    kind: "text", message: "Account email",
    validate: text => text.includes("@") ? undefined : "Enter your email address",
  });
  yield* progress("Creating account");
  const url = yield* createAccount(machineData, email);
  return { nextSteps: [`Open your dashboard at ${url}`] };
}),
```

`office` identifies the office, `machineData` locates this package's machine-only files, `entries` reads gathered contributions, and `settings` holds decoded settings.

`interactive` tells you whether setup can prompt. `ask` uses the active reporter: text returns a string, and `yield* ask({ kind: "confirm", message: "Continue?", initial: false })` returns a boolean. Cancellation interrupts setup. Asking without a terminal fails immediately. Use `progress` to update the running stage.

A failed hook stops setup with the package name. Fix the problem and rerun: previous hooks run again. On success setup prints all returned `nextSteps` in hook order after checks pass.

The [Executor package](../packages/executor/office.ts) owns its [Compose service](../packages/executor/compose.yaml). Its `requireResolved` checks the image tag in `inputs.compose` before Docker starts. A plain `up` can hold a previous definition, so the package records the version from that same input after a successful health check. It then uses `up` to recover a local key silently from an encrypted owner login. Its `onboard` hook can also create a first owner, using `EXECUTOR_OWNER_EMAIL` or a text prompt, and returns the dashboard address and outstanding account links. `office executor setup --owner-email <email>` runs the same setup independently.
