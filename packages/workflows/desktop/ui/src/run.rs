use super::*;
use std::collections::{HashMap, HashSet};

impl Workflows {
    pub(super) fn run_view(&self, ui: &Ui, body: El) -> El {
        let k = ui.kit;
        let run = &self.data;
        let body = body.child(
            flow()
                .child(status(k, field(run, "status")))
                .child(note(k, date(run)))
                .child(note(k, duration(run))),
        );
        let key = match self.tab {
            "Models" => "byModel",
            "Roles" => "byRole",
            "Execution" => "executions",
            "Tools" => "tools",
            "Requests" => "requests",
            _ => return summary(ui, body, run),
        };
        let list = rows(&run[key]);
        if list.is_empty() {
            return body.child(note(k, "No records for this run."));
        }
        let executions = rows(&run["executions"]);
        let agents: HashMap<_, _> = executions.iter().map(|x| (field(x, "id"), x)).collect();
        let (mut body, range) = self.window(ui, body, list.len());
        if key == "executions" {
            let tree = execution_tree(executions);
            for &(index, depth) in &tree[range] {
                let item = &list[index];
                let mut card = ui.card().child(
                    flow()
                        .child(icon(&icons::BRANCH, 16.).color(k.c.icon_accent))
                        .child(
                            text(agent_name(item))
                                .font(k.ty.body_medium)
                                .color(k.c.text_strong)
                                .shrink()
                                .wrap_anywhere(),
                        )
                        .child(status(k, field(item, "status")))
                        .child(note(k, duration(item))),
                );
                if let Some(task) = item["task"].as_str() {
                    card = card.child(prose(k, task));
                }
                card = totals(k, card, item)
                    .child(note(k, format!("ID   {}", field(item, "id"))).selectable(true));
                if let Some(parent) = item["parentId"].as_str() {
                    card = card.child(note(k, format!("Parent   {parent}")).selectable(true));
                }
                body = body.child(col().w_full().pl(18. * depth.min(5) as f32).child(card));
            }
            return body;
        }
        for i in range {
            let item = &list[i];
            let mut card = ui.card();
            if key == "byModel" || key == "byRole" {
                let name = if key == "byModel" {
                    model(item)
                } else {
                    item["role"].as_str().unwrap_or("Unassigned role").into()
                };
                card = totals(k, card.child(title(k, name)), item);
            } else {
                let tool = key == "tools";
                let agent = agents
                    .get(field(item, "executionId"))
                    .map_or_else(|| "Unknown execution".into(), |v| agent_name(v));
                let name = if tool { field(item, "name").into() } else { model(item) };
                card = card.child(title(k, format!("{}   {name}", i + 1))).child(
                    flow()
                        .child(status(k, field(item, "status")))
                        .child(note(k, date(item)))
                        .child(note(k, duration(item)))
                        .child(note(k, agent)),
                );
                if tool {
                    card = card.child(note(k, format!("Output   {} bytes", number(item.get("outputBytes")))));
                    if let Some(error) = item["errorCode"].as_str() {
                        card = card.child(ui.error(error).wrap_anywhere());
                    }
                    if let Some(request) = item["requestId"].as_str() {
                        card = card.child(note(k, format!("Request   {request}")).selectable(true));
                    }
                } else {
                    let cost = &item["cost"];
                    card = card
                        .child(prose(
                            k,
                            format!(
                                "{}   ·   {}   ·   Retries: {}   ·   {}   ·   {}",
                                field(item, "kind"),
                                field(item, "finishReason"),
                                number(item.get("retries")),
                                money(&cost["usd"]),
                                field(cost, "source")
                            ),
                        ))
                        .child(tokens(k, item));
                    if let Some(reason) = cost["reason"].as_str() {
                        card = card.child(note(k, reason));
                    }
                }
                card = card.child(note(k, format!("ID   {}", field(item, "id"))).selectable(true));
            }
            body = body.child(card);
        }
        body
    }
}

fn model(item: &Value) -> String {
    let m = &item["model"];
    if m.is_null() {
        return "Unknown model".into();
    }
    let mut name = format!("{} / {}", field(m, "provider"), field(m, "id"));
    if let Some(effort) = m["effort"].as_str() {
        name.push_str(&format!("  ·  {effort}"));
    }
    name
}

fn agent_name(item: &Value) -> String {
    let kind = field(item, "type");
    match item["role"].as_str() {
        Some(role) if role != kind => format!("{role}  ·  {kind}"),
        _ => kind.into(),
    }
}

fn execution_tree(items: &[Value]) -> Vec<(usize, usize)> {
    let mut children: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        if let Some(parent) = item["parentId"].as_str() {
            children.entry(parent).or_default().push(index);
        }
    }
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    let roots = (0..items.len()).filter(|&i| items[i]["parentId"].is_null());
    for root in roots.chain(0..items.len()) {
        if seen.contains(&root) {
            continue;
        }
        let mut stack = vec![(root, 0)];
        while let Some((index, depth)) = stack.pop() {
            if !seen.insert(index) {
                continue;
            }
            result.push((index, depth));
            if let Some(group) = children.get(field(&items[index], "id")) {
                stack.extend(group.iter().rev().map(|&child| (child, depth + 1)));
            }
        }
    }
    result
}

fn tokens(k: &Kit, row: &Value) -> El {
    let t = &row["tokens"];
    if t.is_null() {
        return note(k, "Token usage unavailable");
    }
    note(
        k,
        format!(
            "{} in   ·   {} out   ·   {} reasoning   ·   {} cache read   ·   {} cache write",
            number(t.get("input")),
            number(t.get("output")),
            number(t.get("reasoning")),
            number(t.get("cacheRead")),
            number(t.get("cacheWrite"))
        ),
    )
}

fn totals(k: &Kit, card: El, item: &Value) -> El {
    let c = &item["cost"];
    card.child(prose(
        k,
        format!(
            "Requests: {}   ·   Retries: {}   ·   {}   ·   {} pricing",
            number(item.get("requests")),
            number(item.get("retries")),
            money(&c["total"]),
            field(c, "coverage")
        ),
    ))
    .child(tokens(k, item))
}

fn metric(k: &Kit, label: &str, value: String) -> El {
    col()
        .w(134.)
        .grow(1.)
        .shrink()
        .gap(5.)
        .padding(14.)
        .radius(10.)
        .fill(k.c.layer_02)
        .child(note(k, label))
        .child(prose(k, value).font(TextStyle::new(20., 600.)).color(k.c.text_strong))
}

fn summary(ui: &Ui, mut body: El, run: &Value) -> El {
    let k = ui.kit;
    let s = &run["summary"];
    let c = &s["cost"];
    let capture = &run["capture"];
    let comp = &s["compactions"];
    let metrics = flow()
        .child(metric(k, "Known cost", money(&c["total"])))
        .child(metric(k, "Requests", number(s.get("requests"))))
        .child(metric(k, "Tool calls", number(s.get("toolCalls"))))
        .child(metric(k, "Compactions", number(comp.get("completed"))));
    let mut cost = ui
        .card()
        .child(
            flow()
                .child(title(k, "Cost & coverage").w(148.))
                .child(note(k, "Pricing"))
                .child(status(k, field(c, "coverage")))
                .child(note(k, "Capture"))
                .child(status(k, if capture["complete"] == true { "complete" } else { "incomplete" })),
        )
        .child(prose(
            k,
            format!(
                "{} reported   ·   {} estimated   ·   Unpriced requests: {}",
                money(&c["reported"]),
                money(&c["estimated"]),
                number(c.get("unpricedRequests"))
            ),
        ))
        .child(note(k, "USD at API rates. Estimates may differ from subscription charges."));
    for gap in rows(&capture["gaps"]) {
        if let Some(reason) = gap.as_str() {
            cost = cost.child(ui.error(reason).wrap_anywhere());
        }
    }
    let usage = ui
        .card()
        .child(title(k, "Tokens"))
        .child(tokens(k, s))
        .child(title(k, "Activity"))
        .child(note(
            k,
            format!(
                "Retries: {}   ·   Failed tools: {}   ·   Subagents: {}   ·   Generations: {}",
                number(s.get("retries")),
                number(s.get("failedToolCalls")),
                number(s.get("subagents")),
                number(s.get("generations"))
            ),
        ))
        .child(title(k, "Compactions"))
        .child(note(
            k,
            format!(
                "{} automatic   ·   {} manual   ·   {} failed",
                number(comp.get("automatic")),
                number(comp.get("manual")),
                number(comp.get("failed"))
            ),
        ));
    body = body.child(metrics).child(cost).child(usage);
    for event in rows(&run["compactions"]) {
        body = body.child(
            flow()
                .child(status(k, field(event, "status")))
                .child(note(k, format!("{}   ·   {}", field(event, "reason"), field(event, "at")))),
        );
    }
    body.child(note(k, format!("Run   {}", field(run, "runId"))).selectable(true))
        .child(note(k, format!("Session   {}", field(run, "sessionId"))).selectable(true))
}
