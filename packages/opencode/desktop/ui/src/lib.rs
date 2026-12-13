mod automations;
mod context;
mod now;
mod server;

use office_ui::{Api, Page, Ui, icons};
use rune::{Align, El, Icon, ScrollSpec, TextStyle, col, el, icon, row, text};
use rune_kit_core::{Button, ButtonVariant, Kit, Link};
use serde_json::Value;
use std::collections::BTreeSet;

pub fn page() -> Box<dyn Page> {
    Box::<OpenCode>::default()
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Tab {
    #[default]
    Now,
    Automations,
    Server,
    Context,
}

impl Tab {
    fn name(self) -> &'static str {
        match self {
            Self::Now => "Now & next",
            Self::Automations => "Automations",
            Self::Server => "Server",
            Self::Context => "Context",
        }
    }
}

#[derive(Clone)]
enum Detail {
    Timer(String),
    Session(String),
    Checks,
}

#[derive(Default)]
struct OpenCode {
    context: context::Context,
    data: Value,
    tab: Tab,
    paused: bool,
    detail: Option<Detail>,
    back: String,
    focus: Option<String>,
    error: Option<&'static str>,
}

impl Page for OpenCode {
    fn title(&self) -> &'static str {
        "OpenCode"
    }
    fn icon(&self) -> &'static Icon {
        &icons::SERVER
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn live(&self) -> bool {
        true
    }
    fn refresh(&mut self, api: &mut Api) {
        self.context.reset();
        self.load(api, true);
    }
    fn idle(&mut self, api: &mut Api) {
        if self.tab == Tab::Context && self.error.is_none() && self.data["state"] == "verified" {
            self.context.request(api);
        }
    }
    fn changed(&mut self, keys: &BTreeSet<String>, api: &mut Api) {
        self.load(api, keys.is_empty() || self.data["state"] != "verified");
    }
    fn view(&self, ui: &Ui) -> El {
        let mut page = col().w_full().h_full().gap(18.).child(self.tabs(ui));
        if let Some(problem) = self.error {
            page = page.child(ui.empty(problem, "OpenCode status is unknown. Refresh to check again."));
            if !self.data.is_null() {
                page = page.child(note(
                    ui.kit,
                    format!(
                        "Last response from {}: {} UTC",
                        field(&self.data, "office"),
                        field(&self.data, "checked")
                    ),
                ));
            }
            return page;
        }
        let verified = self.data["state"] == "verified";
        let body = if self.data.is_null() {
            ui.empty("Checking server…", "Waiting for the office Desktop API.")
        } else if self.data["state"] == "unconfigured" {
            ui.empty(
                "No managed OpenCode server configured",
                "This office has no opencode: entry.",
            )
        } else if matches!(self.detail, Some(Detail::Checks)) {
            self.checks(ui)
        } else if !verified {
            self.server(ui)
        } else {
            match &self.detail {
                Some(Detail::Timer(id)) => self.timer(ui, id),
                Some(Detail::Session(id)) => self.session(ui, id),
                Some(Detail::Checks) => unreachable!(),
                None => match self.tab {
                    Tab::Now => self.now(ui),
                    Tab::Automations => self.automations(ui),
                    Tab::Server => self.server(ui),
                    Tab::Context => return page.child(self.context.view(ui)),
                },
            }
        };
        page.child(
            col()
                .key(format!("oc:{:?}:{}:{}", self.tab, self.detail.is_some(), self.paused))
                .grow(1.)
                .shrink()
                .w_full()
                .scroll(ScrollSpec { stick_bottom: false })
                .child(body.key(if verified { "oc:content" } else { "oc:diagnostic" })),
        )
    }
}

impl OpenCode {
    fn load(&mut self, api: &mut Api, full: bool) {
        api.get::<Self>(
            if full { "/snapshot" } else { "/activity" },
            move |s, reply, api| match reply {
                Ok(mut data) if data["state"].is_string() => {
                    let changed_server = data["office"] != s.data["office"]
                        || data["api"]["pid"] != s.data["api"]["pid"]
                        || data["address"] != s.data["address"];
                    if data["state"] != "verified" || changed_server {
                        s.context.reset();
                    }
                    if !full && data["state"] == "verified" {
                        if changed_server {
                            s.data = Value::Null;
                            s.load(api, true);
                            return;
                        }
                        data["automations"] = s.data["automations"].take();
                        data["installed"] = s.data["installed"].take();
                        data["scheduleTime"] = s.data["scheduleTime"].take();
                        data["scheduleNow"] = s.data["scheduleNow"].take();
                    } else {
                        data["scheduleTime"] = data["checked"].clone();
                        data["scheduleNow"] = data["now"].clone();
                    }
                    s.error = None;
                    s.data = data;
                }
                Ok(_) => s.error = Some("Invalid OpenCode status response"),
                Err(e) if e.starts_with("HTTP ") => s.error = Some("Desktop API rejected the status request"),
                Err(_) => s.error = Some("Desktop API disconnected"),
            },
        );
    }
    fn tabs(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut bar = flow().gap(6.).border_sides([0., 0., 1., 0.], k.c.border_muted);
        for tab in [Tab::Now, Tab::Automations, Tab::Server, Tab::Context] {
            let active = match self.detail {
                Some(Detail::Timer(_)) => tab == Tab::Automations,
                Some(_) => tab == Tab::Server,
                None => self.tab == tab,
            };
            let button = Button::new(tab.name())
                .variant(ButtonVariant::Ghost)
                .pressed(active)
                .on_press(ui.action(move |s: &mut Self, _| {
                    if s.tab == Tab::Context && tab != Tab::Context {
                        s.context.reset();
                    }
                    s.tab = tab;
                    s.detail = None;
                }))
                .build(k)
                .key(format!("oc:{}", tab.name()));
            bar = bar.child(
                col().gap(4.).child(button).child(el().w_full().h(2.).fill(if active {
                    k.c.text_accent
                } else {
                    k.c.bg_base
                })),
            );
        }
        if self.error.is_none()
            && let Some(t) = self.data["checked"].as_str()
        {
            let label = if self.data["scheduleTime"] != t {
                "Server · "
            } else {
                ""
            };
            bar = bar.child(spacer()).child(mono(k, format!("{label}{t} UTC")));
        }
        bar
    }
    fn back(&self, ui: &Ui) -> El {
        Button::new(self.tab.name())
            .variant(ButtonVariant::GhostMuted)
            .leading_with(|c| icon(&icons::ARROW_LEFT, 16.).color(c))
            .on_press(ui.action(|s: &mut Self, _| {
                s.detail = None;
                s.focus = Some(s.back.clone());
            }))
            .build(ui.kit)
            .key("oc:back")
    }
    fn schedules(&self) -> &[Value] {
        rows(&self.data["automations"]["rows"])
    }
    fn sessions(&self) -> &[Value] {
        rows(&self.data["sessions"]["rows"])
    }
    fn schedule_note(&self, k: &Kit) -> El {
        note(
            k,
            format!(
                "Automations as of {} UTC · Refresh to update",
                field(&self.data, "scheduleTime")
            ),
        )
    }
}
fn open(ui: &Ui, key: &str, detail: Detail) -> rune::TxHandler {
    let key = key.to_owned();
    ui.action(move |s: &mut OpenCode, _| {
        s.detail = Some(detail.clone());
        s.back = key.clone();
        s.focus = Some("oc:back".into());
    })
}
fn jump(ui: &Ui, key: &str, label: impl Into<String>, tab: Tab) -> El {
    link(
        ui,
        key,
        label,
        ui.action(move |s: &mut OpenCode, _| {
            s.detail = None;
            s.tab = tab;
            s.focus = Some(format!("oc:{}", tab.name()));
            if tab == Tab::Automations {
                s.paused = false;
            }
        }),
    )
}
fn link(ui: &Ui, key: &str, label: impl Into<String>, action: rune::TxHandler) -> El {
    Link::new(label)
        .font(ui.kit.ty.ui_medium)
        .trailing_icon(&icons::CHEVRON_RIGHT)
        .on_press(action)
        .build(ui.kit)
        .key(key.to_owned())
}
fn record(ui: &Ui, key: &str, label: String, detail: Detail) -> El {
    let c = &ui.kit.c;
    row()
        .w_full()
        .gap(10.)
        .items_center()
        .px(10.)
        .py(13.)
        .border_sides([0., 0., 1., 0.], c.border_muted)
        .key(key.to_owned())
        .focusable(true)
        .role("button")
        .label(label)
        .focus_ring(2., -2., c.border_focus)
        .hover(c.hover)
        .press(c.pressed)
        .on_press(open(ui, key, detail))
}
fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("Unknown")
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn capital(s: &str) -> String {
    let mut s = s.to_owned();
    if let Some(first) = s.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    s
}
fn note(k: &Kit, s: impl Into<String>) -> El {
    text(s.into())
        .font(k.ty.ui)
        .color(k.c.text_muted)
        .wrap_anywhere()
        .shrink()
}
fn mono(k: &Kit, s: impl Into<String>) -> El {
    note(k, s).font(k.ty.mono)
}
fn strong(k: &Kit, s: impl Into<String>) -> El {
    note(k, s).font(k.ty.body_medium).color(k.c.text_strong)
}
fn title(k: &Kit, s: impl Into<String>) -> El {
    strong(k, s).font(TextStyle::new(18., 600.))
}
fn heading(k: &Kit, s: impl Into<String>) -> El {
    strong(k, s).font(TextStyle::new(21., 600.))
}
fn flow() -> El {
    row().w_full().items_center().flex_wrap().gap(12.)
}
fn stack() -> El {
    col().w_full().gap(18.)
}
fn spacer() -> El {
    el().grow(1.)
}
fn rule(k: &Kit) -> El {
    el().h(1.).w_full().fill(k.c.border_muted)
}
fn panel(k: &Kit) -> El {
    col().w_full().padding(20.).gap(16.).radius(12.).fill(k.c.layer_01)
}
fn pair(ui: &Ui, left: El, right: El) -> El {
    if ui.width < 680. {
        stack().child(left).child(right)
    } else {
        row()
            .w_full()
            .gap(24.)
            .child(col().grow(1.).shrink().child(left))
            .child(col().w((ui.width * 0.36).max(280.)).child(right))
    }
}
fn fact(k: &Kit, label: &str, value: impl Into<String>) -> El {
    flow().child(note(k, label)).child(
        mono(k, value)
            .grow(1.)
            .align(Align::End)
            .color(k.c.text_base)
            .selectable(true),
    )
}
fn status(k: &Kit, label: &str) -> El {
    let tone = match label {
        "match" | "active" | "verified" | "PID verified" | "connected" | "fired" => &k.c.success,
        "running" => &k.c.info,
        "versions differ" | "failed" | "mismatch" | "late" | "changed" => &k.c.warning,
        _ => return note(k, capital(label)),
    };
    row()
        .items_center()
        .gap(6.)
        .child(el().w(7.).h(7.).radius(4.).fill(tone.icon))
        .child(text(capital(label)).font(k.ty.ui_medium).color(tone.fg))
}
