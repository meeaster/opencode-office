// The warming package's button in the desktop app's session header, between context usage and details: whether the
// session is kept warm, when its next ping lands and why it isn't, and a switch that turns warming off or on for that
// session alone, and what its pings cost and saved. Its state comes from the package's plugin on the session's own
// server, through the office.warming RPC, read again on its changed event.
import { createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { createKeyed, createLatest, Plugin, Slot, Style } from "@opencode/plugin/gui";
import { formatMoney, WarmingRpc, type WarmingStatus } from "../../plugin/rpc.ts";
import flame from "./flame.svg?raw";
import flameOutline from "./flame-outline.svg?raw";
import flamePaused from "./flame-paused.svg?raw";
import flameSlashed from "./flame-slashed.svg?raw";

const css = `
.office-warming { display: inline-flex; align-items: center; }
.office-warming-hot svg { color: var(--icon-warning-base); }
.office-warming-rows { display: flex; flex-direction: column; gap: 2px; }
.office-warming-faint { color: var(--text-weak); }
`;

/** How often relative times are drawn again: they are rounded to whole minutes. */
const tickMs = 15_000;

const every = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  const parts = [[Math.floor(seconds / 3600), "h"], [Math.floor(seconds / 60) % 60, "m"], [seconds % 60, "s"]] as const;

  return parts.filter(([value]) => value > 0).map(([value, unit]) => `${value}${unit}`).join("") || "0s";
};

const within = (at: number, now: number) => (at - now < 60_000 ? "in <1m" : `in ${Math.round((at - now) / 60_000)}m`);

const errorMessage = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : String(error);

/** A tooltip row; a faint one is secondary. */
type Row = { readonly text: string; readonly faint?: boolean };

/** What the session's pings cost and saved, then today's across sessions, faint. */
function spendRows(status: WarmingStatus): readonly Row[] {
  const { session, today } = status;
  const pings = `${session.pings} ${session.pings === 1 ? "ping" : "pings"}`;

  return [
    ...(session.pings > 0 ? [{ text: `${pings} · ${formatMoney(session.spent)} · net ${formatMoney(session.net, true)}` }] : []),
    ...(today.pings > 0 || today.spent !== 0 || today.net !== 0 ? [{ text: `today ${formatMoney(today.spent)} · net ${formatMoney(today.net, true)}`, faint: true }] : []),
  ];
}

/** The tooltip's rows for a covered session. */
function rows(status: WarmingStatus, now: number): readonly string[] {
  const on = `On · every ${every(status.interval)}`;

  switch (status.state) {
    case "scheduled": {
      const next = status.nextPingAt === undefined ? [] : [`Next ${within(status.nextPingAt, now)}`];
      const ends = status.windowEndsAt === undefined ? [] : [`ends ${within(status.windowEndsAt, now)}`];

      return [on, [...next, ...ends].join(" · ")];
    }
    case "running": return [on, "Schedules when this turn ends"];
    case "idle": return [on, "Schedules when a turn ends"];
    case "off": return ["Off · click to turn on"];
    case "paused":
      switch (status.pausedBecause) {
        case "archived": return ["Paused · archived"];
        case "miss": return ["Paused · cache miss", "Resumes on your next prompt"];
        default: return ["Paused · window ended", "Resumes on your next prompt"];
      }
  }
}

export default Plugin.define({
  icons: { flame, flameOutline, flamePaused, flameSlashed },
  setup(ctx) {
    ctx.add(Style, css);

    ctx.add(Slot, {
      at: "session.header",
      order: 11,
      render: (input): JSX.Element => {
        const [revision, setRevision] = createSignal(0);
        const [now, setNow] = createSignal(Date.now());
        const [busy, setBusy] = createSignal(false);
        const [failure, setFailure] = createSignal<string>();
        const timer = setInterval(() => setNow(Date.now()), tickMs);

        onCleanup(() => clearInterval(timer));

        // Every location runs its own copy of the plugin, and each announces its sessions' changes.
        createKeyed(
          () => input.session.server.client,
          client => {
            const stop = client.rpc(WarmingRpc).events.on("changed", event => {
              const data = event.data as { readonly sessionID?: unknown };

              if (data.sessionID === input.session.id && event.location.directory === input.session.location?.directory) setRevision(value => value + 1);
            });

            onCleanup(stop);
          },
        );

        const composer = () => {
          const selected = input.screen.composer.model();

          return selected === undefined ? undefined : { providerID: selected.providerID, id: selected.modelID };
        };

        // The composer's model times a session that has none yet, before its first prompt.
        const status = createLatest(
          () => ({ session: input.session, location: input.session.location, revision: revision(), model: composer() }),
          ({ session, location, model }, signal) => session.server.client.rpc(WarmingRpc).status({ sessionID: session.id, ...(model === undefined ? {} : { model }) }, { location, signal }),
        );

        const model = () => {
          const selected = composer();

          return selected === undefined ? undefined : `${selected.providerID}/${selected.id}`;
        };

        const subagent = () => status.latest?.subagent === true;

        // Until the status and the composer's model are both known, the button says nothing about coverage.
        const known = () => status.latest !== undefined && (subagent() || model() !== undefined);

        const covered = () => known() && !subagent() && (status.latest?.models.includes(model() ?? "") ?? false);

        const lines = (): readonly Row[] => {
          const current = status.latest;

          if (status.error !== undefined && current === undefined) return [{ text: `Warming isn't answering: ${errorMessage(status.error)}` }];
          if (current === undefined || !known()) return [{ text: "Warming…" }];
          if (subagent()) return [{ text: "Not warmed: a subagent's session" }];
          if (!covered()) return [{ text: `Not set up for ${model()}` }];
          const switching = failure();

          return [
            ...rows(current, now()).map(text => ({ text })),
            ...spendRows(current),
            ...(switching === undefined ? [] : [{ text: `Couldn't switch: ${switching}` }]),
          ];
        };

        const state = () => (covered() ? status.latest?.state : undefined);

        const icon = () => {
          switch (state()) {
            case "scheduled":
            case "running":
            case "idle": return ctx.icons.flame;
            case "paused": return ctx.icons.flamePaused;
            case "off": return ctx.icons.flameOutline;
            default: return known() ? ctx.icons.flameSlashed : ctx.icons.flameOutline;
          }
        };

        const on = () => state() !== undefined && state() !== "off";

        const toggle = async () => {
          const current = state();

          if (current === undefined || busy()) return;
          setBusy(true);
          setFailure(undefined);
          try {
            await input.session.server.client.rpc(WarmingRpc).set({ sessionID: input.session.id, on: current === "off" }, { location: input.session.location });
            setRevision(value => value + 1);
          } catch (error) {
            setFailure(errorMessage(error));
          } finally {
            setBusy(false);
          }
        };

        const button = () => (
          <ctx.ui.IconButton icon={icon()} label={lines().map(line => line.text).join(". ")} pressed={on()} disabled={!covered()} onClick={() => void toggle()} />
        );

        return (
          <span class="office-warming" classList={{ "office-warming-hot": state() === "scheduled" || state() === "running" }} data-warming-state={state() ?? "uncovered"}>
            <ctx.ui.Tooltip value={<div class="office-warming-rows"><For each={lines()}>{line => <div classList={{ "office-warming-faint": line.faint === true }}>{line.text}</div>}</For></div>} placement="bottom">
              {/* A disabled button takes no focus; the span keeps the reason one Tab away. */}
              <Show when={covered()} fallback={<span tabindex="0" style={{ display: "inline-flex" }}>{button()}</span>}>
                {button()}
              </Show>
            </ctx.ui.Tooltip>
          </span>
        );
      },
    });
  },
});
