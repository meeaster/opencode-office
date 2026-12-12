mod activity;
mod score;

use office_ui::{Api, Page, Ui, icons};
use rune::{El, Icon, ScrollSpec, Shape, TextStyle, canvas_with, col, el, row, text};
use rune_kit_core::Kit;
use serde_json::Value;

pub fn page() -> Box<dyn Page> {
    Box::new(Cron::default())
}

#[derive(Clone)]
enum Screen {
    Checks,
    Compare(u64),
    Job(String, Option<String>),
}

fn inspect(job: &Value) -> Screen {
    Screen::Job(
        field(job, "id").into(),
        job["record"]["invocation"].as_str().map(str::to_owned),
    )
}

#[derive(Default)]
struct Cron {
    data: Value,
    error: Option<(&'static str, &'static str)>,
    focus: Option<String>,
    stack: Vec<(Screen, String)>,
    offset: usize,
}

impl Page for Cron {
    fn title(&self) -> &'static str {
        "Cron"
    }
    fn icon(&self) -> &'static Icon {
        &icons::OUTLINE_ROTATE_CLOCKWISE
    }
    fn live(&self) -> bool {
        true
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn refresh(&mut self, api: &mut Api) {
        api.get("/score", |s: &mut Self, result, _| match result {
            Ok(data) => {
                if s.data["date"] != data["date"] {
                    s.stack.clear();
                    s.offset = 0;
                }
                s.data = data;
                s.error = None;
            }
            Err(e) => {
                s.error = Some(if e.starts_with("HTTP 422:") {
                    (
                        "Schedule unavailable",
                        "Run office plan, then Refresh.",
                    )
                } else {
                    (
                        "Office connection lost",
                        "Host status is unknown. Use Refresh to reconnect.",
                    )
                })
            }
        });
    }
    fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut page = col().w_full().h_full().gap(14.);
        if let Some((heading, detail)) = self.error {
            if self.data.is_null() {
                return page
                    .child(title(k, "Office schedule"))
                    .child(block(k, heading).child(note(k, detail)));
            }
            page = page.child(
                col()
                    .key("cron:stale")
                    .w_full()
                    .gap(4.)
                    .child(
                        strong(
                            k,
                            format!(
                                "{heading} · Stale data from {} at {} UTC",
                                field(&self.data, "date"),
                                field(&self.data, "asOf")
                            ),
                        )
                        .color(k.c.warning.fg),
                    )
                    .child(note(k, detail)),
            );
        }
        if self.data.is_null() {
            return page.child(note(k, "Loading schedule…"));
        }
        page = page.child(note(k, field(&self.data, "source")));
        let jobs = rows(&self.data["jobs"]);
        let screen = self.stack.last().map(|(screen, _)| screen);
        let mut body = col().w_full().gap(16.);
        let key = match screen {
            None => {
                page = page.child(
                    line()
                        .key("cron:header")
                        .child(title(k, field(&self.data, "title")).grow(1.).shrink())
                        .child(note(k, "UTC"))
                        .child(ui.button("cron:checks", "Timer checks", open(ui, Screen::Checks, "cron:checks"))),
                );
                body = body.child(self.day(ui, jobs));
                format!("day:{}", self.offset)
            }
            Some(which) => {
                let label = match self.stack.first() {
                    Some((Screen::Compare(_), _)) if self.stack.len() > 1 => "Back to service activity",
                    Some((Screen::Checks, _)) if self.stack.len() > 1 => "Back to timer checks",
                    _ => "Back to day schedule",
                };
                page = page.child(
                    line()
                        .key("cron:nav")
                        .justify_between()
                        .child(ui.button(
                            "cron:back",
                            label,
                            ui.action(|s: &mut Self, _| s.focus = s.stack.pop().map(|(_, key)| key)),
                        ))
                        .child(note(k, format!("{} · UTC", field(&self.data, "date")))),
                );
                match which {
                    Screen::Checks => {
                        body = body.child(self.checks(ui, jobs));
                        "checks".into()
                    }
                    Screen::Compare(at) => {
                        body = body.child(activity::compare(ui, jobs, *at));
                        format!("compare:{at}")
                    }
                    Screen::Job(id, selected) => {
                        body = body.child(match jobs.iter().find(|j| &j["id"] == id) {
                            Some(job) => detail(ui, job, selected.as_deref()),
                            None => note(k, format!("{id} no longer applies.")),
                        });
                        format!("detail:{id}")
                    }
                }
            }
        };
        page.child(
            body.key(format!("cron:{key}"))
                .grow(1.)
                .shrink()
                .scroll(ScrollSpec { stick_bottom: false }),
        )
        .child(
            line()
                .key("cron:summary")
                .justify_between()
                .child(note(k, format!("{} effective jobs · Office cron", jobs.len())))
                .child(note(k, format!("Snapshot at {} UTC", field(&self.data, "asOf")))),
        )
    }
}

fn field<'a>(v: &'a Value, name: &str) -> &'a str {
    v[name].as_str().unwrap_or("Unknown")
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn note(k: &Kit, value: impl Into<String>) -> El {
    text(value.into())
        .font(k.ty.ui)
        .color(k.c.text_muted)
        .shrink()
        .wrap_anywhere()
}
fn strong(k: &Kit, value: impl Into<String>) -> El {
    text(value.into())
        .font(k.ty.body_medium)
        .color(k.c.text_strong)
        .shrink()
        .wrap_anywhere()
}
fn title(k: &Kit, value: impl Into<String>) -> El {
    strong(k, value).font(TextStyle::new(20., 600.)).role("heading")
}
fn line() -> El {
    row().w_full().items_center().gap(12.)
}
fn fact(k: &Kit, name: &str, value: impl Into<String>) -> El {
    line().justify_between().child(note(k, name)).child(
        text(value.into())
            .font(k.ty.mono)
            .color(k.c.text_base)
            .shrink()
            .wrap_anywhere()
            .selectable(true),
    )
}
fn block(k: &Kit, name: &str) -> El {
    col()
        .grow(1.)
        .shrink()
        .gap(12.)
        .py(16.)
        .border_sides([1., 0., 0., 0.], k.c.border_muted)
        .child(strong(k, name))
}
fn open(ui: &Ui, target: Screen, key: &str) -> rune::TxHandler {
    let key = key.to_owned();
    ui.action(move |s: &mut Cron, _| {
        s.stack.push((target.clone(), key.clone()));
        s.focus = Some("cron:back".into());
    })
}
fn target(ui: &Ui, key: &str, label: &str, screen: Screen) -> El {
    let c = &ui.kit.c;
    row()
        .w_full()
        .items_center()
        .key(key.to_owned())
        .role("button")
        .label(label.to_owned())
        .focusable(true)
        .focus_ring(2., -2., c.border_focus)
        .hover(c.hover)
        .press(c.pressed)
        .on_press(open(ui, screen, key))
}
fn name(job: &Value) -> String {
    let id = field(job, "id");
    let short = id.strip_prefix("package.").unwrap_or(id);
    let base = short
        .strip_suffix(".update")
        .or_else(|| short.strip_suffix(".upgrade"))
        .unwrap_or(short);
    match base {
        "opencode" => "OpenCode".into(),
        "office.upgrade-tools" => "Office tools".into(),
        _ => {
            let mut label = base.replace(['.', '-'], " ");
            if let Some(first) = label.get_mut(0..1) {
                first.make_ascii_uppercase();
            }
            label
        }
    }
}
fn named(k: &Kit, job: &Value) -> El {
    let id = field(job, "id");
    col()
        .gap(2.)
        .child(strong(k, name(job)).truncate_fade())
        .child(note(k, id.strip_prefix("package.").unwrap_or(id)).truncate_fade())
}
fn yes(v: &Value) -> &'static str {
    match v.as_bool() {
        Some(true) => "Yes",
        Some(false) => "No",
        None => "Unknown",
    }
}
fn check_label(k: &Kit, job: &Value) -> El {
    let status = field(&job["check"], "status");
    strong(k, status).color(match status {
        "Matches" => k.c.success.fg,
        "Unknown" => k.c.text_muted,
        _ => k.c.warning.fg,
    })
}
fn calendar(v: &Value) -> String {
    let Some(raw) = v.as_str() else {
        return "Unknown".into();
    };
    if let Some(t) = raw
        .strip_prefix("*-*-* ")
        .and_then(|s| s.strip_suffix(":00 UTC"))
        .filter(|s| s.len() == 5 && !s.contains('*'))
    {
        format!("{t} daily")
    } else {
        raw.into()
    }
}
impl Cron {
    fn checks(&self, ui: &Ui, jobs: &[Value]) -> El {
        let k = ui.kit;
        let mut view = col()
            .w_full()
            .gap(12.)
            .child(title(k, "Timer checks"))
            .child(note(k, "Timer health does not indicate service success."));
        if jobs.is_empty() {
            view = view.child(strong(k, "No jobs apply"));
        }
        for job in jobs {
            let id = field(job, "id");
            let c = &job["check"];
            let source = if job["override"] == true {
                "Office override"
            } else {
                "Effective"
            };
            let label = format!(
                "{id}: {source} {}, installed {}, {}",
                calendar(&job["calendar"]),
                calendar(&c["installed"]),
                field(c, "status")
            );
            let mut item = target(ui, &format!("check:{id}"), &label, inspect(job))
                .py(12.)
                .gap(12.)
                .border_sides([0., 0., 1., 0.], k.c.border_muted)
                .child(named(k, job).grow(1.).shrink());
            if ui.width >= 670. {
                item = item
                    .child(
                        col()
                            .w(150.)
                            .child(note(k, source))
                            .child(strong(k, calendar(&job["calendar"]))),
                    )
                    .child(
                        col()
                            .w(150.)
                            .child(note(k, "Installed"))
                            .child(strong(k, calendar(&c["installed"]))),
                    );
            } else if job["override"] == true {
                item = item.child(note(k, "Override").color(k.c.text_accent));
            }
            view = view.child(item.child(check_label(k, job).w(150.)));
        }
        if let Some(job) = jobs
            .iter()
            .find(|j| j["override"] == true && j["check"]["status"] == "Schedule differs")
        {
            let key = "cron:override";
            view = view.child(
                line()
                    .flex_wrap()
                    .padding(16.)
                    .radius(10.)
                    .fill(k.c.layer_01)
                    .child(
                        col()
                            .grow(1.)
                            .shrink()
                            .gap(4.)
                            .child(strong(k, format!("{} has an override", name(job))))
                            .child(note(k, "The installed timer differs from the office schedule.")),
                    )
                    .child(ui.button(key, "See override", open(ui, inspect(job), key))),
            );
        }
        if self.data["unwanted"].is_null() {
            view = view.child(note(k, "Unit files unavailable."));
        }
        for unit in rows(&self.data["unwanted"]) {
            view = view.child(fact(k, "No longer wanted", unit.as_str().unwrap_or_default()));
        }
        view
    }
}
fn detail(ui: &Ui, job: &Value, selected: Option<&str>) -> El {
    let k = ui.kit;
    let c = &job["check"];
    let mut schedule = block(k, "Effective schedule")
        .child(fact(k, "Start · UTC", calendar(&job["calendar"])))
        .child(fact(k, "Cron", field(job, "schedule")));
    if let Some(default) = job["declared"].as_str() {
        schedule = schedule.child(fact(k, "Package default", default)).child(fact(
            k,
            "Office override",
            if job["override"] == true {
                field(job, "schedule")
            } else {
                "None"
            },
        ));
    } else {
        schedule = schedule.child(fact(k, "Source", "Office job"));
    }
    let host = block(k, "Host timer")
        .child(fact(k, "Installed", calendar(&c["installed"])))
        .child(fact(k, "Timer file", yes(&c["timer"])))
        .child(fact(k, "Service file", yes(&c["service"])))
        .child(fact(k, "Persistent", yes(&c["persistent"])))
        .child(fact(k, "Active", yes(&c["active"])));
    let mut view = col()
        .w_full()
        .gap(12.)
        .child(
            line().justify_between().child(title(k, name(job))).child(
                row()
                    .gap(10.)
                    .items_center()
                    .shrink()
                    .justify_end()
                    .child(note(k, "Host timer"))
                    .child(check_label(k, job)),
            ),
        )
        .child(note(k, field(job, "id")).selectable(true));
    if job["override"] == true {
        view = view.child(score::override_chart(ui, job));
    }
    view.child(
        (if ui.width >= 740. { row() } else { col() })
            .w_full()
            .gap(26.)
            .child(schedule)
            .child(host),
    )
    .child(
        if let Some(id) = selected.filter(|id| Some(*id) != job["record"]["invocation"].as_str()) {
            block(k, "Selected invocation")
                .child(note(k, id).selectable(true))
                .child(note(
                    k,
                    "This invocation is no longer in the latest snapshot. Reopen the job for current activity.",
                ))
        } else {
            activity::record(k, job)
        },
    )
}
