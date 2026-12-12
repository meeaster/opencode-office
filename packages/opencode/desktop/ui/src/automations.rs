use super::*;

pub(super) fn latest(item: &Value) -> &str {
    item["outcome"]
        .as_str()
        .unwrap_or(if item["count"] == 0 { "No runs" } else { "Unknown" })
}
pub(super) fn due(item: &Value, snapshot: &Value) -> String {
    if item["status"] != "active" {
        return capital(field(item, "status"));
    }
    if item["trigger"] == "event" {
        return "On event".into();
    }
    let Some(t) = item["due"].as_str() else {
        return "Not reported".into();
    };
    if t.get(..10) == field(snapshot, "checked").get(..10) && t.get(..10) == field(snapshot, "scheduleTime").get(..10) {
        t.get(11..16).unwrap_or(t).into()
    } else {
        t.get(..16).unwrap_or(t).into()
    }
}
pub(super) fn trigger(item: &Value) -> String {
    match field(item, "trigger") {
        "at" => "Once".into(),
        "event" => "MCP event".into(),
        "every" => format!("Every {}", field(item, "expression")),
        _ => field(item, "expression").into(),
    }
}
fn action(item: &Value) -> String {
    if item["action"] == "code" {
        "Code Mode".into()
    } else {
        capital(field(item, "action"))
    }
}
impl OpenCode {
    pub(super) fn automations(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut bar = flow().child(heading(k, "OpenCode automations")).child(spacer());
        let all = self.schedules();
        if let Some(problem) = self.data["automations"]["error"].as_str() {
            return stack()
                .child(bar)
                .child(ui.error(&format!("Automations unavailable · {problem}")))
                .child(self.schedule_note(k));
        }
        for (paused, label) in [(false, "Active"), (true, "Paused & done")] {
            let count = all.iter().filter(|v| (v["status"] != "active") == paused).count();
            bar = bar.child(
                Button::new(format!("{label}  {count}"))
                    .variant(ButtonVariant::GhostMuted)
                    .pressed(paused == self.paused)
                    .on_press(ui.action(move |s: &mut Self, _| s.paused = paused))
                    .build(k)
                    .key(format!("oc:{label}")),
            );
        }
        let page = stack().child(bar).child(note(
            k,
            "Visible across projects on this server. Office cron jobs are separate.",
        ));
        if all.is_empty() {
            return page
                .child(note(k, "No automations visible on this server."))
                .child(self.schedule_note(k));
        }
        let wide = ui.width >= 740.;
        let mut header = row()
            .w_full()
            .gap(10.)
            .padding(10.)
            .border_sides([0., 0., 1., 0.], k.c.border_muted)
            .child(note(k, "Automation").grow(1.));
        if wide {
            header = header.child(note(k, "Trigger").w(158.));
        }
        header = header.child(note(k, if self.paused { "State" } else { "Next (UTC)" }).w(120.));
        if wide {
            header = header.child(note(k, "Action").w(95.));
        }
        let mut list = col().w_full().child(header.child(note(k, "Latest").w(126.)));
        let mut any = false;
        for item in all.iter().filter(|v| (v["status"] != "active") == self.paused) {
            any = true;
            let name = field(item, "name");
            let id = field(item, "id");
            let when = due(item, &self.data);
            let mut left = col()
                .grow(1.)
                .shrink()
                .gap(4.)
                .child(strong(k, name))
                .child(note(k, field(item, "directory")));
            if !wide {
                left = left.child(note(k, trigger(item)));
            }
            let mut line = record(
                ui,
                id,
                format!("{name}, {when}, {}", latest(item)),
                Detail::Timer(id.into()),
            )
            .child(left);
            if wide {
                line = line.child(note(k, trigger(item)).color(k.c.text_base).w(158.));
            }
            line = line.child(mono(k, when).w(120.));
            if wide {
                line = line.child(note(k, action(item)).color(k.c.text_base).w(95.));
            }
            let mut states = col().gap(3.).w(100.).child(status(k, latest(item)));
            if item["running"] == true {
                states = states.child(status(k, "running"));
            }
            list = list.child(
                line.child(states)
                    .child(icon(&icons::CHEVRON_RIGHT, 16.).color(k.c.icon_muted)),
            );
        }
        if !any {
            list = list.child(note(k, "No matches for this filter.").py(16.));
        }
        page.child(list)
            .child(note(
                k,
                "Fired means the action was triggered. It doesn’t confirm the result.",
            ))
            .child(self.schedule_note(k))
    }

    pub(super) fn timer(&self, ui: &Ui, id: &str) -> El {
        let k = ui.kit;
        let mut bar = flow().child(self.back(ui));
        let Some(item) = self.schedules().iter().find(|v| v["id"] == id) else {
            return stack().child(bar).child(note(
                k,
                self.data["automations"]["error"]
                    .as_str()
                    .unwrap_or("This automation is no longer visible."),
            ));
        };
        bar = bar
            .child(heading(k, field(item, "name")))
            .child(status(k, field(item, "status")));
        if item["running"] == true {
            bar = bar.child(status(k, "running"));
        }
        let (section, kind, label) = match field(item, "trigger") {
            "every" => ("Interval", "Repeating timer", "Interval"),
            "at" => ("Reminder", "One time", "At"),
            "event" => ("Event watch", "MCP event", "Server / event"),
            _ => ("Schedule", "Cron", "Expression"),
        };
        let mut details = stack()
            .child(title(k, section))
            .child(fact(k, "Trigger", kind))
            .child(fact(k, label, field(item, "expression")));
        if item["trigger"] != "event" {
            details = details.child(fact(k, "Time zone", field(item, "zone"))).child(fact(
                k,
                "Next due (UTC)",
                item["due"].as_str().unwrap_or(if item["status"] == "active" {
                    "Not reported"
                } else {
                    "—"
                }),
            ));
        }
        let execution = panel(k)
            .child(title(k, "Execution"))
            .child(
                flow()
                    .child(note(k, "Last outcome"))
                    .child(spacer())
                    .child(status(k, latest(item))),
            )
            .child(fact(
                k,
                "Last run (UTC)",
                item["last"].as_str().unwrap_or("Not reported"),
            ))
            .child(fact(
                k,
                "Run count",
                item["count"].as_u64().map_or("Unknown".into(), |n| n.to_string()),
            ));
        let mut page = stack().gap(24.).child(bar).child(pair(ui, details, execution));
        let message = match latest(item) {
            "failed" if item["due"].is_string() => format!(
                "The latest outcome was Failed. The active timer reported its next slot as {} UTC.",
                field(item, "due")
            ),
            "failed" => "The latest outcome was Failed. No reason was reported in the status fields.".into(),
            "fired" => "Fired means the action was triggered. It doesn’t confirm the result.".into(),
            _ => String::new(),
        };
        if !message.is_empty() {
            page = page.child(panel(k).padding(15.).child(note(k, message)));
        }
        page.child(
            stack()
                .child(title(k, "Action"))
                .child(fact(k, "Type", action(item)))
                .child(fact(k, "Directory", field(item, "directory")))
                .child(fact(k, "Automation ID", id)),
        )
        .child(self.schedule_note(k))
    }
}
