mod catalog;
mod documents;
mod execution;
mod records;
mod shared;
mod summary;

use office_ui::{Api, Page, Ui, icons};
use rune::{El, Icon, ScrollSpec, TextStyle, col, el, icon, row, text};
use rune_kit_core::{Button, ButtonVariant, Kit};
use serde_json::Value;
use shared::*;
use std::{cell::Cell, time::Duration};

pub fn page() -> Box<dyn Page> {
    Box::new(Workflows { filter: "All", ..Default::default() })
}

#[derive(Default)]
struct Workflows {
    id: String,
    run: Option<String>,
    tab: &'static str,
    data: Value,
    directory: Value,
    error: Option<String>,
    selected: Option<String>,
    offset: usize,
    filter: &'static str,
    scope: Option<String>,
    catalog_offset: usize,
    history_offset: usize,
    workflow_name: String,
    focus: Option<String>,
    compact: Cell<bool>,
}

impl Page for Workflows {
    fn title(&self) -> &'static str {
        "Workflows"
    }
    fn icon(&self) -> &'static Icon {
        &icons::BRANCH
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn refresh(&mut self, api: &mut Api) {
        let path = self.path();
        api.get::<Self>(path.clone(), move |s, result, _| {
            if path != s.path() {
                return;
            }
            let arriving = s.data.is_null() && s.error.is_none();
            match result {
                Ok(data) => {
                    if s.id.is_empty() {
                        s.directory = data.clone();
                    } else if s.run.is_none() {
                        s.workflow_name = field(&data, "name").to_owned();
                        if let Some(item) = s.directory["workflows"]
                            .as_array_mut()
                            .and_then(|items| items.iter_mut().find(|w| w["id"] == s.id))
                        {
                            for key in ["name", "description", "approval"] {
                                item[key] = data[key].clone();
                            }
                            item["latest"] = data["runs"][0].clone();
                        }
                    }
                    s.data = data;
                    s.error = None;
                    if (arriving || s.run.is_some())
                        && let Some(index) = s.selected.as_deref().and_then(|id| s.position(id))
                    {
                        s.offset = index / PAGE_SIZE * PAGE_SIZE;
                    }
                    if arriving {
                        s.focus = s
                            .selected
                            .as_deref()
                            .and_then(|id| s.row_key(id))
                            .or_else(|| (!s.id.is_empty()).then(|| "workflow-heading".into()))
                            .or_else(|| s.selected.as_ref().map(|_| format!("filter:{}", s.filter)));
                    }
                }
                Err(error) => {
                    s.error = Some(error);
                    if arriving && !s.id.is_empty() {
                        s.focus = Some("back".into());
                    }
                }
            }
        });
    }
    fn poll_after(&self) -> Option<Duration> {
        let running = |v: &Value| v["status"] == "running";
        let active = running(&self.data)
            || rows(&self.data["runs"]).iter().any(running)
            || rows(&self.data["workflows"]).iter().any(|w| running(&w["latest"]));
        active.then(|| Duration::from_secs(4))
    }
    fn view(&self, ui: &Ui) -> El {
        let wide = ui.width >= 960.;
        self.compact.set(!wide);
        let workflow = !self.id.is_empty() && self.run.is_none();
        let rail = workflow && wide;
        let mut page = col().key("workflow-page").grow(1.).shrink().h_full().gap(14.);
        if (workflow && !rail) || (self.run.is_some() && self.data.is_null()) {
            page = page.child(row().key("workflow-back").child(self.back(ui)));
        }
        if let Some(error) = &self.error {
            let mut message = col().w_full().gap(6.).child(ui.error(error).wrap_anywhere());
            if !self.data.is_null() {
                message = message.child(note(ui.kit, "Showing previously loaded data."));
            }
            page = page
                .child(message.max_h(140.).key("workflow-error").scroll(ScrollSpec { stick_bottom: false }));
        }
        if self.data.is_null() {
            if self.error.is_none() {
                let loading = if self.id.is_empty() {
                    "Loading workflows…"
                } else if workflow {
                    "Loading workflow…"
                } else {
                    "Loading run…"
                };
                page = page.child(note(ui.kit, loading).key("workflow-loading"));
            }
        } else if self.id.is_empty() {
            page = page.child(self.catalog(ui));
        } else if workflow {
            page = page
                .child(self.workflow_header(ui).key("workflow-header"))
                .child(self.tabs(ui, &["History", "README", "Config", "Journal"]).key("workflow-tabs"))
                .child(if self.tab == "History" { self.history(ui) } else { self.document(ui) });
        } else {
            page = page
                .child(self.run_header(ui).key("run-header"))
                .child(
                    self.tabs(ui, &["Summary", "Models", "Roles", "Execution", "Tools", "Requests"])
                        .key("workflow-tabs"),
                )
                .child(match self.tab {
                    "Models" | "Roles" => self.breakdown(ui),
                    "Execution" => self.execution(ui),
                    "Tools" | "Requests" => self.records(ui),
                    _ => self.summary(ui),
                });
        }
        let mut layout = row().w_full().h_full().gap(28.);
        if rail {
            layout = layout.child(self.directory_rail(ui));
        }
        layout.child(page)
    }
}

const PAGE_SIZE: usize = 20;

impl Workflows {
    fn path(&self) -> String {
        match &self.run {
            Some(run) => format!("/{}/runs/{run}", self.id),
            None => format!("/{}", self.id),
        }
    }

    fn open(&mut self, api: &mut Api, id: String, run: Option<String>) {
        if self.id.is_empty() {
            self.catalog_offset = self.offset;
        } else if run.is_some() {
            self.history_offset = self.offset;
        }
        (self.tab, self.selected, self.offset) = if id.is_empty() {
            ("", Some(self.id.clone()), self.catalog_offset)
        } else if run.is_some() {
            ("Summary", None, 0)
        } else if self.run.is_some() && self.id == id {
            ("History", self.run.take(), self.history_offset)
        } else {
            ("History", None, 0)
        };
        self.id = id;
        self.run = run;
        self.scope = None;
        self.focus = None;
        self.data = Value::Null;
        self.error = None;
        self.refresh(api);
    }

    fn position(&self, id: &str) -> Option<usize> {
        let v = &self.data;
        match self.tab {
            "" => rows(&v["workflows"])
                .iter()
                .filter(|w| catalog::matches_filter(w, self.filter))
                .position(|w| w["id"] == id),
            "History" => rows(&v["runs"]).iter().position(|r| r["runId"] == id),
            "Execution" => {
                let items = rows(&v["executions"]);
                execution::execution_tree(items).iter().position(|&(i, _)| items[i]["id"] == id)
            }
            "Tools" | "Requests" => {
                let key = if self.tab == "Tools" { "tools" } else { "requests" };
                rows(&v[key])
                    .iter()
                    .filter(|r| self.scope.as_ref().is_none_or(|scope| r["executionId"] == scope.as_str()))
                    .position(|r| r["id"] == id)
            }
            "Models" | "Roles" => {
                let (array, field) =
                    if self.tab == "Models" { ("byModel", "model") } else { ("byRole", "role") };
                rows(&v[array])
                    .iter()
                    .position(|item| serde_json::to_string(&item[field]).unwrap_or_default() == id)
            }
            _ => None,
        }
    }

    fn row_key(&self, id: &str) -> Option<String> {
        let index = self.position(id)?;
        Some(match self.tab {
            "" => format!("workflow:{id}"),
            "History" => format!("run:{id}"),
            "Execution" => format!("execution:{id}"),
            "Tools" => format!("tool:{id}"),
            "Requests" => format!("request:{id}"),
            "Models" => format!("model:{index}"),
            "Roles" => format!("role:{index}"),
            _ => return None,
        })
    }

    fn show(&mut self, tab: &'static str, selected: Option<String>, scope: Option<String>) {
        self.tab = tab;
        self.scope = scope;
        self.offset =
            selected.as_deref().and_then(|id| self.position(id)).unwrap_or(0) / PAGE_SIZE * PAGE_SIZE;
        self.selected = None;
        self.select(selected);
    }

    fn select(&mut self, id: Option<String>) {
        self.focus = if id.is_some() && self.compact.get() {
            Some("inspector:back".into())
        } else {
            id.as_ref().or(self.selected.as_ref()).and_then(|id| self.row_key(id))
        }
        .or_else(|| self.scope.as_ref().map(|_| "clear-scope".into()))
        .or_else(|| Some(format!("tab:{}", self.tab)));
        self.selected = id;
    }

    fn back(&self, ui: &Ui) -> El {
        let detail = self.run.is_some();
        Button::new(if detail { "Run history" } else { "All workflows" })
            .leading_with(|c| icon(&icons::ARROW_LEFT, 16.).color(c))
            .variant(ButtonVariant::GhostMuted)
            .on_press(ui.action(move |s: &mut Self, api| {
                s.open(api, if detail { s.id.clone() } else { String::new() }, None)
            }))
            .build(ui.kit)
            .key("back")
    }

    fn heading(&self, k: &Kit) -> El {
        text(self.workflow_name.clone())
            .font(TextStyle::new(25., 600.))
            .color(k.c.text_strong)
            .truncate_fade()
            .shrink()
            .key("workflow-heading")
            .role("heading")
            .focusable(true)
            .focus_ring(2., 1., k.c.border_focus)
    }

    fn workflow_header(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut header = col().w_full().gap(10.).child(
            row()
                .w_full()
                .items_center()
                .gap(12.)
                .child(self.heading(k).grow(1.))
                .child(note(k, self.id.clone()).font(k.ty.mono).selectable(true)),
        );
        if let Some(description) = self.data["description"].as_str().filter(|d| !d.trim().is_empty()) {
            header = header.child(
                col()
                    .w_full()
                    .max_h(68.)
                    .key(format!("description:{}", self.id))
                    .scroll(ScrollSpec { stick_bottom: false })
                    .child(prose(k, description).selectable(true)),
            );
        }
        header.child(note(k, format!("Current policy: {}", approval(&self.data))))
    }

    fn run_header(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let v = &self.data;
        let summary = &v["summary"];
        let mut line = flow().gap(14.).child(self.back(ui));
        let short: String = field(v, "runId").chars().take(8).collect();
        line = line.child(self.heading(k)).child(status(k, field(v, "status")));
        let stamp = note(k, format!("{}   /   {short}", date(v))).font(k.ty.mono);
        let mut header = col().w_full().gap(8.);
        if ui.width >= 960. {
            header = header.child(line.child(el().grow(1.)).child(stamp));
        } else {
            header = header.child(line).child(stamp);
        }
        let elapsed = if v["status"] == "running" && v["durationMs"].is_null() {
            "In progress".to_owned()
        } else {
            duration(v)
        };
        let mut facts = flow().child(text(elapsed).font(k.ty.body).color(k.c.text_base));
        for (field, noun) in [("subagents", "subagent"), ("requests", "request"), ("toolCalls", "tool call")]
        {
            let count = &summary[field];
            let plural = if count.as_u64() == Some(1) { "" } else { "s" };
            facts = facts.child(
                text(format!("·   {} {noun}{plural}", number(Some(count))))
                    .font(k.ty.body)
                    .color(k.c.text_base),
            );
        }
        header.child(facts)
    }

    fn tabs(&self, ui: &Ui, labels: &[&'static str]) -> El {
        let k = ui.kit;
        let mut bar = flow().gap(4.);
        for &label in labels {
            let caption = match label {
                "Tools" => format!("Tools  {}", rows(&self.data["tools"]).len()),
                "Requests" => format!("Requests  {}", rows(&self.data["requests"]).len()),
                _ => label.into(),
            };
            let active = self.tab == label;
            let button = Button::new(caption)
                .variant(ButtonVariant::Ghost)
                .pressed(active)
                .on_press(ui.action(move |s: &mut Self, _| s.show(label, None, None)))
                .build(k)
                .key(format!("tab:{label}"));
            bar = bar.child(col().gap(4.).child(button).child(el().w_full().h(2.).fill(if active {
                k.c.text_accent
            } else {
                k.c.bg_base
            })));
        }
        let trailing = if self.run.is_some() {
            let c = &self.data["summary"]["cost"];
            let total = cost(c);
            if c["estimated"].as_f64().is_some_and(|v| v > 0.) {
                if c["reported"].as_f64().is_some_and(|v| v > 0.) {
                    format!("{total} incl. estimates")
                } else {
                    format!("{total} estimated")
                }
            } else {
                total
            }
        } else {
            let count = rows(&self.data["runs"]).len();
            format!("{count} {}", if count == 1 { "run" } else { "runs" })
        };
        col()
            .w_full()
            .child(bar.child(el().grow(1.)).child(note(k, trailing).font(k.ty.ui_medium)))
            .child(el().w_full().h(1.).fill(k.c.border_muted))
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
                        .on_press(ui.action(move |s: &mut Self, _| {
                            s.offset = to;
                            s.selected = None;
                            s.focus = Some(if to + PAGE_SIZE >= count { "Previous" } else { "Next" }.into());
                        }))
                        .build(ui.kit)
                        .key(label),
                );
            }
            body = body.child(controls);
        }
        (body, start..end)
    }
}

fn scroll(key: impl Into<String>) -> El {
    col()
        .w_full()
        .grow(1.)
        .shrink()
        .gap(12.)
        .pr(6.)
        .pb(16.)
        .key(key.into())
        .scroll(ScrollSpec { stick_bottom: false })
}

fn link(ui: &Ui, key: String, label: &str) -> El {
    col()
        .w_full()
        .key(key)
        .focusable(true)
        .role("button")
        .label(label.to_owned())
        .focus_ring(2., -2., ui.kit.c.border_focus)
        .hover(ui.kit.c.hover)
        .press(ui.kit.c.pressed)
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
    if value == "No runs" || value == "—" {
        return note(k, value);
    }
    let tone = match value {
        "completed" | "succeeded" | "complete" => &k.c.success,
        "failed" => &k.c.danger,
        "running" => &k.c.info,
        _ => &k.c.warning,
    };
    let mut label = value.to_owned();
    if let Some(first) = label.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    row()
        .items_center()
        .gap(6.)
        .child(el().w(7.).h(7.).radius(4.).fill(tone.icon))
        .child(text(label).font(k.ty.ui_medium).color(tone.fg))
}
