use super::*;

fn rule(k: &Kit) -> El {
    el().w_full().h(1.).fill(k.c.border_muted)
}

fn section() -> El {
    col().w_full().gap(14.)
}

fn pair(ui: &Ui, left: El, right: El) -> El {
    if ui.width >= 960. {
        row().w_full().gap(30.).child(left.min_w(0.)).child(right.min_w(0.))
    } else {
        section().child(left.w_full()).child(rule(ui.kit)).child(right.w_full())
    }
}

fn caption(k: &Kit, label: &str, end: El) -> El {
    flow().child(title(k, label).w(140.).grow(1.)).child(end)
}

fn coverage(k: &Kit, run: &Value, snapshot: bool) -> El {
    let capture = &run["capture"];
    let c = &run["summary"]["cost"];
    let scope = match field(capture, "scope") {
        "activation-to-finish" => "Activation to finish",
        "whole-session" => "Whole session",
        other => other,
    };
    let complete = match capture["complete"].as_bool() {
        Some(true) => "complete",
        Some(false) => "incomplete",
        None => "Unknown",
    };
    let capture_label = if run["status"] == "running" { "Capture so far" } else { "Capture" };
    let capture_row = caption(k, capture_label, status(k, complete));
    let pricing = caption(k, "Pricing", status(k, field(c, "coverage")));
    let missing = fact(k, "Unpriced requests", number(c.get("unpricedRequests")));
    if snapshot {
        return section()
            .grow(1.)
            .shrink()
            .child(title(k, "Cost & coverage"))
            .child(fact(k, "Known cost", cost(c)))
            .child(pricing)
            .child(missing)
            .child(capture_row)
            .child(fact(k, "Scope", scope));
    }
    section()
        .w(350.)
        .padding(20.)
        .radius(12.)
        .fill(k.c.layer_01)
        .child(title(k, "Coverage"))
        .child(capture_row)
        .child(fact(k, "Scope", scope))
        .child(pricing)
        .child(fact(
            k,
            "Reported / estimated",
            format!("{} / {}", money(&c["reported"]), money(&c["estimated"])),
        ))
        .child(missing)
}

fn snapshot(ui: &Ui, run: &Value) -> El {
    let k = ui.kit;
    let s = &run["summary"];
    let c = &s["cost"];
    let mut body = section().gap(20.);
    let running = run["status"] == "running";
    let banner = || section().gap(5.).padding(16.).radius(12.).fill(k.c.layer_01);
    if running {
        let label = if run["finishedAt"].is_null() { "No finish time recorded" } else { "Last saved status" };
        body = body.child(banner().child(caption(k, label, status(k, "running"))).child(note(
            k,
            "If OpenCode stopped unexpectedly, the last saved status may still say Running.",
        )));
    }
    let gaps = rows(&run["capture"]["gaps"]);
    if run["capture"]["complete"] == false || !gaps.is_empty() {
        body = body.child(title(k, "Incomplete capture").color(k.c.warning.fg));
        if gaps.is_empty() {
            body = body.child(note(k, "Capture is incomplete. No gap details were recorded."));
        }
        for gap in gaps.iter().filter_map(Value::as_str) {
            body = body.child(prose(k, gap).selectable(true));
        }
    }
    if matches!(c["coverage"].as_str(), Some("partial" | "unknown")) {
        let priced = match (s["requests"].as_u64(), c["unpricedRequests"].as_u64()) {
            (Some(n), Some(m)) if m <= n => format!("{} of {n} priced", n - m),
            _ => "Priced count unavailable".into(),
        };
        let label = if c["coverage"] == "partial" { "Partial pricing" } else { "Pricing unknown" };
        body = body.child(
            banner()
                .child(caption(k, label, note(k, priced).color(k.c.warning.fg)))
                .child(note(k, "The known cost excludes unpriced requests.")),
        );
    }
    let mut activity = section().grow(1.).shrink().child(title(k, "Activity so far"));
    for (label, key) in [
        ("Requests", "requests"),
        ("Tool calls", "toolCalls"),
        ("Failed tool calls", "failedToolCalls"),
        ("Subagents", "subagents"),
        ("Retries", "retries"),
        ("Generations", "generations"),
    ] {
        activity = activity.child(fact(k, label, number(s.get(key))));
    }
    body = body.child(pair(ui, activity, coverage(k, run, true)));
    if running {
        let mut list = flow().gap(24.);
        for execution in rows(&run["executions"]) {
            let label = format!("{} · {} requests", agent_name(execution), number(execution.get("requests")));
            list = list.child(
                row()
                    .w(400.)
                    .grow(1.)
                    .shrink()
                    .items_center()
                    .gap(10.)
                    .child(note(k, label).grow(1.))
                    .child(status(k, field(execution, "status"))),
            );
        }
        body = body.child(rule(k)).child(caption(k, "Recorded executions", execution_link(ui)));
        if rows(&run["executions"]).is_empty() {
            body = body.child(note(k, "No executions recorded."));
        } else {
            body = body.child(list);
        }
    }
    body
}

fn execution_link(ui: &Ui) -> El {
    jump(ui, "summary:execution", "Execution tree", "Execution", None, None)
}

fn overview(ui: &Ui, run: &Value) -> El {
    let k = ui.kit;
    let s = &run["summary"];
    let mut left = section().w(0.).grow(1.).child(caption(
        k,
        "Cost by model",
        jump(ui, "summary:models", "Model details", "Models", None, None),
    ));
    let models = rows(&run["byModel"]);
    if models.is_empty() {
        left = left.child(note(k, "No model usage recorded."));
    }
    for item in models {
        left = left.child(share(k, item, s, "model", true));
    }
    let pricing = match field(&s["cost"], "coverage") {
        "complete" => format!(
            "{} requests priced at API rates. Subscription charges may differ.",
            number(s.get("requests"))
        ),
        "partial" => "Known cost excludes unpriced requests. Subscription charges may differ.".into(),
        _ => "Pricing is unavailable.".into(),
    };
    let activity = flow()
        .child(note(k, format!("{} retries", number(s.get("retries")))).grow(1.))
        .child(note(k, format!("{} failed tools", number(s.get("failedToolCalls")))).grow(1.))
        .child(note(k, format!("{} generations", number(s.get("generations")))).grow(1.))
        .child(execution_link(ui));
    left = left.child(prose(k, pricing)).child(rule(k)).child(title(k, "Activity")).child(activity);
    pair(ui, left, coverage(k, run, false))
}

fn compactions(ui: &Ui, run: &Value) -> El {
    let k = ui.kit;
    let counts = &run["summary"]["compactions"];
    let mut body = section().child(caption(
        k,
        "Compactions",
        note(k, format!("{} completed", number(counts.get("completed")))),
    ));
    let requests = rows(&run["requests"]);
    for event in rows(&run["compactions"]) {
        let owner =
            rows(&run["executions"]).iter().find(|e| e["id"].is_string() && e["id"] == event["executionId"]);
        let name = owner.map(agent_name).unwrap_or_else(|| "Unknown execution".into());
        let reason = match field(event, "reason") {
            "manual" => "Manual",
            "auto" => "Automatic",
            other => other,
        };
        let mut line = flow()
            .child(note(k, field(event, "at")).font(k.ty.mono).selectable(true))
            .child(note(k, format!("{reason} · {name}")).color(k.c.text_strong).grow(1.))
            .child(status(k, field(event, "status")));
        let ids = rows(&event["requestIds"]);
        if ids.is_empty() {
            line = line.child(note(k, "No linked requests"));
        }
        for id in ids.iter().filter_map(Value::as_str) {
            if let Some(i) = requests.iter().position(|r| r["id"] == id) {
                line = line.child(request_link(ui, field(event, "eventId"), i, id));
            } else {
                line = line.child(note(k, format!("Missing request: {id}")).selectable(true));
            }
        }
        body = body.child(line);
    }
    body.child(note(
        k,
        format!(
            "{} automatic   ·   {} manual   ·   {} failed",
            number(counts.get("automatic")),
            number(counts.get("manual")),
            number(counts.get("failed"))
        ),
    ))
}

fn request_link(ui: &Ui, source: &str, i: usize, id: &str) -> El {
    jump(
        ui,
        format!("{source}:request:{id}"),
        format!("Request {}", i + 1),
        "Requests",
        Some(id.into()),
        None,
    )
}

fn run_record(k: &Kit, run: &Value) -> El {
    let mut record = section()
        .child(title(k, "Run record"))
        .child(fact(k, "Run", field(run, "runId")))
        .child(fact(k, "Session", field(run, "sessionId")));
    for (label, key) in
        [("Git commit", "gitCommit"), ("Config hash", "configHash"), ("Workflow hash", "workflowHash")]
    {
        if let Some(value) = run["revision"][key].as_str() {
            record = record.child(fact(k, label, value));
        }
    }
    record
}

impl Workflows {
    pub(super) fn summary(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let run = &self.data;
        let snapshot_view = run["status"] == "running"
            || run["capture"]["complete"] == false
            || !rows(&run["capture"]["gaps"]).is_empty();
        let mut body = scroll(format!("summary:{}", field(run, "runId"))).gap(20.);
        if snapshot_view {
            body = body.child(snapshot(ui, run)).child(rule(k)).child(run_record(k, run));
        } else {
            body = body.child(overview(ui, run));
        }
        let tokens =
            section().w(325.).child(title(k, "Tokens")).child(token_rows(k, &run["summary"]["tokens"]));
        let mut right = section().w(0.).grow(1.).child(compactions(ui, run));
        if !snapshot_view {
            right = right.child(rule(k)).child(run_record(k, run));
        } else {
            right = right
                .child(rule(k))
                .child(title(k, "Cost in USD"))
                .child(cost_rows(k, &run["summary"]["cost"]));
        }
        body.child(rule(k)).child(pair(ui, tokens, right))
    }
}

fn group_name(item: &Value, key: &str) -> String {
    if key == "model" { model(item) } else { item["role"].as_str().unwrap_or("Unassigned role").to_owned() }
}

fn share(k: &Kit, item: &Value, summary: &Value, key: &str, show_cost: bool) -> El {
    let c = &item["cost"];
    let fraction = match (c["total"].as_f64(), summary["cost"]["total"].as_f64()) {
        (Some(amount), Some(total)) if total > 0. => Some(amount / total),
        _ => None,
    };
    let label = if show_cost || c["total"].is_null() {
        cost(c)
    } else if let Some(part) = fraction {
        format!("{:.1}%", part * 100.)
    } else {
        "—".into()
    };
    let mut line =
        row().w_full().items_center().gap(14.).child(title(k, group_name(item, key)).w_frac(0.32).shrink());
    let track = col().grow(1.).shrink().min_w(0.);
    line = line.child(match fraction {
        Some(part) => track.child(bar(k, part as f32)),
        None => track,
    });
    line.child(note(k, label).font(k.ty.mono).w(if show_cost { 112. } else { 78. }).align(rune::Align::End))
}

fn columns(k: &Kit, label: &str, item: Option<&Value>, compact: bool) -> El {
    let mut line = row().w_full().gap(10.).items_center();
    let name = if item.is_some() { title(k, label) } else { note(k, label) };
    line = line.child(name.w(0.).min_w(0.).grow(1.));
    let cell = |heading: &str, value: String| {
        if item.is_some() { prose(k, value) } else { note(k, heading) }
    };
    let v = item.unwrap_or(&Value::Null);
    line = line.child(cell("Requests", number(v.get("requests"))).w(74.));
    if !compact {
        line = line
            .child(cell("Input", number(v["tokens"].get("input"))).w(88.))
            .child(cell("Output", number(v["tokens"].get("output"))).w(88.));
    }
    line.child(cell("Cost", cost(&v["cost"])).w(104.))
}

fn detail(ui: &Ui, run: &Value, key: &str, id: &str, selected: Option<&Value>) -> El {
    let k = ui.kit;
    let mut pane = scroll(format!("{key}:detail:{id}")).padding(18.).radius(12.).fill(k.c.layer_01);
    let Some(item) = selected else {
        return pane.child(title(k, "Record unavailable")).child(fact(k, "Selection", id));
    };
    let c = &item["cost"];
    pane = pane
        .child(title(k, group_name(item, key)).selectable(true))
        .child(caption(k, "Pricing", status(k, field(c, "coverage"))))
        .child(note(
            k,
            format!(
                "{} requests   ·   {} retries",
                number(item.get("requests")),
                number(item.get("retries"))
            ),
        ))
        .child(rule(k))
        .child(title(k, "Tokens"))
        .child(token_rows(k, &item["tokens"]))
        .child(rule(k))
        .child(title(k, "Cost in USD"))
        .child(fact(k, "Known cost", cost(c)))
        .child(cost_rows(k, c))
        .child(rule(k));
    let mut links = flow();
    let mut count = 0;
    let models = key == "model";
    let records = rows(&run[if models { "requests" } else { "executions" }]);
    for (i, row) in records.iter().enumerate().filter(|(_, r)| r[key] == item[key]) {
        let Some(target) = row["id"].as_str() else { continue };
        let link = if models {
            request_link(ui, key, i, target)
        } else {
            jump(
                ui,
                format!("role:execution:{target}"),
                format!("{} · {}", field(row, "type"), target.chars().take(10).collect::<String>()),
                "Execution",
                Some(target.into()),
                None,
            )
        };
        links = links.child(link);
        count += 1;
    }
    let matches = if models { "Matching requests" } else { "Matching executions" };
    pane.child(title(k, format!("{matches} ({count})"))).child(links)
}

impl Workflows {
    pub(super) fn breakdown(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let (array, key, heading, back) = if self.tab == "Models" {
            ("byModel", "model", "Model", "All models")
        } else {
            ("byRole", "role", "Role", "All roles")
        };
        let items = rows(&self.data[array]);
        let summary = &self.data["summary"];
        let wide = ui.width >= 960.;
        let (list, range) = self.window(ui, col().grow(1.).shrink().gap(10.), items.len());
        let identity = |item: &Value| serde_json::to_string(&item[key]).unwrap_or_default();
        let selected =
            self.selected.clone().or_else(|| if wide { items.get(range.start).map(identity) } else { None });
        let inspector = selected.as_deref().map(|id| {
            let item = items.iter().find(|item| identity(item) == id);
            detail(ui, &self.data, key, id, item)
        });
        if !wide && let Some(pane) = inspector {
            return col().w_full().grow(1.).shrink().gap(10.).child(drill(ui, back)).child(pane);
        }

        let mut body = scroll(format!("{key}:list:{}", range.start));
        if items.is_empty() {
            body = body.child(note(k, format!("No {key} usage recorded for this run.")));
        } else {
            let compact = ui.width < 590.;
            let mut chart =
                section().child(caption(k, &format!("Cost by {key}"), note(k, "Share of known cost")));
            for item in &items[range.clone()] {
                chart = chart.child(share(k, item, summary, key, false));
            }
            let mut table =
                col().w_full().child(columns(k, heading, None, compact).px(11.).py(10.)).child(rule(k));
            for i in range {
                let item = &items[i];
                let id = identity(item);
                let name = group_name(item, key);
                let label =
                    format!("{name}, {} requests, {}", number(item.get("requests")), cost(&item["cost"]));
                let entry = record(ui, format!("{key}:{i}"), &label, selected.as_ref() == Some(&id))
                    .on_press(ui.action(move |s: &mut Self, _| s.select(Some(id.clone()))))
                    .child(columns(k, &name, Some(item), compact).py(5.));
                table = table.child(entry);
            }
            body = body
                .child(chart)
                .child(table)
                .child(columns(k, "Total", Some(summary), compact).px(11.))
                .child(rule(k));
            if key == "model" {
                body = body.child(title(k, "How costs are counted"))
                    .child(prose(k, "A reported cost takes precedence over an estimate at API rates. Known cost excludes unpriced requests."));
            }
        }
        let list = list.child(body);
        if let Some(pane) = inspector {
            row().w_full().grow(1.).shrink().gap(24.).child(list).child(col().w(320.).child(pane))
        } else {
            list
        }
    }
}
