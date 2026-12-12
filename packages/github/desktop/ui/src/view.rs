use super::*;
use rune::{Color, Key, KeyHandler, ScrollSpec, TextStyle, TxHandler, col, el, icon, row, text};
use rune_kit_core::Kit;

pub const WIDE: f32 = 940.;

pub fn line() -> El {
    row().items_center().gap(8.)
}
pub fn space() -> El {
    el().grow(1.)
}
pub fn rule(k: &Kit) -> El {
    el().w_full().h(1.).fill(k.c.border_muted)
}
pub fn glyph(i: &'static Icon, c: Color) -> El {
    icon(i, 16.).color(c).a11y_hidden()
}
pub fn small(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.text_xsmall).color(k.c.text_muted)
}
pub fn mono(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.mono).color(k.c.text_muted)
}
pub fn heading(k: &Kit, s: impl Into<String>, size: f32) -> El {
    text(s.into())
        .font(TextStyle::new(size, 600.))
        .color(k.c.text_strong)
}
pub fn title(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.body_medium).color(k.c.text_strong)
}
pub fn choice(
    k: &Kit,
    node: El,
    key: impl Into<String>,
    label: impl Into<String>,
    action: TxHandler,
) -> El {
    node.key(key.into())
        .role("button")
        .label(label.into())
        .focusable(true)
        .focus_ring(2., -1., k.c.border_focus)
        .hover(k.c.hover)
        .press(k.c.pressed)
        .on_press(action)
}
pub fn selection(k: &Kit, node: El, selected: bool) -> El {
    let node = node
        .a11y_selected(selected)
        .focus_selected(selected)
        .radius(8.);
    if selected {
        node.fill(k.on(k.alpha(k.c.text_accent, 0.14), k.c.bg_base))
            .border(1., k.c.text_accent)
    } else {
        node
    }
}

pub fn link(k: &Kit, key: &str, label: &str, action: TxHandler) -> El {
    choice(
        k,
        line().gap(4.).py(3.).radius(4.),
        key.to_owned(),
        label.to_owned(),
        action,
    )
    .role("link")
    .child(
        text(label.to_owned())
            .shrink()
            .truncate_fade()
            .font(k.ty.ui_medium)
            .color(k.c.text_accent),
    )
    .child(glyph(&icons::ARROW_UP_RIGHT, k.c.icon_accent))
}

pub fn scroll(key: String, offset: &Rc<Cell<f32>>) -> El {
    let pos = offset.get();
    let save = offset.clone();
    col()
        .key(key.clone())
        .w_full()
        .grow(1.)
        .shrink()
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .on_mount_handler(TxHandler::from_erased(move |_, tx| {
            if pos > 0. {
                tx.scroll_to_instant(key.clone(), 0., pos);
            }
        }))
        .on_scroll_offset(move |p| save.set(p.offset[1]))
}

pub fn short(s: &str, limit: usize) -> String {
    let len = s.chars().count();
    if len <= limit {
        return s.into();
    }
    let start = (limit - 1) / 2;
    format!(
        "{}…{}",
        s.chars().take(start).collect::<String>(),
        s.chars()
            .skip(len - (limit - 1 - start))
            .collect::<String>()
    )
}

pub fn state(k: &Kit, pr: &Row) -> (&'static str, &'static Icon, Color) {
    match pr.state.as_str() {
        "open" => ("Open", &icons::BRANCH, k.c.success.fg),
        "draft" => ("Draft", &icons::BRANCH, k.c.text_muted),
        "merged" => ("Merged", &icons::BRANCH_OUT, k.c.text_accent),
        "closed" => ("Closed", &icons::CIRCLE_BAN_SIGN, k.c.danger.fg),
        _ => ("Unknown", &icons::INFO, k.c.text_muted),
    }
}

pub fn summary(k: &Kit, pr: &Row, full: bool) -> (String, &'static Icon, Color) {
    let unknown = || ("Unknown".to_string(), &icons::INFO, k.c.text_muted);
    let Some(checks) = &pr.checks else {
        return unknown();
    };
    let total = checks.total;
    if total == Some(0) && checks.state == "NONE" {
        return ("No checks".into(), &icons::CIRCLE_BAN_SIGN, k.c.text_muted);
    }
    let failed = checks.failed.unwrap_or_default();
    let pending = checks.pending.unwrap_or_default();
    let passed = checks.passed.unwrap_or_default();
    let mut parts = Vec::new();
    if failed > 0 {
        parts.push(format!("{failed} failed"));
    } else if matches!(checks.state.as_str(), "FAILURE" | "ERROR") {
        parts.push("Failed".into());
    }
    if pending > 0 {
        parts.push(format!("{pending} pending"));
    } else if matches!(checks.state.as_str(), "PENDING" | "EXPECTED") {
        parts.push("Pending".into());
    }
    if passed > 0 {
        parts.push(format!("{passed} passed"));
    }
    let other = total
        .unwrap_or_default()
        .saturating_sub(failed.saturating_add(pending).saturating_add(passed));
    if other > 0 {
        parts.push(format!("{other} other"));
    }
    if parts.is_empty() {
        return unknown();
    }
    let (i, c) = if failed > 0 || matches!(checks.state.as_str(), "FAILURE" | "ERROR") {
        (&icons::CIRCLE_X, k.c.danger.fg)
    } else if pending > 0 || matches!(checks.state.as_str(), "PENDING" | "EXPECTED") {
        (&icons::REFRESH, k.c.info.fg)
    } else if checks.state == "SUCCESS" && total == Some(passed) {
        (&icons::CIRCLE_CHECK, k.c.success.fg)
    } else {
        (&icons::INFO, k.c.text_muted)
    };
    (
        if full {
            parts.join(", ")
        } else {
            parts.remove(0)
        },
        i,
        c,
    )
}

fn notice(k: &Kit, msg: String, warning: bool) -> El {
    line()
        .w_full()
        .px(10.)
        .py(8.)
        .radius(7.)
        .fill(k.c.layer_01)
        .role("status")
        .child(glyph(
            if warning {
                &icons::WARNING
            } else {
                &icons::REFRESH
            },
            if warning { k.c.warning.fg } else { k.c.info.fg },
        ))
        .child(text(msg).font(k.ty.ui).shrink().color(k.c.text_base))
}

impl Github {
    pub fn change_tab(&mut self, activity: bool, api: &mut Api) {
        if !self.desk.direct && self.desk.contributions == activity {
            return;
        }
        self.cancel();
        if self.desk.direct {
            self.desk = Desk::default();
        }
        self.desk.contributions = activity;
        self.desk.repo_edit = None;
        self.desk.validation = None;
        self.load(api, false);
    }

    fn header(&self, ui: &Ui, as_of: Option<Time>) -> El {
        let k = ui.kit;
        let mut tabs = line()
            .gap(24.)
            .focus_group()
            .no_focus_follows()
            .role("tablist");
        for (id, name, activity) in [
            ("tab:pulls", "Pull requests", false),
            ("tab:contributions", "Contributions", true),
        ] {
            let selected = activity == self.desk.contributions && !self.desk.direct;
            let tab = choice(
                k,
                col().gap(10.).pt(4.),
                id,
                name,
                ui.action(move |p: &mut Self, api| p.change_tab(activity, api)),
            )
            .role("tab")
            .a11y_selected(selected)
            .focus_selected(selected)
            .child(title(k, name).color(if selected {
                k.c.text_strong
            } else {
                k.c.text_muted
            }))
            .child(el().h(2.).w_full().fill(if selected {
                k.c.text_accent
            } else {
                k.c.bg_base
            }));
            tabs = tabs.child(tab);
        }
        let mut head = line().w_full().child(tabs).child(space());
        if let Some(viewer) = self.viewer.as_ref() {
            if ui.width > 480. {
                head = head.child(
                    text(format!("@{}", viewer.login))
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .shrink()
                        .truncate_fade(),
                );
            }
            if let Some(t) = as_of {
                let label = if self.desk.problem.is_some() {
                    "Snapshot"
                } else {
                    "Updated"
                };
                head = head.child(
                    small(k, format!("{label} {}", stamp(t)))
                        .description(t.to_rfc3339())
                        .shrink()
                        .truncate_fade(),
                );
            }
        } else if ui.busy && ui.width >= 420. {
            head = head.child(small(k, "Connecting…"))
        }
        col().w_full().child(head).child(rule(k))
    }

    fn keys(&self, ui: &Ui) -> KeyHandler {
        let find = ui.action(|p: &mut Self, _| {
            p.desk.repo_edit = None;
            p.desk.record = false;
            p.desk.query.set_selection(0, p.desk.query.text.len());
            p.focus = Some("gh:q".into());
        });
        let escape = ui.action(|p: &mut Self, _| {
            if p.desk.repo_edit.take().is_some() {
                p.desk.validation = None;
                p.focus = Some("gh:repo".into());
            } else if let Some(key) = p.desk.expanded.take() {
                p.focus = Some(key);
            } else if !matches!(p.desk.preview, Preview::Closed) {
                if matches!(p.desk.preview, Preview::Loading) {
                    p.cancel();
                }
                p.desk.preview = Preview::Closed;
                p.focus = Some("jira:preview".into());
            } else {
                p.back();
            }
        });
        let can_escape = !self.desk.contributions
            && (self.desk.repo_edit.is_some()
                || ((self.desk.record || ui.width >= WIDE)
                    && (self.desk.expanded.is_some()
                        || !matches!(self.desk.preview, Preview::Closed)))
                || (!self.desk.direct && self.desk.record && ui.width < WIDE));
        let can_find = !self.desk.direct && !self.desk.contributions;
        KeyHandler::from_erased(move |s, ev, tx| {
            if can_find && ev.is_command('f') {
                find.call(s, tx);
            } else if ev.key == Key::Escape && can_escape {
                escape.call(s, tx);
            } else {
                return false;
            }
            true
        })
    }

    pub fn render(&self, ui: &Ui) -> El {
        self.wide.set(ui.width >= WIDE);
        let k = ui.kit;
        let d = &self.desk;
        let record = d.direct || (!self.wide.get() && d.record);
        let as_of = if d.contributions {
            d.activity.as_ref().map(|v| v.as_of)
        } else if record {
            d.detail.as_ref().map(|v| v.as_of)
        } else {
            d.list.as_ref().map(|v| v.as_of)
        };
        let mut page = col()
            .w_full()
            .grow(1.)
            .shrink()
            .gap(16.)
            .busy(ui.busy)
            .on_key_handler(self.keys(ui))
            .tab_index(-1)
            .child(self.header(ui, as_of));
        if self.viewer.is_none()
            && let Some(error) = &d.problem
        {
            return page.child(ui.empty("GitHub unavailable", error));
        }
        if !d.contributions && !record && (d.list.is_some() || self.viewer.is_some()) {
            page = page.child(self.toolbar(ui));
        }
        if let Some(msg) = d.validation {
            page = page.child(notice(k, msg.into(), true));
        }
        if let Some(msg) = &d.problem {
            page = page.child(notice(k, msg.clone(), true));
        } else if ui.busy
            && as_of.is_some()
            && !matches!(d.preview, Preview::Loading)
            && (d.contributions || d.detail.is_some())
        {
            page = page.child(notice(
                k,
                "Updating GitHub data. Showing the previous snapshot.".into(),
                false,
            ));
        } else {
            let limitation = if d.contributions {
                d.activity
                    .as_ref()
                    .filter(|s| s.partial())
                    .and_then(Snapshot::limitation)
            } else {
                d.detail
                    .as_ref()
                    .filter(|s| s.partial() && (record || self.wide.get()))
                    .and_then(Snapshot::limitation)
                    .or_else(|| {
                        d.list
                            .as_ref()
                            .filter(|s| !record && (s.partial() || s.coverage.contains("1,000")))
                            .and_then(Snapshot::limitation)
                    })
            };
            if let Some(msg) = limitation {
                page = page.child(notice(k, msg, true));
            }
        }
        let body = if d.contributions {
            self.activity(ui)
        } else if record {
            let mut panel = col().w_full().grow(1.).shrink().gap(10.);
            if !d.direct {
                panel = panel.child(
                    choice(
                        k,
                        line().px(10.).h(32.).radius(7.).fill(k.c.layer_01),
                        "gh:back",
                        "Back to pull requests",
                        ui.action(|p: &mut Self, _| p.back()),
                    )
                    .child(glyph(&icons::ARROW_LEFT, k.c.icon_base))
                    .child(title(k, "Back to pull requests")),
                );
            }
            panel.child(self.inspector(ui))
        } else if self.wide.get() && !d.rows().is_empty() {
            row()
                .w_full()
                .grow(1.)
                .shrink()
                .child(col().w(395.).pr(20.).h_full().child(self.queue(ui)))
                .child(el().w(1.).h_full().fill(k.c.border_muted))
                .child(
                    col()
                        .grow(1.)
                        .shrink()
                        .pl(24.)
                        .h_full()
                        .child(self.inspector(ui)),
                )
        } else {
            self.queue(ui)
        };
        page = page.child(body);
        if d.repo_edit.is_some() && !record {
            let dismiss = ui.action(|p: &mut Self, _| {
                p.desk.repo_edit = None;
                p.desk.validation = None;
                p.focus = Some("gh:repo".into());
            });
            page = page
                .child(
                    el().absolute(0., 0.)
                        .w_full()
                        .h_full()
                        .a11y_hidden()
                        .on_press(dismiss),
                )
                .child(self.picker(ui));
        }
        page
    }
}
