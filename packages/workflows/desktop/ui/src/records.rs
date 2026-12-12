use super::*;

impl Workflows {
    pub(super) fn records(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let tools = self.tab == "Tools";
        let (key, heading, back) = if tools {
            ("tools", "Tool calls", "All tool calls")
        } else {
            ("requests", "Model requests", "All requests")
        };
        let items: Vec<_> = rows(&self.data[key])
            .iter()
            .enumerate()
            .filter(|(_, item)| self.scope.as_deref().is_none_or(|id| item["executionId"] == id))
            .collect();
        let wide = ui.width >= 960.;
        let detail = self.selected.as_deref().map(|id| {
            let pane = scroll(format!("{key}:detail:{id}")).padding(18.).radius(12.).fill(k.c.layer_01);
            match items.iter().find(|(_, item)| item["id"] == id) {
                Some(&(i, item)) => self.record_detail(ui, pane, i + 1, item),
                None => pane.child(title(k, "Record unavailable")).child(fact(k, "ID", id)),
            }
        });
        if !wide && let Some(detail) = detail {
            return col().w_full().grow(1.).shrink().gap(10.).child(drill(ui, back)).child(detail);
        }

        let completed = items.iter().filter(|(_, v)| v["status"] == "completed").count();
        let summary = if tools {
            let failed = items.iter().filter(|(_, v)| v["status"] == "failed").count();
            format!("{completed} completed · {failed} failed")
        } else {
            let retries = items.iter().try_fold(0u64, |sum, (_, v)| sum.checked_add(v["retries"].as_u64()?));
            let retries = retries.map_or_else(|| "—".into(), |n| n.to_string());
            format!("{completed} completed · {retries} retries")
        };
        let mut list = col().grow(1.).shrink().min_w(0.).gap(10.).child(
            flow()
                .child(text(heading).font(k.ty.body_medium).color(k.c.text_strong))
                .child(el().grow(1.))
                .child(note(k, summary)),
        );
        if let Some(scope) = &self.scope {
            list = list.child(
                flow().child(note(k, format!("Execution: {}", self.execution_label(scope)))).child(jump(
                    ui,
                    "clear-scope",
                    back,
                    self.tab,
                    None,
                    None,
                )),
            );
        }
        let (mut list, range) = self.window(ui, list, items.len());
        let mut body = scroll(format!("{key}:{:?}:{}", self.scope, range.start)).gap(4.);
        let table = ui.width >= 590.;
        if items.is_empty() {
            let what = if tools { "tool calls" } else { "requests" };
            let context = if self.scope.is_some() { "execution" } else { "run" };
            body = body.child(note(k, format!("No {what} recorded for this {context}.")));
        } else if table {
            list = list.child(columns(k, tools, None).px(11.));
        }
        for &(i, item) in &items[range] {
            let id = field(item, "id").to_owned();
            let agent = self.execution_label(field(item, "executionId"));
            let state = field(item, "status");
            let (kind, name, value) = if tools {
                ("tool", field(item, "name"), number(item.get("outputBytes")))
            } else {
                (
                    "request",
                    item["model"]["id"].as_str().unwrap_or("Unknown model"),
                    money(&item["cost"]["usd"]),
                )
            };
            let start = field(item, "startedAt");
            let time = if start.ends_with('Z') { start.get(11..19).unwrap_or(start) } else { start };
            let elapsed = duration(item);
            let ordinal = (i + 1).to_string();
            let label = format!("{kind} {ordinal}, {name}, {agent}, {state}, {start}, {elapsed}, {value}");
            let mut entry = record(ui, format!("{kind}:{id}"), &label, self.selected.as_ref() == Some(&id))
                .on_press(ui.action(move |s: &mut Self, _| s.select(Some(id.clone()))));
            if table {
                entry =
                    entry.child(columns(k, tools, Some([&ordinal, time, name, &agent, &elapsed, &value])));
                if state != "completed" {
                    entry = entry.child(status(k, state));
                }
            } else {
                entry = entry
                    .child(flow().child(note(k, format!("#{ordinal}  {name}"))).child(status(k, state)))
                    .child(note(k, format!("{time} · {agent} · {elapsed} · {value}")));
            }
            body = body.child(entry);
        }
        list = list.child(body);
        if !wide {
            return list.w_full();
        }
        let inspector = detail.unwrap_or_else(|| {
            let prompt = if tools { "Select a tool call" } else { "Select a request" };
            col().padding(18.).child(note(k, prompt))
        });
        row().w_full().grow(1.).shrink().gap(24.).child(list).child(col().w(320.).child(inspector))
    }

    fn execution_label(&self, id: &str) -> String {
        rows(&self.data["executions"])
            .iter()
            .find(|v| v["id"] == id)
            .map_or_else(|| "Unknown execution".into(), agent_name)
    }

    fn record_detail(&self, ui: &Ui, pane: El, ordinal: usize, item: &Value) -> El {
        let k = ui.kit;
        let tools = self.tab == "Tools";
        let heading = if tools { field(item, "name").to_owned() } else { format!("Request {ordinal}") };
        let execution = field(item, "executionId");
        let agent = self.execution_label(execution);
        let mut pane = pane
            .child(
                flow()
                    .child(
                        text(heading).font(k.ty.body_medium).color(k.c.text_strong).shrink().wrap_anywhere(),
                    )
                    .child(el().grow(1.))
                    .child(status(k, field(item, "status"))),
            )
            .child(note(k, field(item, "id")).font(k.ty.mono).selectable(true));
        if tools {
            if let Some(code) = item["errorCode"].as_str() {
                pane = pane.child(fact(k, "Error code", code));
            }
            pane = pane.child(title(k, "Timing"));
        } else {
            pane = pane
                .child(fact(k, "Kind", field(item, "kind")))
                .child(fact(k, "Execution", &agent))
                .child(fact(k, "Model", model(item)));
        }
        pane = pane
            .child(fact(k, "Started", field(item, "startedAt")))
            .child(fact(k, "Finished", field(item, "finishedAt")))
            .child(fact(k, "Duration", duration(item)));
        if tools {
            pane = pane
                .child(fact(k, "Output bytes", number(item.get("outputBytes"))))
                .child(title(k, "Linked records"))
                .child(fact(k, "Execution", agent))
                .child(fact(k, "Request ID", field(item, "requestId")));
            if let Some(id) = item["requestId"].as_str() {
                pane =
                    pane.child(jump(ui, "linked-request", "View request", "Requests", Some(id.into()), None));
            }
        } else {
            pane = pane
                .child(fact(k, "Retries", number(item.get("retries"))))
                .child(title(k, "Tokens"))
                .child(token_rows(k, &item["tokens"]))
                .child(price(k, &item["cost"]))
                .child(fact(k, "Finish reason", field(item, "finishReason")))
                .child(fact(k, "Message ID", field(item, "messageId")));
        }
        pane = pane.child(fact(k, "Execution ID", execution));
        if rows(&self.data["executions"]).iter().any(|v| v["id"] == execution) {
            let label = if item["kind"] == "compaction" {
                "View compaction in context"
            } else {
                "View execution tree"
            };
            pane = pane.child(jump(ui, "linked-execution", label, "Execution", Some(execution.into()), None));
        }
        if tools {
            pane =
                pane.child(note(k, "The run record includes output size, not the command or its contents."));
        }
        pane
    }
}

fn price(k: &Kit, cost: &Value) -> El {
    let source = match field(cost, "source") {
        "opencode" => "Reported · OpenCode",
        "models.dev" => "Estimate · models.dev",
        _ => "Cost",
    };
    let mut block = col().w_full().gap(10.).child(fact(k, source, money(&cost["usd"])));
    if let Some(reason) = cost["reason"].as_str() {
        block = block.child(fact(k, "Reason", reason));
    }
    if let Some(rate) = cost["rateId"].as_str() {
        block = block.child(fact(k, "Rate ID", rate));
    }
    block
}

fn columns(k: &Kit, tools: bool, values: Option<[&str; 6]>) -> El {
    let [ordinal, start, name, execution, elapsed, value] = values.unwrap_or([
        "#",
        "Start (UTC)",
        if tools { "Tool" } else { "Model" },
        "Execution",
        "Duration",
        if tools { "Bytes" } else { "Cost" },
    ]);
    let cell = |s: &str, mono: bool| {
        let label = text(s.to_owned()).truncate_fade();
        if values.is_none() {
            label.font(k.ty.ui).color(k.c.text_muted)
        } else if mono {
            label.font(k.ty.mono).color(k.c.text_muted)
        } else {
            label.font(k.ty.body).color(k.c.text_base)
        }
    };
    let line = row().w_full().gap(10.).items_center();
    let time = cell(start, true).w(88.);
    let name = cell(name, false).w(0.).min_w(0.).grow(1.);
    let execution = cell(execution, false).w(0.).min_w(0.).grow(1.2);
    let line = if tools {
        line.child(time).child(name).child(execution)
    } else {
        line.child(cell(ordinal, false).w(34.)).child(time).child(execution).child(name)
    };
    line.child(cell(elapsed, false).w(80.)).child(cell(value, !tools).w(90.))
}
