use super::*;
use rune::{Shape, canvas_with};
use std::collections::{HashMap, HashSet};

impl Workflows {
    pub(super) fn execution(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let run = &self.data;
        let items = rows(&run["executions"]);
        let tree = execution_tree(items);
        let wide = ui.width >= 960.;
        let selected = self.selected.as_deref();
        let mut requests: HashMap<&str, Vec<&Value>> = HashMap::new();
        for request in rows(&run["requests"]) {
            requests.entry(field(request, "executionId")).or_default().push(request);
        }
        let detail = |id: &str| match items.iter().find(|item| field(item, "id") == id) {
            Some(item) => inspector(ui, item, requests.get(id).map_or(&[], Vec::as_slice)),
            None => {
                ui.card().child(title(k, "Execution no longer available")).child(fact(k, "Execution ID", id))
            }
        };
        if !wide && let Some(id) = selected {
            return scroll(format!("execution-detail:{id}"))
                .child(drill(ui, "All executions"))
                .child(detail(id));
        }
        let body = scroll(format!("executions:{}:{}", field(run, "runId"), self.offset));
        let (mut body, range) = self.window(ui, body, tree.len());
        let scale = Scale::new(run).filter(|_| ui.width >= 600.);
        let events = rows(&run["compactions"]);
        if items.is_empty() {
            body = body.child(note(k, "No executions recorded."));
        } else if let Some(scale) = scale {
            body = body.child(header(k, scale, wide));
        }
        let mut chart = col().w_full();
        let long_page = range.len() > 6;
        let mut inline_detail = false;
        for i in range {
            let (index, depth) = tree[i];
            let item = &items[index];
            let id = field(item, "id").to_owned();
            let observed = requests.get(id.as_str()).map_or(&[][..], Vec::as_slice);
            let name = agent_name(item);
            let model = observed_model(observed);
            let state = field(item, "status");
            let elapsed = duration(item);
            let count = number(item.get("requests"));
            let price = cost(&item["cost"]);
            let label = format!("{name}, {model}, {state}, {elapsed}, {count} requests, {price}");
            let mut line = row().w_full().items_center();
            if depth > 0 {
                let continues =
                    tree[i + 1..].iter().find(|(_, d)| *d <= depth).is_some_and(|(_, d)| *d == depth);
                line = line.child(elbow(k, depth, continues));
            }
            line = line.child(
                col()
                    .grow(1.)
                    .shrink()
                    .child(text(name).font(k.ty.body_medium).color(k.c.text_strong).truncate_fade())
                    .child(text(model).font(k.ty.ui).color(k.c.text_muted).truncate_fade()),
            );
            if let Some(scale) = scale {
                line = row()
                    .w_full()
                    .items_center()
                    .gap(12.)
                    .child(line.w(AGENT))
                    .child(lane(k, scale, item, observed, events))
                    .child(cell(k, elapsed, 82., false));
                if wide {
                    line = line.child(cell(k, count, 74., false)).child(cell(k, price, 114., false));
                }
            } else {
                line = line.child(note(k, elapsed));
            }
            let active = selected == Some(id.as_str());
            let mut button = record(ui, format!("execution:{id}"), &label, active)
                .on_press(ui.action(move |s: &mut Self, _| s.select(Some(id.clone()))))
                .py(0.)
                .child(line.min_h(57.));
            if scale.is_none() || state != "completed" {
                button = button.pb(8.).child(flow().child(status(k, state)).child(note(k, date(item))));
            }
            chart = chart.child(button);
            if active && long_page {
                chart = chart.child(inspector(ui, item, observed));
                inline_detail = true;
            }
        }
        body = body.child(chart);
        if scale.is_some() && !items.is_empty() {
            body = body.child(note(k, "Ticks mark request starts. Agents can run in parallel."));
        }
        for event in events {
            let at = field(event, "at");
            let time = scale.and_then(|s| s.offset(at)).map_or_else(|| at.to_owned(), seconds);
            let label =
                format!("{time}   {} compaction · {}", field(event, "reason"), field(event, "status"));
            let mut line = flow();
            if scale.is_some() {
                let color = k.c.warning.icon;
                line = line.child(
                    canvas_with(move |_, _| Shape::new().fill(diamond(7., 7., 7.), color)).w(14.).h(14.),
                );
            }
            body = body.child(line.child(note(k, label).color(k.c.text_base)));
        }
        if inline_detail {
            body
        } else if let Some(id) = selected {
            body.child(detail(id))
        } else if !items.is_empty() {
            body.child(note(k, "Select an execution to inspect its requests and tool calls."))
        } else {
            body
        }
    }
}

fn observed_model(requests: &[&Value]) -> String {
    let Some(first) = requests.first() else { return "Unknown model".into() };
    if requests.iter().any(|r| r["model"] != first["model"]) {
        "Multiple models".into()
    } else {
        model(first)
    }
}

fn inspector(ui: &Ui, item: &Value, requests: &[&Value]) -> El {
    let k = ui.kit;
    let id = field(item, "id");
    let mut card = ui.card().child(
        flow()
            .justify_between()
            .child(
                text(agent_name(item))
                    .font(k.ty.body_medium)
                    .color(k.c.text_strong)
                    .shrink()
                    .wrap_anywhere()
                    .selectable(true),
            )
            .child(status(k, field(item, "status"))),
    );
    if let Some(task) = item["task"].as_str() {
        card = card.child(prose(k, task).selectable(true));
    }
    let stats = format!(
        "{}   ·   {} requests   ·   {} retries   ·   {}",
        duration(item),
        number(item.get("requests")),
        number(item.get("retries")),
        cost(&item["cost"])
    );
    card = card
        .child(
            flow()
                .child(note(k, stats))
                .child(jump(ui, "inspect-requests", "Inspect requests", "Requests", None, Some(id.into())))
                .child(jump(ui, "inspect-tools", "Inspect tool calls", "Tools", None, Some(id.into()))),
        )
        .child(fact(k, "Execution ID", id));
    let tokens = &item["tokens"];
    if ui.width >= 700. && tokens.is_object() {
        let mut usage = flow().justify_between();
        for (key, label) in [
            ("input", "input"),
            ("output", "output"),
            ("reasoning", "reasoning"),
            ("cacheRead", "cache read"),
            ("cacheWrite", "cache write"),
        ] {
            usage = usage.child(note(k, format!("{} {label}", number(tokens.get(key)))).color(k.c.text_base));
        }
        card = card.child(el().w_full().h(1.).fill(k.c.border_muted)).child(usage);
    } else {
        card = card.child(token_rows(k, tokens));
    }
    if let Some(parent) = item["parentId"].as_str() {
        card = card.child(fact(k, "Parent ID", parent)).child(jump(
            ui,
            "inspect-parent",
            "Parent execution",
            "Execution",
            Some(parent.into()),
            None,
        ));
    }
    for (key, label) in [("parentToolCallId", "Parent tool call"), ("sessionId", "Session ID")] {
        if let Some(value) = item[key].as_str() {
            card = card.child(fact(k, label, value));
        }
    }
    card.child(fact(k, "Started", field(item, "startedAt")))
        .child(fact(k, "Finished", field(item, "finishedAt")))
        .child(fact(k, "Model", observed_model(requests)))
        .child(cost_rows(k, &item["cost"]))
}

const AGENT: f32 = 206.;

fn cell(k: &Kit, value: impl Into<String>, width: f32, heading: bool) -> El {
    let color = if heading { k.c.text_muted } else { k.c.text_base };
    row().w(width).justify_end().child(text(value.into()).font(k.ty.ui).color(color).shrink().wrap_anywhere())
}

fn header(k: &Kit, scale: Scale, wide: bool) -> El {
    let mut axis = row().grow(1.).shrink().justify_between();
    let divisions = if scale.ms < 4 {
        1
    } else if scale.ms > 600_000 || scale.ms % 1000 != 0 {
        2
    } else {
        4
    };
    for i in 0..=divisions {
        axis = axis.child(note(k, seconds((scale.ms as f64 * i as f64 / divisions as f64).round() as i64)));
    }
    let mut line = row()
        .w_full()
        .px(11.)
        .gap(12.)
        .items_center()
        .child(note(k, "Agent / Model").w(AGENT))
        .child(axis)
        .child(cell(k, "Elapsed", 82., true));
    if wide {
        line = line.child(cell(k, "Requests", 74., true)).child(cell(k, "Cost", 114., true));
    }
    line
}

fn elbow(k: &Kit, depth: usize, continues: bool) -> El {
    let color = k.c.icon_muted;
    canvas_with(move |[w, h], _| {
        let x = w - 18.;
        let mut shape =
            Shape::new().stroke([[x, 0.], [x, h / 2. - 4.], [x + 3., h / 2.], [w - 6., h / 2.]], 1.5, color);
        if continues {
            shape = shape.rect([x - 0.75, h / 2. - 4., 1.5, h / 2. + 4.], color);
        }
        shape
    })
    .w(depth.min(5) as f32 * 18. + 8.)
    .h(57.)
}

fn diamond(x: f32, y: f32, r: f32) -> [[f32; 2]; 4] {
    [[x - r, y], [x, y - r], [x + r, y], [x, y + r]]
}

fn lane(k: &Kit, scale: Scale, item: &Value, requests: &[&Value], events: &[Value]) -> El {
    let start = scale.position(field(item, "startedAt"));
    let end = scale.position(field(item, "finishedAt"));
    let ticks: Vec<_> = requests.iter().filter_map(|r| scale.position(field(r, "startedAt"))).collect();
    let marks: Vec<_> = events
        .iter()
        .filter(|event| event["executionId"] == item["id"])
        .filter_map(|event| scale.position(field(event, "at")))
        .collect();
    let grid = k.c.border_muted;
    let fill = if item["type"] == "coordinator" { k.c.icon_accent } else { k.c.info.icon };
    let ink = k.c.bg_base;
    let event = k.c.warning.icon;
    canvas_with(move |[w, h], _| {
        let mut shape = Shape::new();
        for i in 0..=4 {
            shape = shape.rect([(w - 1.) * i as f32 / 4., 0., 1., h], grid);
        }
        let y = h / 2.;
        if let Some((a, b)) = start.zip(end).filter(|(a, b)| b >= a) {
            shape = shape.rounded_rect([a * w, y - 11., ((b - a) * w).max(1.), 22.], 4., fill);
        }
        for &t in &ticks {
            let (x, color) = match start.zip(end) {
                Some((a, b)) if a <= t && t <= b && (b - a) * w >= 8. => {
                    ((t * w).clamp(a * w + 4., b * w - 4.), ink)
                }
                _ => (t * w, fill),
            };
            shape = shape.rect([(x - 1.).clamp(0., (w - 2.).max(0.)), y - 6., 2., 12.], color);
        }
        for &t in &marks {
            shape = shape.fill(diamond(t * w, y, 12.), ink).fill(diamond(t * w, y, 10.), event);
        }
        shape
    })
    .grow(1.)
    .shrink()
    .h(57.)
}

#[derive(Clone, Copy)]
struct Scale {
    start: i64,
    ms: i64,
}

impl Scale {
    fn new(run: &Value) -> Option<Self> {
        let start = timestamp(field(run, "startedAt"))?;
        let ms = run["durationMs"].as_i64()?;
        (ms > 0).then_some(Self { start, ms })
    }

    fn offset(self, at: &str) -> Option<i64> {
        Some(timestamp(at)? - self.start)
    }

    fn position(self, at: &str) -> Option<f32> {
        Some((self.offset(at)? as f64 / self.ms as f64).clamp(0., 1.) as f32)
    }
}

fn seconds(ms: i64) -> String {
    if ms % 1000 == 0 {
        format!("{}s", ms / 1000)
    } else if ms.abs() < 1000 {
        format!("{ms}ms")
    } else {
        format!("{}s", ms as f64 / 1000.)
    }
}

// Workflow timestamps come from Date.toISOString(). Use a civil day count so lanes span midnight.
fn timestamp(at: &str) -> Option<i64> {
    let n = |i, j| at.get(i..j)?.parse::<i64>().ok();
    let year = n(0, 4)?;
    let month = n(5, 7)?;
    let day = n(8, 10)?;
    let y = year - i64::from(month <= 2);
    let m = if month <= 2 { month + 9 } else { month - 3 };
    let days = y * 365 + y / 4 - y / 100 + y / 400 + (153 * m + 2) / 5 + day;
    let time = (days * 24 + n(11, 13)?) * 3600 + n(14, 16)? * 60 + n(17, 19)?;
    let tail = at.get(19..)?;
    let (fraction, zone) = tail.split_at(tail.find(['Z', 'z', '+', '-'])?);
    let mut ms = 0;
    if !fraction.is_empty() {
        for (digit, weight) in fraction.strip_prefix('.')?.chars().zip([100, 10, 1]) {
            ms += i64::from(digit.to_digit(10)?) * weight;
        }
    }
    let offset = match zone {
        "Z" | "z" => 0,
        _ => {
            let hours = zone.get(1..3)?.parse::<i64>().ok()?;
            let minutes = zone.get(4..6)?.parse::<i64>().ok()?;
            (hours * 60 + minutes) * if zone.starts_with('-') { -60 } else { 60 }
        }
    };
    Some((time - offset) * 1000 + ms)
}

pub(super) fn execution_tree(items: &[Value]) -> Vec<(usize, usize)> {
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
