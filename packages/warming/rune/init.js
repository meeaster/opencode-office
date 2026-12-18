/* global task */
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

function money(value, signed = false) {
    if (!value) { return "$0.00"; }
    const amount = Math.abs(value);
    const sign = signed ? (value > 0 ? "+" : "−") : "";
    return sign + (amount < 0.01 ? "<$0.01" : "$" + amount.toFixed(2));
}

const spend = row => `${money(row.spent)} · net ${money(row.net, true)}`;

function details(s) {
    const lines = [];
    if (s.state === "off") { lines.push("Off · click to turn on"); }
    else if (s.state === "paused") {
        if (s.pausedBecause === "archived") { lines.push("Paused · archived"); }
        else { lines.push(s.pausedBecause === "miss" ? "Paused · cache miss" : "Paused · window ended",
            "Resumes on your next prompt"); }
    } else {
        const seconds = Math.round(s.interval / 1000);
        const every = [[Math.floor(seconds / 3600), "h"], [Math.floor(seconds / 60) % 60, "m"], [seconds % 60, "s"]]
            .flatMap(([n, unit]) => n ? [`${n}${unit}`] : []).join("");
        lines.push(`On · every ${every}`);
        if (s.state === "scheduled") {
            const now = Date.now();
            const within = at => at - now < 60_000 ? "in <1m" : `in ${Math.round((at - now) / 60_000)}m`;
            if (s.nextPingAt) { lines.push(`Next ${within(s.nextPingAt)}`); }
            if (s.windowEndsAt) { lines.push(`Window ends ${within(s.windowEndsAt)}`); }
        } else { lines.push(s.state === "running" ? "Schedules when this turn ends" : "Schedules when a turn ends"); }
    }
    const { session, today } = s;
    if (session.pings) { lines.push(`${session.pings} ${session.pings === 1 ? "ping" : "pings"} · ${spend(session)}`); }
    if (today.pings || today.spent || today.net) { lines.push(`Today ${spend(today)}`); }
    return lines.join("\n");
}

module.exports = plugin.defineWindow(ctx => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");
    const changed = ctx.CreateSignal();
    let current;

    async function refresh(c) {
        const request = ++c.request;
        const input = { sessionID: c.id };
        if (c.model) { input.model = c.model; }
        try {
            const r = await Server.RpcAsync("office.warming", "status", input, c.scope);
            if (current !== c || request !== c.request) { return; }
            c.status = r.ok && r.json?.output;
            c.error = c.status ? "" : r.json?.message || r.error || "Warming unavailable";
        } catch {
            if (current !== c || request !== c.request) { return; }
            c.status = null;
            c.error = "Warming unavailable";
        }
        changed.Fire();
    }

    async function toggle(c, state) {
        if (current !== c || c.busy || !state || state !== c.status?.state) { return; }
        c.busy = true;
        c.failure = "";
        changed.Fire();
        try {
            const r = await Server.RpcAsync("office.warming", "set", { sessionID: c.id, on: state === "off" }, c.scope);
            if (!r.ok) { c.failure = r.json?.message || r.error || `HTTP ${r.status}`; }
            else if (current === c) { await refresh(c); }
        } catch {
            c.failure = "Server unavailable";
        } finally {
            c.busy = false;
            if (current === c) { changed.Fire(); }
        }
    }

    Server.OnEvent("rpc.office.warming.changed").Connect(e => {
        const c = current;
        if (c && e.serverId === c.scope.server && (!e.directory || e.directory === c.scope.directory)
            && (e.data?.sessionID ?? e.data?.data?.sessionID) === c.id) { task.spawn(refresh, c); }
    });
    Server.Connected.Connect(live => { if (live && current) { task.spawn(refresh, current); } });
    Sessions.RoutedChanged.Connect(() => { current = null; changed.Fire(); });
    setInterval(() => {
        if (current?.status?.state === "scheduled") { changed.Fire(); }
    }, 15_000);

    ctx.AddSlot({
        id: "warming", at: "session.header", order: 11,
        render(view, props) {
            const session = Sessions.Routed();
            if (!session || session.id !== props.sessionId || !props.active) { return null; }
            const model = Composer.Model();
            const name = model ? `${model.providerId}/${model.modelId}` : "";
            const scope = { server: session.serverId, directory: session.directory };
            const key = JSON.stringify([scope, session.id, name]);
            if (current?.key !== key) {
                current = { key, scope, id: session.id, request: 0,
                    model: model && { providerID: model.providerId, id: model.modelId } };
                task.defer(refresh, current);
            }
            const c = current;
            return view.Memo("warming", `${key}:${changed.Version()}`, () => {
                const s = c.status;
                const covered = s && !s.subagent && name && s.models.includes(name);
                const state = covered ? s.state : null;
                const icon = !s || (!name && !s.subagent) || state === "off" ? "flame-outline"
                    : !covered ? "flame-slashed" : state === "paused" ? "flame-paused" : "flame";
                const text = c.error || (!s ? "Loading…" : s.subagent ? "Not warmed: a subagent's session"
                    : !name ? "Waiting for model" : !covered ? `Not set up for ${name}` : details(s));
                const help = `Warming · ${text}` + (c.failure ? `\nCouldn't switch: ${c.failure}` : "");
                return ui.iconButton({
                    icon, label: help, help, pressed: !!state && state !== "off", disabled: !state || !!c.busy,
                    color: state === "scheduled" || state === "running" ? "status-warning" : "text-weak",
                    onPress: view.Handler(() => { task.spawn(toggle, c, state); }),
                });
            });
        },
    });
});
