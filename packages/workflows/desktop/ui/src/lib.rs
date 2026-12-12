mod run;
use office_ui::{Api, Page, Ui, icons};
use rune::{El, Icon, ScrollSpec, TextStyle, col, el, icon, row, text};
use rune_kit_core::{Button, ButtonVariant, Kit, Markdown};
use serde_json::Value;
use std::time::Duration;

pub fn page() -> Box<dyn Page> {
    Box::<Workflows>::default()
}

#[derive(Default)]
struct Workflows {
    id: String,
    run: Option<String>,
    tab: &'static str,
    offset: usize,
    data: Value,
    error: Option<String>,
}

impl Page for Workflows {
    fn title(&self) -> &'static str {
        "Workflows"
    }
    fn icon(&self) -> &'static Icon {
        &icons::BRANCH
    }
    fn refresh(&mut self, api: &mut Api) {
        self.load(api);
    }
    fn poll_after(&self) -> Option<Duration> {
        let running = |v: &Value| v["status"] == "running";
        let active = running(&self.data)
            || rows(&self.data["runs"]).iter().any(running)
            || rows(&self.data["workflows"]).iter().any(|w| running(&w["latest"]));
        active.then(|| Duration::from_secs(4))
    }
    fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut page = col().w_full().h_full().gap(14.);
        if !self.id.is_empty() {
            let detail = self.run.is_some();
            let back = Button::new(if detail { "Run history" } else { "All workflows" })
                .leading_with(|c| icon(&icons::ARROW_LEFT, 16.).color(c))
                .variant(ButtonVariant::GhostMuted)
                .on_press(ui.action(move |s: &mut Self, api| {
                    s.open(api, if detail { s.id.clone() } else { String::new() }, None)
                }))
                .build(k)
                .key("back");
            let header = row().w_full().items_center().gap(10.).child(back).child(
                text(if detail || self.data.is_null() {
                    self.id.clone()
                } else {
                    field(&self.data, "name").into()
                })
                .grow(1.)
                .shrink()
                .truncate_fade()
                .font(TextStyle::new(19., 600.))
                .color(k.c.text_strong),
            );
            page = page.child(header);
        }
        let mut body = col()
            .w_full()
            .grow(1.)
            .shrink()
            .gap(12.)
            .pr(6.)
            .pb(16.)
            .key(format!("content:{}:{}:{}", self.path(), self.tab, self.offset))
            .scroll(ScrollSpec { stick_bottom: false });
        if let Some(error) = &self.error {
            body = body.child(ui.error(error).wrap_anywhere());
        }
        if self.data.is_null() {
            if ui.busy {
                body = body.child(note(k, "Loading…"));
            }
        } else if self.id.is_empty() {
            body = self.catalog(ui, body);
        } else {
            if self.run.is_some() {
                page = page
                    .child(self.tabs(ui, &["Summary", "Models", "Roles", "Execution", "Tools", "Requests"]));
                body = self.run_view(ui, body);
            } else {
                page = page.child(self.tabs(ui, &["History", "README", "Config", "Journal"]));
                body = self.detail(ui, body);
            }
        }
        page.child(body)
    }
}

const PAGE_SIZE: usize = 20;

impl Workflows {
    fn load(&self, api: &mut Api) {
        let path = self.path();
        api.get::<Self>(path.clone(), move |s, result, _| {
            if path != s.path() {
                return;
            }
            match result {
                Ok(data) => {
                    s.data = data;
                    s.error = None;
                }
                Err(error) => s.error = Some(error),
            }
        });
    }
    fn path(&self) -> String {
        match &self.run {
            Some(run) => format!("/{}/runs/{run}", self.id),
            None => format!("/{}", self.id),
        }
    }
    fn open(&mut self, api: &mut Api, id: String, run: Option<String>) {
        self.id = id;
        self.tab = if run.is_some() { "Summary" } else { "History" };
        self.run = run;
        self.offset = 0;
        self.data = Value::Null;
        self.error = None;
        self.refresh(api);
    }
    fn tabs(&self, ui: &Ui, labels: &[&'static str]) -> El {
        let mut bar = flow().gap(4.);
        for &label in labels {
            bar = bar.child(
                Button::new(label)
                    .variant(ButtonVariant::Ghost)
                    .pressed(self.tab == label)
                    .on_press(ui.action(move |s: &mut Self, _| {
                        s.tab = label;
                        s.offset = 0;
                    }))
                    .build(ui.kit)
                    .key(format!("tab:{label}")),
            );
        }
        bar
    }
    fn window(&self, ui: &Ui, mut body: El, count: usize) -> (El, std::ops::Range<usize>) {
        let start = self.offset.min(count.saturating_sub(1) / PAGE_SIZE * PAGE_SIZE);
        let end = (start + PAGE_SIZE).min(count);
        if count > PAGE_SIZE {
            let mut controls = flow().child(note(ui.kit, format!("{}–{end} of {count}", start + 1)));
            for (label, to) in [("Previous", start.saturating_sub(PAGE_SIZE)), ("Next", end)] {
                controls = controls.child(
                    Button::new(label)
                        .disabled(to == start || to >= count)
                        .on_press(ui.action(move |s: &mut Self, _| s.offset = to))
                        .build(ui.kit)
                        .key(label),
                );
            }
            body = body.child(controls);
        }
        (body, start..end)
    }
    fn catalog(&self, ui: &Ui, body: El) -> El {
        let k = ui.kit;
        let list = rows(&self.data["workflows"]);
        if list.is_empty() {
            return body.child(ui.empty("No workflows", "Add a workflow under workflows/ to get started."));
        }
        let (mut body, range) = self.window(ui, body, list.len());
        for item in &list[range] {
            let id = field(item, "id").to_owned();
            let latest = &item["latest"];
            let mut card = link(ui, format!("workflow:{id}"), field(item, "name"))
                .child(title(k, field(item, "name")))
                .child(note(k, format!("{id}   /   {}", approval(item))));
            if let Some(desc) = item["description"].as_str() {
                card = card.child(prose(k, desc));
            }
            let footer = if latest.is_null() { note(k, "No runs yet") } else { run_line(k, latest) };
            body = body.child(
                card.child(footer)
                    .on_press(ui.action(move |s: &mut Self, api| s.open(api, id.clone(), None))),
            );
        }
        body
    }
    fn detail(&self, ui: &Ui, body: El) -> El {
        let k = ui.kit;
        let v = &self.data;
        let mut body = body.child(note(k, format!("{}   /   {}", self.id, approval(v))));
        let doc = match self.tab {
            "Config" => &v["config"],
            "README" => &v["readme"],
            "Journal" => &v["journal"],
            _ => {
                if let Some(desc) = v["description"].as_str() {
                    body = body.child(prose(k, desc));
                }
                let runs = rows(&v["runs"]);
                if runs.is_empty() {
                    return body.child(
                        ui.empty("No recorded runs", "History starts when the workflow skill loads."),
                    );
                }
                let (mut body, range) = self.window(ui, body, runs.len());
                for run in &runs[range] {
                    let id = field(run, "runId").to_owned();
                    body = body.child(
                        link(ui, format!("run:{id}"), &format!("Open run {id}"))
                            .child(run_line(k, run))
                            .child(note(
                                k,
                                format!(
                                    "{}   /   Requests: {}   /   Tools: {}",
                                    id,
                                    number(run.pointer("/summary/requests")),
                                    number(run.pointer("/summary/toolCalls"))
                                ),
                            ))
                            .on_press(ui.action(move |s: &mut Self, api| {
                                s.open(api, s.id.clone(), Some(id.clone()))
                            })),
                    );
                }
                return body;
            }
        };
        if doc.is_null() || doc.as_str().is_some_and(|s| s.trim().is_empty()) {
            return body.child(note(k, format!("No {} for this workflow.", self.tab)));
        }
        let content = if let Some(md) = doc.as_str() {
            Markdown::new(md).build(k)
        } else {
            prose(k, format!("{doc:#}")).font(k.ty.mono).selectable(true)
        };
        body.child(ui.card().child(content))
    }
}

fn approval(v: &Value) -> &'static str {
    if v["approval"] == "allow" { "Workflow pre-approved" } else { "Approval required in OpenCode" }
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("—")
}
fn number(v: Option<&Value>) -> String {
    let Some(n) = v.and_then(Value::as_u64) else { return "—".into() };
    let mut out = n.to_string();
    let mut i = out.len();
    while i > 3 {
        i -= 3;
        out.insert(i, ',');
    }
    out
}
fn money(v: &Value) -> String {
    match v.as_f64() {
        None => "Unpriced".into(),
        Some(x) if x > 0. && x < 0.0001 => "<$0.0001".into(),
        Some(x) => format!("${x:.4}"),
    }
}
fn duration(v: &Value) -> String {
    match v["durationMs"].as_u64() {
        Some(ms) if ms < 1000 => format!("{ms} ms"),
        Some(ms) if ms < 60000 => format!("{:.1} s", ms as f64 / 1000.),
        Some(ms) => format!("{}m {}s", ms / 60000, ms / 1000 % 60),
        None => "—".into(),
    }
}
fn date(v: &Value) -> String {
    let at = field(v, "startedAt");
    if at.ends_with('Z')
        && let Some(d) = at.get(..19)
    {
        format!("{} UTC", d.replace('T', " "))
    } else {
        at.to_owned()
    }
}
fn flow() -> El {
    row().w_full().flex_wrap().items_center().gap(10.)
}
fn prose(k: &Kit, value: impl Into<String>) -> El {
    text(value.into()).w_full().wrap_anywhere().font(k.ty.body).color(k.c.text_base)
}
fn title(k: &Kit, value: impl Into<String>) -> El {
    prose(k, value).font(k.ty.body_medium).color(k.c.text_strong)
}
fn note(k: &Kit, value: impl Into<String>) -> El {
    text(value.into()).shrink().wrap_anywhere().font(k.ty.ui).color(k.c.text_muted)
}
fn status(k: &Kit, value: &str) -> El {
    let tone = match value {
        "completed" | "succeeded" | "complete" => &k.c.success,
        "failed" => &k.c.danger,
        _ => &k.c.warning,
    };
    row()
        .items_center()
        .gap(6.)
        .child(el().w(7.).h(7.).radius(4.).fill(tone.icon))
        .child(text(value.to_owned()).font(k.ty.ui_medium).color(tone.fg))
}
fn link(ui: &Ui, key: String, label: &str) -> El {
    ui.card()
        .key(key)
        .focusable(true)
        .role("button")
        .label(label.to_owned())
        .hover(ui.kit.c.hover)
        .press(ui.kit.c.pressed)
}
fn run_line(k: &Kit, v: &Value) -> El {
    let cost = &v["summary"]["cost"];
    flow()
        .child(status(k, field(v, "status")))
        .child(note(k, date(v)))
        .child(note(k, duration(v)))
        .child(note(k, format!("{} · {} pricing", money(&cost["total"]), field(cost, "coverage"))))
        .child(el().grow(1.))
        .child(icon(&icons::CHEVRON_RIGHT, 16.).color(k.c.icon_muted))
}
