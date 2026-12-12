use super::*;
use rune_kit_core::Link;

pub(super) fn matches_filter(item: &Value, filter: &str) -> bool {
    let state = field(&item["latest"], "status");
    match filter {
        "Running" => state == "running",
        "Issues" => matches!(state, "failed" | "interrupted" | "cancelled"),
        _ => true,
    }
}

fn started(run: &Value) -> String {
    let at = field(run, "startedAt");
    const MONTHS: [&str; 12] =
        ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    if at.ends_with('Z')
        && let Some(month) = at.get(5..7).and_then(|s| s.parse::<usize>().ok())
        && let Some(name) = month.checked_sub(1).and_then(|index| MONTHS.get(index))
        && let (Some(day), Some(time)) = (at.get(8..10), at.get(11..16))
    {
        format!("{name} {}, {time}", day.trim_start_matches('0'))
    } else {
        at.to_owned()
    }
}

fn rule(k: &Kit) -> El {
    el().w_full().h(1.).fill(k.c.border_muted)
}

fn heading(k: &Kit, label: &str) -> El {
    text(label.to_owned()).font(TextStyle::new(20., 600.)).color(k.c.text_strong)
}

fn name(k: &Kit, item: &Value) -> El {
    text(field(item, "name").to_owned()).font(k.ty.body_medium).color(k.c.text_strong).truncate_fade()
}

fn columns(first: El, cells: [(El, f32); 4], end: El) -> El {
    let mut line = row().w_full().items_center().child(first.grow(1.).shrink().pr(12.));
    for (cell, width) in cells {
        line = line.child(col().w(width).pr(6.).child(cell));
    }
    line.child(end)
}

fn catalog_line(first: El, policy: El, state: El, start: El, price: El, end: El) -> El {
    columns(first, [(policy, 169.), (state, 133.), (start, 112.), (price, 124.)], end)
}

fn history_line(first: El, state: El, elapsed: El, requests: El, price: El, end: El) -> El {
    columns(first, [(state, 133.), (elapsed, 99.), (requests, 91.), (price, 124.)], end)
}

fn workflow_row(ui: &Ui, item: &Value, rail: bool, selected: bool) -> El {
    let k = ui.kit;
    let id = field(item, "id").to_owned();
    let run = &item["latest"];
    let state = if run.is_null() { "No runs" } else { field(run, "status") };
    let price = if run.is_null() { "—".to_owned() } else { cost(&run["summary"]["cost"]) };
    let policy = if item["approval"] == "allow" { "Pre-approved" } else { "Approval required" };
    let label = format!("{}, {policy}, {state}, {}, {price}", field(item, "name"), date(run));
    let key = format!("workflow:{id}");
    let chevron =
        icon(&icons::CHEVRON_RIGHT, 16.).color(if selected { k.c.icon_accent } else { k.c.icon_muted });
    let state = if run.is_null() {
        row()
            .items_center()
            .gap(6.)
            .child(el().w(7.).h(7.).radius(4.).fill(k.c.icon_muted))
            .child(text(state).font(k.ty.ui_medium).color(k.c.text_muted))
    } else {
        status(k, state)
    };
    let price = text(price).font(k.ty.mono).color(k.c.text_muted).wrap_anywhere();
    let start = started(run);
    let card = if rail {
        let mut latest = row().w_full().items_center().child(state).child(el().grow(1.));
        if !run.is_null() {
            latest = latest.child(note(k, start));
        }
        record(ui, key, &label, selected)
            .padding(14.)
            .gap(9.)
            .child(row().w_full().items_center().child(name(k, item).grow(1.).shrink()).child(chevron))
            .child(latest)
    } else if ui.width >= 960. {
        let mut identity = col().gap(5.).child(name(k, item).w_full());
        if let Some(desc) = item["description"].as_str().filter(|s| !s.trim().is_empty()) {
            identity = identity
                .child(text(desc.to_owned()).w_full().truncate_fade().font(k.ty.ui).color(k.c.text_muted));
        }
        link(ui, key, &label).py(18.).child(catalog_line(
            identity,
            text(policy).font(k.ty.body).color(k.c.text_base),
            state,
            note(k, start),
            price,
            chevron,
        ))
    } else {
        let mut top =
            row().w_full().gap(12.).items_center().child(name(k, item).grow(1.).shrink()).child(state);
        let mut bottom = flow().child(note(k, policy));
        if !run.is_null() {
            bottom = bottom.child(note(k, date(run)));
        }
        if ui.width >= 500. {
            top = top.child(price);
        } else {
            bottom = bottom.child(price);
        }
        link(ui, key, &label).py(13.).gap(6.).child(top.child(chevron)).child(bottom)
    };
    card.on_press(ui.action(move |s: &mut Workflows, api| s.open(api, id.clone(), None)))
}

impl Workflows {
    fn filters(&self, ui: &Ui, list: &[Value], rail: bool) -> El {
        let mut bar = row().items_center().flex_wrap().gap(6.);
        for filter in ["All", "Running", "Issues"] {
            let label = if rail {
                filter.to_string()
            } else {
                let count = list.iter().filter(|item| matches_filter(item, filter)).count();
                format!("{filter} {count}")
            };
            bar = bar.child(
                Button::new(label)
                    .variant(ButtonVariant::Ghost)
                    .pressed(self.filter == filter)
                    .on_press(ui.action(move |s: &mut Self, _| {
                        s.filter = filter;
                        if rail {
                            s.catalog_offset = 0;
                        } else {
                            s.offset = 0;
                            s.selected = None;
                        }
                    }))
                    .build(ui.kit)
                    .key(format!("filter:{filter}")),
            );
        }
        bar
    }

    pub(super) fn catalog(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let list = rows(&self.data["workflows"]);
        if list.is_empty() {
            return ui.empty("No workflows", "No workflows were found under workflows/.");
        }
        let filtered: Vec<_> = list.iter().filter(|item| matches_filter(item, self.filter)).collect();
        let header = flow()
            .child(heading(k, "All workflows"))
            .child(note(k, list.len().to_string()))
            .child(el().grow(1.))
            .child(self.filters(ui, list, false));
        let page = col().w_full().grow(1.).shrink().gap(12.).child(header);
        if filtered.is_empty() {
            return page.child(note(k, "No workflows match this filter."));
        }
        let (page, range) = self.window(ui, page, filtered.len());
        let mut body = scroll(format!("catalog:{}:{}", self.filter, range.start)).gap(0.);
        if ui.width >= 960. {
            body = body.child(
                catalog_line(
                    note(k, "Workflow"),
                    note(k, "Current policy"),
                    note(k, "Latest run"),
                    note(k, "Start (UTC)"),
                    note(k, "Known cost"),
                    el().w(16.),
                )
                .py(12.),
            );
        }
        body = body.child(rule(k));
        for item in &filtered[range] {
            body = body.child(workflow_row(ui, item, false, false)).child(rule(k));
        }
        let pricing = "Partial cost excludes unpriced requests. Known costs include API-rate estimates. Running totals may change.";
        page.child(body.child(note(k, pricing).pt(14.)))
    }

    pub(super) fn directory_rail(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let list = rows(&self.directory["workflows"]);
        let header = row()
            .w_full()
            .items_center()
            .child(self.back(ui))
            .child(el().grow(1.))
            .child(note(k, format!("{} total", list.len())));
        let mut body = scroll(format!("directory:{}", self.filter)).gap(4.);
        let mut matches = list.iter().filter(|item| matches_filter(item, self.filter)).peekable();
        if matches.peek().is_none() {
            body = body.child(note(k, "No workflows match this filter."));
        }
        for item in matches {
            body = body.child(workflow_row(ui, item, true, field(item, "id") == self.id));
        }
        row()
            .w(265.)
            .h_full()
            .child(
                col()
                    .grow(1.)
                    .shrink()
                    .pr(14.)
                    .gap(16.)
                    .child(header)
                    .child(self.filters(ui, list, true))
                    .child(body),
            )
            .child(el().w(1.).h_full().fill(k.c.border_muted))
    }

    pub(super) fn history(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let runs = rows(&self.data["runs"]);
        let page = col().w_full().grow(1.).shrink().gap(10.);
        if runs.is_empty() {
            let back = Link::new("All workflows")
                .font(k.ty.ui_medium)
                .trailing_icon(&icons::CHEVRON_RIGHT)
                .on_press(ui.action(|s: &mut Self, api| s.open(api, String::new(), None)))
                .build(k)
                .key("empty:back");
            return page.child(
                flow()
                    .px(20.)
                    .py(15.)
                    .radius(12.)
                    .fill(k.c.layer_01)
                    .child(
                        col()
                            .grow(1.)
                            .shrink()
                            .gap(4.)
                            .child(title(k, "No recorded runs"))
                            .child(note(k, "History starts when the workflow skill loads in OpenCode.")),
                    )
                    .child(back),
            );
        }
        let explanation = if self.data["journal"].as_str().is_some_and(|s| !s.trim().is_empty()) {
            "Status describes execution. See Journal for outcomes."
        } else {
            "Status describes execution."
        };
        let header = row()
            .w_full()
            .items_center()
            .child(heading(k, "Run history"))
            .gap(12.)
            .child(note(k, explanation))
            .child(el().grow(1.))
            .child(note(k, "UTC").font(k.ty.mono));
        let (page, range) = self.window(ui, page.child(header), runs.len());
        let mut body = scroll(format!("history:{}:{}", self.id, range.start)).gap(0.);
        if ui.width >= 640. {
            body = body.child(
                history_line(
                    note(k, "Started"),
                    note(k, "Status"),
                    note(k, "Duration"),
                    note(k, "Requests"),
                    note(k, "Known cost"),
                    el().w(16.),
                )
                .py(10.),
            );
        }
        body = body.child(rule(k));
        for run in &runs[range] {
            body = body.child(run_row(ui, run)).child(rule(k));
        }
        let latest = field(&runs[0], "runId").to_owned();
        let open = Link::new("View latest run")
            .font(k.ty.ui_medium)
            .trailing_icon(&icons::CHEVRON_RIGHT)
            .on_press(ui.action(move |s: &mut Self, api| s.open(api, s.id.clone(), Some(latest.clone()))))
            .build(k)
            .key("latest");
        page.child(body.child(flow().pt(12.).child(el().grow(1.)).child(open)))
    }
}

fn run_row(ui: &Ui, run: &Value) -> El {
    let k = ui.kit;
    let id = field(run, "runId").to_owned();
    let state = field(run, "status");
    let elapsed = duration(run);
    let requests = number(run.pointer("/summary/requests"));
    let price = cost(&run["summary"]["cost"]);
    let label = format!("Open run {id}, {}, {state}, {elapsed}, {requests} requests, {price}", date(run));
    let first = col()
        .gap(3.)
        .child(text(started(run)).font(k.ty.body_medium).color(k.c.text_strong))
        .child(note(k, id.chars().take(8).collect::<String>()).font(k.ty.mono));
    let chevron = icon(&icons::CHEVRON_RIGHT, 16.).color(k.c.icon_muted);
    let price = text(price).font(k.ty.mono).color(k.c.text_base).wrap_anywhere();
    let line = if ui.width >= 640. {
        history_line(
            first,
            status(k, state),
            text(elapsed).font(k.ty.body).color(k.c.text_base),
            text(requests).font(k.ty.body).color(k.c.text_base),
            price,
            chevron,
        )
    } else {
        col()
            .w_full()
            .gap(6.)
            .child(
                row()
                    .w_full()
                    .items_center()
                    .gap(10.)
                    .child(first.grow(1.).shrink())
                    .child(status(k, state))
                    .child(chevron),
            )
            .child(flow().child(note(k, elapsed)).child(note(k, format!("{requests} requests"))).child(price))
    };
    link(ui, format!("run:{id}"), &label)
        .py(11.)
        .child(line)
        .on_press(ui.action(move |s: &mut Workflows, api| s.open(api, s.id.clone(), Some(id.clone()))))
}
