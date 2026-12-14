use super::*;
use chrono::Local;
use rune::{
    Align, InputPressHandler, Key, KeyEvent, KeyHandler, ScrollSpec, Side, TextStyle, TxHandler,
    col, el, icon, row, text, text_input,
};
use rune_kit_core::Kit;

fn line() -> El {
    row().items_center().gap(8.)
}
fn space() -> El {
    el().grow(1.)
}
fn rule(k: &Kit) -> El {
    el().w_full().h(1.).fill(k.c.border_muted)
}
fn small(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.text_xsmall).color(k.c.text_muted)
}
fn body(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.ui).color(k.c.text_base)
}
fn strong(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.ui_medium).color(k.c.text_strong)
}
fn mono(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.mono).color(k.c.text_muted)
}
fn scroll(key: impl Into<String>) -> El {
    col()
        .key(key.into())
        .w_full()
        .grow(1.)
        .shrink()
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
}
fn action(
    k: &Kit,
    node: El,
    key: impl Into<String>,
    label: impl Into<String>,
    press: TxHandler,
) -> El {
    node.key(key.into())
        .label(label.into())
        .focusable(true)
        .role("button")
        .focus_ring(2., -1., k.c.border_focus)
        .hover(k.c.hover)
        .press(k.c.pressed)
        .on_press(press)
}
fn selected(k: &Kit, node: El, active: bool) -> El {
    let node = node.a11y_selected(active).focus_selected(active).radius(8.);
    if active {
        node.fill(k.on(k.alpha(k.c.text_accent, 0.14), k.c.bg_base))
            .border(1., k.c.text_accent)
    } else {
        node
    }
}
fn date(ms: Option<i64>, fmt: &str) -> String {
    ms.and_then(DateTime::from_timestamp_millis)
        .map(|t| t.with_timezone(&Local).format(fmt).to_string())
        .unwrap_or_default()
}
fn age(ms: Option<i64>) -> String {
    let Some(t) = ms else { return String::new() };
    let minutes = (Utc::now().timestamp_millis() - t) / 60000;
    match minutes {
        ..1 => "now".into(),
        1..60 => format!("{minutes}m"),
        60..1440 => format!("{}h", minutes / 60),
        _ => format!("{}d", minutes / 1440),
    }
}
static PENDING: Icon = Icon {
    name: "pending",
    view: 16.,
    body: r#"<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/>"#,
};
static STARTED: Icon = Icon {
    name: "started",
    view: 16.,
    body: r#"<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 2a6 6 0 0 1 0 12Z" fill="currentColor"/>"#,
};
fn status(k: &Kit, i: &Issue) -> El {
    let (color, glyph) = match i.category.as_deref() {
        Some("done") => (k.c.success.fg, &icons::CIRCLE_CHECK),
        Some("indeterminate")
            if i.status.to_lowercase().contains("review") || i.status.contains("UAT") =>
        {
            (k.c.warning.fg, &STARTED)
        }
        Some("indeterminate") => (k.c.info.fg, &STARTED),
        _ => (k.c.text_muted, &PENDING),
    };
    line()
        .gap(4.)
        .shrink()
        .child(icon(glyph, 13.).color(color))
        .child(small(k, &i.status).color(color).shrink().truncate_fade())
}

impl Atlassian {
    fn tabs(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut tabs = line().gap(24.).w_full().role("tablist");
        for (backlog, label, id) in [
            (false, "Active sprints", "jira:active"),
            (true, "Backlog", "jira:backlog"),
        ] {
            let active = self.filters.backlog == backlog;
            tabs = tabs.child(
                action(
                    k,
                    col().gap(11.).pt(10.),
                    id,
                    label,
                    ui.action(move |p: &mut Self, _| {
                        if p.filters.backlog != backlog {
                            p.filters.backlog = backlog;
                            p.filters.record = false;
                            p.filters.offset = Default::default();
                            p.snapshot = None;
                            p.detail = None;
                            p.related = None;
                            p.detail_error = None;
                            p.load(false);
                        }
                    }),
                )
                .role("tab")
                .a11y_selected(active)
                .child(text(label).font(k.ty.body_medium).color(if active {
                    k.c.text_strong
                } else {
                    k.c.text_muted
                }))
                .child(el().h(2.).w_full().fill(if active {
                    k.c.text_accent
                } else {
                    k.c.bg_base
                })),
            );
        }
        tabs = tabs.child(space());
        if let Some(data) = &self.snapshot
            && ui.width > 480.
        {
            tabs = tabs.child(small(
                k,
                format!(
                    "Jira    ·    Updated {}",
                    data.as_of.with_timezone(&Local).format("%H:%M")
                ),
            ));
        }
        col().w_full().child(tabs).child(rule(k))
    }

    fn search(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let event = Rc::new(Cell::new(None::<KeyEvent>));
        let received = event.clone();
        let change = ui.action(move |p: &mut Self, _| {
            if let Some(ev) = received.take() {
                if ev.key == Key::Escape {
                    p.filters.query = TextEdit::default();
                } else {
                    p.filters.query.set_single_line(true);
                    p.filters.query.key(&ev, None);
                }
                p.filter();
            }
        });
        let position = Rc::new(Cell::new(0));
        let offset = position.clone();
        let caret = ui.action(move |p: &mut Self, _| {
            p.filters.query.set_selection(offset.get(), offset.get())
        });
        let selection = self.filters.query.selected().to_owned();
        let input = text_input(&self.filters.query, k.ty.ui)
            .key("jira:q")
            .label("Search key or summary")
            .single_line()
            .focusable(true)
            .placeholder("Search key or summary", k.c.text_muted)
            .color(k.c.text_strong)
            .grow(1.)
            .shrink()
            .h(28.)
            .py(4.)
            .focus_ring(2., 1., k.c.border_focus)
            .on_input_press_handler(InputPressHandler::from_erased(move |s, press, tx| {
                if let Some(index) = press.offset() {
                    position.set(index);
                    caret.call(s, tx);
                }
                tx.focus("jira:q", true);
                true
            }))
            .on_key_preview_handler(KeyHandler::from_erased(move |s, ev, tx| {
                if ev.key == Key::Tab || ev.is_command('f') {
                    return false;
                }
                if ev.is_command('v') {
                    let input = event.clone();
                    let paste = change.clone();
                    tx.read_clipboard_erased(move |s, value, tx| {
                        input.set(Some(KeyEvent {
                            key: Key::Text(value.text().to_owned()),
                            mods: Default::default(),
                        }));
                        paste.call(s, tx);
                    });
                    return true;
                }
                if !selection.is_empty() && (ev.is_command('c') || ev.is_command('x')) {
                    tx.copy(selection.clone())
                }
                event.set(Some(ev.clone()));
                change.call(s, tx);
                true
            }));
        let mut field = line()
            .w(278.)
            .shrink()
            .h(34.)
            .px(10.)
            .radius(8.)
            .fill(k.c.layer_01)
            .border(1., k.c.border_muted)
            .child(icon(&icons::MAGNIFYING_GLASS, 15.).color(k.c.icon_muted))
            .child(input);
        if self.filters.query.text.is_empty() {
            field = field.child(small(k, "Ctrl F"));
        } else {
            field = field.child(
                action(
                    k,
                    line().w(18.),
                    "jira:clear",
                    "Clear search",
                    ui.action(|p: &mut Self, _| {
                        p.filters.query = TextEdit::default();
                        p.filter();
                    }),
                )
                .child(icon(&icons::CIRCLE_X, 15.).color(k.c.icon_muted)),
            );
        }
        field
    }

    fn toolbar(&self, ui: &Ui, data: &Snapshot, list: &List) -> El {
        let k = ui.kit;
        let mut bar = line().w_full().gap(10.).flex_wrap();
        if self.filters.backlog {
            bar = bar
                .child(strong(k, count(list.total)))
                .child(small(k, "Assigned to me or created by me"));
        } else {
            for (everyone, label, id, num) in [
                (false, "Assigned to me", "jira:mine", list.mine),
                (true, "Everyone", "jira:everyone", list.total),
            ] {
                let active = self.filters.everyone == everyone;
                let b = action(
                    k,
                    line().px(12.).h(34.),
                    id,
                    label,
                    ui.action(move |p: &mut Self, _| {
                        p.filters.everyone = everyone;
                        p.filter();
                    }),
                )
                .child(strong(k, format!("{label} · {num}")).color(if active {
                    k.c.text_strong
                } else {
                    k.c.text_muted
                }));
                bar = bar.child(selected(k, b, active));
            }
        }
        let name = data
            .boards
            .iter()
            .find(|b| Some(b.id) == self.filters.board)
            .map_or("All boards", |b| b.name.as_str());
        let picker = action(
            k,
            line().h(34.).px(12.).radius(8.).fill(k.c.layer_01),
            "jira:board",
            name,
            ui.action(|p: &mut Self, _| p.picker = !p.picker),
        )
        .expanded(self.picker)
        .child(strong(k, name).max_w(160.).truncate_fade())
        .child(icon(&icons::CHEVRON_DOWN, 13.).color(k.c.icon_base));
        bar.child(space()).child(picker).child(self.search(ui))
    }

    fn boards(&self, ui: &Ui, data: &Snapshot) -> El {
        let k = ui.kit;
        let mut menu = col()
            .key("jira:picker")
            .anchored_fit("jira:board", Side::Bottom, Align::End, 6.)
            .w(246.)
            .padding(8.)
            .radius(8.)
            .gap(3.)
            .fill(k.c.layer_02)
            .border(1., k.c.border_base)
            .role("listbox")
            .focus_group()
            .no_focus_follows();
        for (id, name) in std::iter::once((None, "All boards"))
            .chain(data.boards.iter().map(|b| (Some(b.id), b.name.as_str())))
        {
            let item = action(
                k,
                line().w_full().h(32.).px(8.),
                format!("jira:board:{}", id.unwrap_or_default()),
                name,
                ui.action(move |p: &mut Self, _| {
                    p.filters.board = id;
                    p.filter();
                    p.focus = Some("jira:board".into());
                }),
            )
            .child(strong(k, name).shrink().truncate_fade());
            menu = menu.child(selected(k, item, id == self.filters.board));
        }
        menu.scroll(ScrollSpec {
            stick_bottom: false,
        })
    }

    fn entry(&self, ui: &Ui, i: &Issue) -> El {
        let k = ui.kit;
        let reason = if self.filters.backlog {
            match (i.assigned, i.created) {
                (true, true) => "Assigned to me · Created by me".into(),
                (true, false) => "Assigned to me".into(),
                _ if i.assignee == "Unassigned" => "Created by me · Unassigned".into(),
                _ => format!("Created by me · Assigned to {}", i.assignee),
            }
        } else if self.filters.everyone {
            i.assignee.clone()
        } else {
            age(i.updated)
        };
        let key = i.key.clone();
        let row = action(
            k,
            col().w_full().h(70.).pt(13.).px(12.).gap(5.),
            format!("issue:{key}"),
            format!("{key} · {} · {} · {reason}", i.status, i.title),
            ui.action(move |p: &mut Self, _| {
                p.filters.record = true;
                p.select(key.clone(), false);
                if !p.wide.get() {
                    p.focus = Some("jira:back".into());
                }
            }),
        )
        .child(
            line()
                .w_full()
                .gap(10.)
                .child(mono(k, &i.key))
                .child(status(k, i))
                .child(space())
                .child(small(k, reason).shrink().truncate_fade()),
        )
        .child(
            text(i.title.clone())
                .font(k.ty.body_medium)
                .color(k.c.text_strong)
                .w_full()
                .truncate_fade(),
        );
        selected(k, row, self.current() == i.key)
    }

    fn queue(&self, ui: &Ui, list: &List) -> El {
        let k = ui.kit;
        let id = format!(
            "jira:list:{}:{:?}:{}",
            self.filters.backlog, self.filters.board, self.filters.everyone
        );
        let offset = self.filters.offset.clone();
        let pos = offset.get();
        let mut queue = scroll(&id)
            .on_scroll_offset(move |p| offset.set(p.offset[1]))
            .on_mount_handler(TxHandler::from_erased(move |_, tx| {
                if pos > 0. {
                    tx.scroll_to_instant(id.clone(), 0., pos)
                }
            }));
        for s in &list.sections {
            let name = match &s.group.sprint {
                Some(sprint) => format!("{} · {sprint}", s.board.name),
                None => s.board.name.clone(),
            };
            let mut n = count(s.issues.len());
            if s.group.end.is_some() {
                n += &format!(" · Ends {}", date(s.group.end, "%b %-d"));
            }
            queue = queue.child(
                col()
                    .w_full()
                    .px(12.)
                    .pb(6.)
                    .child(
                        line()
                            .w_full()
                            .h(39.)
                            .child(strong(k, name).shrink().truncate_fade())
                            .child(space())
                            .child(small(k, n)),
                    )
                    .child(rule(k)),
            );
            for i in &s.issues {
                queue = queue.child(self.entry(ui, i));
            }
        }
        queue
    }
}
fn count(n: usize) -> String {
    format!("{n} issue{}", if n == 1 { "" } else { "s" })
}
fn section(k: &Kit, title: &str) -> El {
    col().w_full().gap(15.).pt(6.).child(rule(k)).child(
        text(title.to_owned())
            .font(TextStyle::new(17., 600.))
            .color(k.c.text_strong),
    )
}
fn field(k: &Kit, name: &str, value: El) -> El {
    line()
        .shrink()
        .child(body(k, name).color(k.c.text_muted).w(78.))
        .child(value.shrink().wrap_anywhere())
}
fn pair(k: &Kit, left: (&str, El), right: (&str, El), compact: bool) -> El {
    if compact {
        return col()
            .w_full()
            .gap(10.)
            .child(field(k, left.0, left.1))
            .child(field(k, right.0, right.1));
    }
    line()
        .w_full()
        .gap(16.)
        .child(col().w_frac(0.48).child(field(k, left.0, left.1)))
        .child(field(k, right.0, right.1))
}

impl Atlassian {
    fn reference(&self, ui: &Ui, r: &Reference, index: usize) -> El {
        let k = ui.kit;
        let url = format!("{}/browse/{}", self.site, r.key);
        let title = r.title.as_deref().unwrap_or_default();
        let link = action(
            k,
            col().w_full().py(4.).gap(5.),
            format!("jira:link:{index}"),
            format!("{} {title}", r.key),
            ui.open(url),
        )
        .role("link");
        let key = mono(k, &r.key).color(k.c.text_accent);
        if index == 0 {
            return link.child(
                line()
                    .w_full()
                    .child(body(k, "Parent").color(k.c.text_muted).w(78.))
                    .child(key)
                    .child(body(k, title).shrink().wrap_anywhere()),
            );
        }
        link.child(
            line()
                .w_full()
                .child(key)
                .child(small(k, r.relation.as_deref().unwrap_or_default()).color(k.c.text_accent))
                .child(space())
                .child(
                    small(k, r.status.as_deref().unwrap_or_default())
                        .shrink()
                        .truncate_fade(),
                ),
        )
        .child(strong(k, title).w_full().wrap_anywhere())
    }
    fn pulls(&self, ui: &Ui, mut panel: El) -> El {
        let k = ui.kit;
        let Some(result) = &self.related else {
            return panel;
        };
        let Ok(data) = result else {
            return panel
                .child(small(k, "GitHub unavailable. Refresh to retry.").color(k.c.warning.fg));
        };
        if !data.value.rows.is_empty() {
            panel = panel.child(section(
                k,
                if data.value.rows.len() == 1 {
                    "GitHub pull request"
                } else {
                    "GitHub pull requests"
                },
            ));
        }
        for pr in &data.value.rows {
            let name = format!("{} #{}", pr.repo, pr.number);
            if pr.url != format!("https://github.com/{}/pull/{}", pr.repo, pr.number) {
                continue;
            }
            let (label, color) = match &pr.checks {
                Some(c) if c.failed.unwrap_or(0) > 0 => (
                    format!("{} failed", c.failed.unwrap_or_default()),
                    k.c.danger.fg,
                ),
                Some(c) if c.pending.unwrap_or(0) > 0 => (
                    format!("{} checks running", c.pending.unwrap_or_default()),
                    k.c.info.fg,
                ),
                Some(c) if c.state == "SUCCESS" => ("Checks passed".into(), k.c.success.fg),
                _ => (pr.state.clone(), k.c.text_muted),
            };
            panel = panel.child(
                action(
                    k,
                    line().w_full().py(4.),
                    format!("jira:pull:{name}"),
                    format!("Open {name} · {}", pr.title),
                    ui.open(pr.url.clone()),
                )
                .role("link")
                .help(data.coverage.clone())
                .child(
                    col()
                        .grow(1.)
                        .shrink()
                        .gap(5.)
                        .child(mono(k, name).color(k.c.text_accent))
                        .child(strong(k, &pr.title).w_full().wrap_anywhere()),
                )
                .child(small(k, label).color(color)),
            );
        }
        if let Some(next) = &data.value.next
            && !ui.busy
        {
            let token = next.clone();
            panel = panel.child(line().child(ui.button(
                "jira:more",
                "More GitHub results",
                ui.action(move |p: &mut Self, api| {
                    if !api.busy() {
                        p.fetch_related(api, false, Some(&token));
                    }
                }),
            )));
        }
        if data.status == "partial" || data.value.next.is_some() {
            panel = panel.child(
                small(
                    k,
                    "Partial GitHub results · indexed matches and recent branches",
                )
                .w_full()
                .wrap_anywhere(),
            );
        }
        panel
    }

    fn inspector(&self, ui: &Ui, list: Option<&List>) -> El {
        let k = ui.kit;
        if let Some(e) = &self.detail_error {
            return ui.error(e);
        }
        let Some(d) = &self.detail else {
            let mut loading = small(k, "Loading issue…").role("status");
            if !ui.busy && self.pending_detail.is_none() && !self.current().is_empty() {
                loading = loading
                    .on_mount_handler(ui.action(|p: &mut Self, _| p.pending_detail = Some(false)));
            }
            return loading;
        };
        let i = &d.issue;
        let key = action(
            k,
            line().gap(4.),
            "jira:browser",
            format!("Open {} in Jira", i.key),
            ui.browser(d.url.clone()),
        )
        .role("link")
        .child(mono(k, &i.key).color(k.c.text_accent))
        .child(icon(&icons::ARROW_UP_RIGHT, 14.).color(k.c.icon_accent));
        let mut header = line()
            .w_full()
            .gap(12.)
            .child(key)
            .child(body(k, d.kind.as_deref().unwrap_or_default()).color(k.c.text_muted))
            .child(space());
        if i.updated.is_some() {
            let a = age(i.updated);
            header = header.child(
                small(
                    k,
                    if a == "now" {
                        "Updated just now".into()
                    } else {
                        format!("Updated {a} ago")
                    },
                )
                .description(date(i.updated, "%c")),
            );
        }
        let compact = ui.width < 500. || (self.wide.get() && ui.width < 960. && list.is_some());
        let mut facts = col()
            .w_full()
            .gap(10.)
            .pt(4.)
            .child(pair(
                k,
                ("Status", status(k, i)),
                (
                    "Priority",
                    body(k, d.priority.as_deref().unwrap_or("Unknown")),
                ),
                compact,
            ))
            .child(pair(
                k,
                ("Assignee", body(k, &i.assignee)),
                ("Created by", body(k, &i.creator)),
                compact,
            ));
        if let Some(s) = list.and_then(|l| {
            l.sections
                .iter()
                .find(|s| s.issues.iter().any(|j| j.key == i.key))
        }) {
            facts = facts.child(pair(
                k,
                ("Board", body(k, &s.board.name)),
                (
                    "Sprint",
                    body(k, s.group.sprint.as_deref().unwrap_or("None")),
                ),
                compact,
            ));
        }
        if let Some(parent) = &d.parent {
            facts = facts.child(self.reference(ui, parent, 0));
        }
        let mut panel = scroll(format!("jira:detail:{}", i.key))
            .gap(12.)
            .pt(3.)
            .child(header)
            .child(
                text(i.title.clone())
                    .font(TextStyle::new(21., 600.))
                    .color(k.c.text_strong)
                    .w_full()
                    .wrap_anywhere(),
            )
            .child(rule(k))
            .child(facts);
        if !d.description.is_empty() {
            panel = panel.child(
                text(d.description.clone())
                    .font(k.ty.body)
                    .color(k.c.text_base)
                    .pt(6.)
                    .w_full()
                    .wrap_anywhere(),
            );
        }
        panel = self.pulls(ui, panel);
        if let Some(links) = &d.links
            && !links.is_empty()
        {
            panel = panel.child(section(
                k,
                if links.len() == 1 {
                    "Linked issue"
                } else {
                    "Linked issues"
                },
            ));
            for (j, r) in links.iter().enumerate() {
                panel = panel.child(self.reference(ui, r, j + 1));
            }
        }
        if let Some(comments) = &d.comments
            && !comments.is_empty()
        {
            panel = panel.child(section(k, "Recent activity"));
            for c in comments {
                let fmt = if date(c.at, "%F") == Local::now().format("%F").to_string() {
                    "%H:%M"
                } else {
                    "%b %-d"
                };
                panel = panel.child(
                    row()
                        .w_full()
                        .gap(10.)
                        .child(mono(k, date(c.at, fmt)).w(64.))
                        .child(
                            col()
                                .grow(1.)
                                .shrink()
                                .gap(7.)
                                .child(
                                    line()
                                        .gap(4.)
                                        .child(strong(k, &c.author))
                                        .child(body(k, "commented").color(k.c.text_muted)),
                                )
                                .child(body(k, &c.text).w_full().wrap_anywhere()),
                        ),
                );
            }
        }
        panel
    }

    pub fn render(&self, ui: &Ui) -> El {
        self.wide.set(ui.width >= 940.);
        let k = ui.kit;
        let mut page = col()
            .w_full()
            .grow(1.)
            .shrink()
            .gap(16.)
            .busy(ui.busy)
            .tab_index(-1);
        if self.filters.direct.is_some() {
            return page.child(self.inspector(ui, None));
        }
        let find = ui.action(|p: &mut Self, _| {
            p.filters.record = false;
            p.picker = false;
            p.filters.query.set_selection(0, p.filters.query.text.len());
            p.focus = Some("jira:q".into());
        });
        let back = ui.action(|p: &mut Self, _| {
            if p.picker {
                p.picker = false;
                p.focus = Some("jira:board".into());
            } else {
                p.filters.record = false;
                p.focus = Some(format!("issue:{}", p.current()));
            }
        });
        let dismiss = back.clone();
        let can_escape = self.picker || (!self.wide.get() && self.filters.record);
        page = page
            .on_key_handler(KeyHandler::from_erased(move |s, ev, tx| {
                if ev.is_command('f') {
                    find.call(s, tx);
                } else if can_escape && ev.key == Key::Escape {
                    dismiss.call(s, tx);
                } else {
                    return false;
                }
                true
            }))
            .child(self.tabs(ui));
        if let Some(e) = &self.problem {
            let msg = if self.snapshot.is_some() {
                format!("Showing older results. {e}")
            } else {
                e.clone()
            };
            page = page.child(ui.error(&msg));
        }
        let Some(data) = &self.snapshot else {
            return if self.problem.is_some() {
                page
            } else {
                page.child(ui.empty("Loading Jira", "Reading your boards…"))
            };
        };
        let list = self.filters.list(data);
        if !self.wide.get() && self.filters.record {
            return page
                .child(line().child(ui.button("jira:back", "Back to issues", back)))
                .child(self.inspector(ui, Some(&list)));
        }
        page = page.child(self.toolbar(ui, data, &list));
        let content = if list.sections.is_empty() {
            ui.empty(
                "No matching issues",
                if self.filters.query.text.is_empty() {
                    "Try another board or view."
                } else {
                    "Try another key or summary."
                },
            )
        } else if self.wide.get() {
            row()
                .w_full()
                .grow(1.)
                .shrink()
                .child(
                    col()
                        .w((ui.width * 0.436).min(510.))
                        .pr(20.)
                        .h_full()
                        .child(self.queue(ui, &list)),
                )
                .child(el().w(1.).h_full().fill(k.c.border_muted))
                .child(
                    col()
                        .grow(1.)
                        .shrink()
                        .pl(24.)
                        .h_full()
                        .child(self.inspector(ui, Some(&list))),
                )
        } else {
            self.queue(ui, &list)
        };
        page = page.child(content);
        if self.picker {
            page = page
                .child(
                    el().absolute(0., 0.)
                        .w_full()
                        .h_full()
                        .a11y_hidden()
                        .on_press(back),
                )
                .child(self.boards(ui, data));
        }
        page
    }
}
