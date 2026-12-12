use super::*;
use automations::{due, latest, trigger};
use rune::{Shape, canvas_with};

const HOUR: u64 = 3_600_000;
fn strip(ui: &Ui, snapshot: &Value, timers: &[&Value]) -> El {
    let k = ui.kit;
    let now = snapshot["scheduleNow"].as_u64().unwrap_or_default();
    let dated = snapshot["scheduleTime"] != snapshot["checked"];
    let width = (ui.width - 42.).max(100.);
    let point = |t: u64| (t % HOUR) as f32 / HOUR as f32;
    let marker = if dated { "Checked" } else { "Now" };
    let mut marks = vec![(point(now), marker.to_owned(), k.c.info.fg, true)];
    for v in timers {
        if let Some(t) = v["next"].as_u64().filter(|t| *t / HOUR == now / HOUR) {
            let label = field(v, "name")
                .split_whitespace()
                .next()
                .unwrap_or("Timer")
                .chars()
                .take(9)
                .collect::<String>();
            marks.push((
                point(t),
                label,
                if latest(v) == "failed" {
                    k.c.warning.fg
                } else {
                    k.c.text_accent
                },
                false,
            ));
        }
    }
    marks.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut labels = row().w_full();
    let mut end = 0.;
    let mut i = 0;
    while i < marks.len() {
        let (x, name, ink, _) = &marks[i];
        let left = (x * width - 38.).clamp(0., width - 76.).max(end);
        let mut j = i + 1;
        while j < marks.len() && (marks[j].0 * width - 38.).min(width - 76.) < left + 76. {
            j += 1;
        }
        let group = &marks[i..j];
        let current = group.iter().any(|mark| mark.3);
        let label = if j == i + 1 {
            name.clone()
        } else if current {
            format!("{marker} +{}", j - i - 1)
        } else {
            format!("{} timers", j - i)
        };
        labels = labels.child(el().w(left - end)).child(
            note(k, label)
                .font(k.ty.ui_medium)
                .color(if current { k.c.info.fg } else { *ink })
                .w(76.)
                .align(Align::Center),
        );
        end = left + 76.;
        i = j;
    }
    let mut axis = row().w_full();
    for step in 0..=4 {
        if step % 2 == 1 && width < 420. {
            continue;
        }
        if step > 0 {
            axis = axis.child(spacer());
        }
        axis = axis.child(mono(
            k,
            format!("{:02}:{:02}", (now / HOUR + step / 4) % 24, (step % 4) * 15),
        ));
    }
    let line = k.c.border_muted;
    let chart = canvas_with(move |[w, _], _| {
        let mut shape = Shape::new().rect([0., 6., w, 2.], line);
        for (pos, _, ink, _) in &marks {
            shape = shape.rounded_rect([(pos * w - 4.).clamp(0., (w - 8.).max(0.)), 3., 8., 8.], 4., *ink);
        }
        shape
    })
    .w_full()
    .h(14.);
    panel(k)
        .gap(8.)
        .child(
            flow()
                .child(title(
                    k,
                    if dated {
                        format!("Hour of {} UTC", field(snapshot, "scheduleTime"))
                    } else {
                        "This hour".into()
                    },
                ))
                .child(spacer())
                .child(note(k, "Next due time per automation · UTC")),
        )
        .child(axis)
        .child(chart)
        .child(labels)
}
impl OpenCode {
    pub(super) fn now(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let d = &self.data;
        let mut header = flow()
            .child(heading(k, "Server responding"))
            .child(status(k, "PID verified"))
            .child(mono(k, field(&d["api"], "version")));
        if let Some(address) = d["address"].as_str() {
            header = header.child(mono(k, address));
        }
        let mut page = stack()
            .gap(if ui.width < 900. { 16. } else { 22. })
            .child(
                header
                    .child(spacer())
                    .child(jump(ui, "oc:server", "Server details", Tab::Server)),
            );
        let all = self.schedules();
        let timers = all
            .iter()
            .filter(|v| v["status"] == "active" && v["trigger"] != "event")
            .collect::<Vec<_>>();
        let mut left = col().w_full();
        if let Some(error) = d["automations"]["error"].as_str() {
            left = left
                .child(title(k, "Automations unavailable"))
                .child(ui.error(error))
                .child(note(k, "Refresh to check access again."));
        } else {
            page = page.child(strip(ui, d, &timers));
            left = left.child(flow().child(title(k, "Next up")).child(spacer()).child(jump(
                ui,
                "oc:all",
                format!("All {} automations", all.len()),
                Tab::Automations,
            )));
            if timers.is_empty() {
                left = left.child(
                    note(
                        k,
                        if all.is_empty() {
                            "No automations visible on this server."
                        } else {
                            "No active timers."
                        },
                    )
                    .py(14.),
                );
            }
            for item in timers.iter().take(3) {
                let name = field(item, "name");
                let when = due(item, d);
                let id = field(item, "id");
                let hint = if latest(item) == "failed" {
                    "Last failed"
                } else {
                    "Inspect"
                };
                let mut line = record(ui, id, format!("{name}, {when}, {hint}"), Detail::Timer(id.into()))
                    .child(mono(k, when).w(86.))
                    .child(
                        col()
                            .gap(4.)
                            .grow(1.)
                            .shrink()
                            .child(strong(k, name))
                            .child(note(k, trigger(item))),
                    );
                if ui.width > 470. {
                    line = line.child(note(k, hint).color(k.c.text_accent));
                }
                left = left.child(line.child(icon(&icons::CHEVRON_RIGHT, 16.).color(k.c.icon_accent)));
            }
        }
        let sessions = self.sessions();
        let count = match d["sessions"]["error"].as_str() {
            Some(_) => "Sessions".into(),
            None => format!(
                "{} session{}",
                sessions.len(),
                if sessions.len() == 1 { "" } else { "s" }
            ),
        };
        let mut right = panel(k)
            .gap(12.)
            .child(flow().child(title(k, "Running now")).child(spacer()).child(jump(
                ui,
                "oc:sessions",
                count,
                Tab::Server,
            )));
        if let Some(error) = d["sessions"]["error"].as_str() {
            right = right.child(note(k, format!("Sessions · {error}")));
        } else {
            let mut groups = std::collections::BTreeMap::new();
            for session in sessions {
                let group = groups
                    .entry(field(session, "directory"))
                    .or_insert((field(session, "id"), 0));
                group.1 += 1;
            }
            for (dir, (id, n)) in groups.into_iter().take(3) {
                let label = if n == 1 {
                    "1 session".into()
                } else {
                    format!("{n} sessions")
                };
                let target = if n == 1 {
                    link(ui, id, label, open(ui, id, Detail::Session(id.into())))
                } else {
                    jump(ui, id, label, Tab::Server)
                };
                right = right.child(flow().child(note(k, dir)).child(spacer()).child(target));
            }
        }
        for item in all.iter().filter(|v| v["running"] == true).take(3) {
            let id = field(item, "id");
            let key = format!("running:{id}");
            right = right.child(link(
                ui,
                &key,
                format!(
                    "{} · {}",
                    field(item, "name"),
                    if d["checked"] == d["scheduleTime"] {
                        "Running"
                    } else {
                        "Running at check"
                    }
                ),
                open(ui, &key, Detail::Timer(id.into())),
            ));
        }
        let watches = all
            .iter()
            .filter(|v| v["status"] == "active" && v["trigger"] == "event");
        for item in watches.take(2) {
            let id = field(item, "id");
            right = right
                .child(rule(k))
                .child(flow().child(title(k, "On event")).child(spacer()).child(link(
                    ui,
                    id,
                    field(item, "name"),
                    open(ui, id, Detail::Timer(id.into())),
                )))
                .child(mono(k, field(item, "expression")));
        }
        page = page.child(pair(ui, left, right));
        if let Some(item) = timers.iter().find(|v| latest(v) == "failed" && v["due"].is_string()) {
            let id = field(item, "id");
            page = page.child(
                flow()
                    .child(note(
                        k,
                        format!(
                            "{} · Latest outcome: Failed. Next due: {} UTC.",
                            field(item, "name"),
                            due(item, d)
                        ),
                    ))
                    .child(spacer())
                    .child(link(
                        ui,
                        "oc:failure",
                        "Inspect failure",
                        open(ui, "oc:failure", Detail::Timer(id.into())),
                    )),
            );
        }
        page.child(self.schedule_note(k))
    }
}
