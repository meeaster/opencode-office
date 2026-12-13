use super::{view::*, *};
use rune::{Align, InputPressHandler, Key, KeyEvent, KeyHandler, Side, col, el, text, text_input};

impl Desk {
    fn key(&self, row: &Row) -> String {
        let first = self.rows().iter().find(|r| r.number == row.number);
        if first.is_some_and(|r| r.repo != row.repo) {
            format!("pull:{}:{}", row.repo, row.number)
        } else {
            format!("pull:{}", row.number)
        }
    }
}

impl Github {
    pub fn back(&mut self) {
        self.cancel();
        self.desk.record = false;
        self.focus = self
            .desk
            .rows()
            .iter()
            .find(|r| Some(&r.url) == self.desk.selected.as_ref())
            .map(|r| self.desk.key(r));
    }

    fn submit(&mut self, repo: bool) {
        let mut f = self.desk.filters.clone();
        if repo {
            let Some(edit) = &self.desk.repo_edit else {
                return;
            };
            f.repo = edit.text.trim().to_owned();
            if !f.repo.is_empty() && !repository(&f.repo) {
                self.desk.validation = Some("Enter an exact repository name, such as owner/name.");
                return;
            }
            self.focus = Some("gh:repo".into());
        } else {
            f.q = self
                .desk
                .query
                .text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if f.q.encode_utf16().count() > 80
                || f.q.strip_prefix('#').is_some_and(|n| !number(n))
                || f.q.contains(['"', ':', '\\'])
            {
                self.desk.validation = Some(
                    "Use up to 80 characters of title words or a pull request number like #42.",
                );
                return;
            }
        }
        self.filter(f);
    }

    fn field(&self, ui: &Ui, repo: bool) -> El {
        let k = ui.kit;
        let (key, placeholder, edit) = if repo {
            (
                "gh:repo-input",
                "Find or enter owner/name",
                self.desk.repo_edit.as_ref().unwrap(),
            )
        } else {
            (
                "gh:q",
                if ui.width >= WIDE {
                    "Search title or #number"
                } else {
                    "Title or #number"
                },
                &self.desk.query,
            )
        };
        let event = Rc::new(Cell::new(None::<KeyEvent>));
        let received = event.clone();
        let change = ui.action(move |p: &mut Self, _| {
            let Some(ev) = received.take() else { return };
            if ev.key == Key::Enter {
                p.submit(repo);
                return;
            }
            if ev.key == Key::Escape {
                p.desk.validation = None;
                if repo {
                    p.desk.repo_edit = None;
                    p.focus = Some("gh:repo".into());
                } else if p.desk.query.text != p.desk.filters.q {
                    p.desk.query = TextEdit::new(&p.desk.filters.q);
                } else if !p.desk.filters.q.is_empty() {
                    p.filter(Filters {
                        q: String::new(),
                        ..p.desk.filters.clone()
                    });
                }
                return;
            }
            let edit = if repo {
                let Some(edit) = &mut p.desk.repo_edit else {
                    return;
                };
                edit
            } else {
                &mut p.desk.query
            };
            edit.set_single_line(true);
            edit.key(&ev, None);
            p.desk.validation = None;
        });
        let position = Rc::new(Cell::new(0));
        let offset = position.clone();
        let caret = ui.action(move |p: &mut Self, _| {
            let edit = if repo {
                let Some(edit) = &mut p.desk.repo_edit else {
                    return;
                };
                edit
            } else {
                &mut p.desk.query
            };
            edit.set_selection(offset.get(), offset.get());
        });
        let selected = edit.selected().to_owned();
        text_input(edit, k.ty.ui)
            .key(key)
            .label(placeholder)
            .single_line()
            .focusable(true)
            .placeholder(placeholder, k.c.text_muted)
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
                tx.focus(key, true);
                true
            }))
            .on_key_preview_handler(KeyHandler::from_erased(move |state, ev, tx| {
                if ev.key == Key::Tab
                    || ev.is_command('f')
                    || (repo && matches!(ev.key, Key::Up | Key::Down))
                {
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
                if !selected.is_empty() && (ev.is_command('c') || ev.is_command('x')) {
                    tx.copy(selected.clone());
                }
                event.set(Some(ev.clone()));
                change.call(state, tx);
                true
            }))
    }

    pub fn toolbar(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let d = &self.desk;
        let mut states = line()
            .gap(2.)
            .flex_wrap()
            .role("toolbar")
            .label("Pull request state")
            .focus_group()
            .no_focus_follows();
        for (i, label) in STATES.into_iter().enumerate() {
            let active = d.filters.state == i;
            let item = choice(
                k,
                line().h(34.).px(11.),
                format!("state:{}", label.to_lowercase()),
                label,
                ui.action(move |p: &mut Self, _| {
                    if p.desk.filters.state != i {
                        p.filter(Filters {
                            state: i,
                            ..p.desk.filters.clone()
                        });
                    }
                }),
            )
            .child(text(label).font(k.ty.ui_medium).color(if active {
                k.c.text_strong
            } else {
                k.c.text_muted
            }));
            states = states.child(selection(k, item, active));
        }
        let repo = if d.filters.repo.is_empty() {
            "All repositories"
        } else {
            &d.filters.repo
        };
        let picker = choice(
            k,
            line().h(34.).px(10.).radius(8.).fill(k.c.layer_01),
            "gh:repo",
            repo.to_owned(),
            ui.action(|p: &mut Self, _| {
                if p.desk.repo_edit.take().is_none() {
                    p.desk.repo_edit = Some(TextEdit::default());
                    p.focus = Some("gh:repo-input".into());
                }
                p.desk.validation = None;
            }),
        )
        .expanded(d.repo_edit.is_some())
        .child(glyph(&icons::CUBE, k.c.icon_muted))
        .child(
            text(short(repo, 20))
                .font(k.ty.ui_medium)
                .color(k.c.text_strong),
        )
        .child(glyph(&icons::CHEVRON_DOWN, k.c.icon_muted));
        let mut search = line()
            .h(34.)
            .px(10.)
            .gap(6.)
            .grow(1.)
            .shrink()
            .radius(8.)
            .fill(k.c.layer_01)
            .border(1., k.c.border_muted)
            .child(glyph(&icons::MAGNIFYING_GLASS, k.c.icon_muted))
            .child(self.field(ui, false));
        if !d.query.text.is_empty() || !d.filters.q.is_empty() {
            search = search.child(
                choice(
                    k,
                    line().h(26.),
                    "gh:clear",
                    "Clear search",
                    ui.action(|p: &mut Self, _| {
                        p.focus = Some("gh:q".into());
                        if p.desk.filters.q.is_empty() {
                            p.desk.query = Default::default();
                            p.desk.validation = None;
                        } else {
                            p.filter(Filters {
                                q: String::new(),
                                ..p.desk.filters.clone()
                            });
                        }
                    }),
                )
                .child(glyph(&icons::CLOSE, k.c.icon_base)),
            );
        } else if ui.width >= 760. {
            search = search.child(small(k, "Ctrl F"));
        }
        let tools = if ui.width < 420. {
            col().w_full().gap(8.)
        } else if ui.width < 760. {
            line().w_full()
        } else {
            line().gap(12.).w((ui.width - 345.).min(480.))
        };
        let tools = tools.child(picker).child(search);
        if ui.width < 760. {
            col().w_full().gap(8.).child(states).child(tools)
        } else {
            line().w_full().child(states).child(space()).child(tools)
        }
    }

    pub fn picker(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let search = self
            .desk
            .repo_edit
            .as_ref()
            .unwrap()
            .text
            .trim()
            .to_lowercase();
        let mut options = col()
            .w_full()
            .role("listbox")
            .focus_group()
            .no_focus_follows();
        for repo in std::iter::once("").chain(
            self.desk
                .suggestions
                .iter()
                .map(String::as_str)
                .filter(|s| s.to_lowercase().contains(&search))
                .take(7),
        ) {
            let name = if repo.is_empty() {
                "All repositories"
            } else {
                repo
            };
            let selected = repo == self.desk.filters.repo;
            let value = repo.to_owned();
            let mut item = choice(
                k,
                line().w_full().h(32.).px(8.).radius(5.),
                format!("repo:{repo}"),
                name.to_owned(),
                ui.action(move |p: &mut Self, _| {
                    p.filter(Filters {
                        repo: value.clone(),
                        ..p.desk.filters.clone()
                    });
                    p.focus = Some("gh:repo".into());
                }),
            )
            .a11y_selected(selected)
            .focus_selected(selected)
            .child(
                mono(k, name)
                    .color(k.c.text_strong)
                    .grow(1.)
                    .shrink()
                    .truncate_fade(),
            );
            if selected {
                item = item.child(glyph(&icons::CHECK, k.c.icon_accent));
            }
            options = options.child(item);
        }
        col()
            .key("gh:picker")
            .anchored_fit("gh:repo", Side::Bottom, Align::Start, 6.)
            .w(290.)
            .padding(10.)
            .radius(9.)
            .gap(6.)
            .fill(k.c.layer_02)
            .border(1., k.c.border_base)
            .child(
                line()
                    .w_full()
                    .child(glyph(&icons::MAGNIFYING_GLASS, k.c.icon_muted))
                    .child(self.field(ui, true)),
            )
            .child(options.shrink().scroll(rune::ScrollSpec {
                stick_bottom: false,
            }))
    }

    fn entry(&self, ui: &Ui, r: &Row, as_of: Time) -> El {
        let k = ui.kit;
        let compact = ui.width < WIDE;
        let key = self.desk.key(r);
        let url = r.url.clone();
        let selected = self.desk.selected.as_ref() == Some(&r.url);
        let (status, i, c) = state(k, r);
        let (checks, glyph_check, tone) = summary(k, r, false);
        let review = r.review();
        let age = mono(k, age(r.updated_at, as_of));
        let label = format!(
            "{}, {}, {status}, {checks}, {review}, updated {}",
            r.name(),
            r.title,
            r.updated_at.to_rfc3339()
        );
        let action = ui.action(move |p: &mut Self, _| p.select(url.clone(), compact));
        let repo = mono(k, format!("{} #{}", short(&r.repo, 30), r.number))
            .shrink()
            .truncate_fade();
        let name = title(k, r.title.clone()).w_full().truncate_fade();
        let badge = line()
            .gap(5.)
            .child(glyph(glyph_check, tone))
            .child(small(k, checks).font(k.ty.text_xsmall_medium).color(tone));
        let review = small(k, review).color(if review == "Changes requested" {
            k.c.warning.fg
        } else {
            k.c.text_muted
        });
        let entry = if compact && ui.width >= 510. {
            let mut entry = line()
                .w_full()
                .h(69.)
                .px(12.)
                .gap(12.)
                .child(glyph(i, c))
                .child(col().grow(1.).shrink().gap(4.).child(name).child(repo))
                .child(small(k, status).font(k.ty.ui).color(k.c.text_base).w(60.))
                .child(badge.w(106.));
            if ui.width >= 710. {
                entry = entry.child(review.w(132.));
            }
            entry
                .child(age)
                .child(glyph(&icons::CHEVRON_RIGHT, k.c.icon_muted))
        } else {
            let mut meta = line().w_full().child(repo);
            if r.private == Some(true) {
                meta = meta.child(glyph(&icons::LOCK, k.c.icon_muted));
            }
            let mut status = line()
                .w_full()
                .gap(6.)
                .child(glyph(i, c))
                .child(small(k, status).color(k.c.text_base))
                .child(badge);
            if ui.width >= 365. {
                status = status.child(space()).child(review.shrink().truncate_fade());
            }
            col()
                .w_full()
                .h(91.)
                .px(14.)
                .py(12.)
                .gap(4.)
                .child(meta.child(space()).child(age))
                .child(name)
                .child(status)
        };
        let entry = choice(k, entry, key, label, action)
            .role("option")
            .help_when_truncated(r.title.clone());
        selection(k, entry, selected)
    }

    pub fn queue(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let d = &self.desk;
        let Some(list) = &d.list else {
            return if d.problem.is_none() {
                ui.empty(
                    "Loading your pull requests…",
                    "Checking the GitHub CLI account and recent updates.",
                )
            } else {
                el()
            };
        };
        let data = &list.value;
        if data.rows.is_empty() && data.next.is_none() && data.sso_hidden == 0 {
            let empty = col().w_full().grow(1.).center().gap(10.);
            if d.vanished {
                return empty.child(title(k, "No longer in this view"));
            }
            if list.partial() || d.problem.is_some() {
                return empty.child(title(k, "Pull requests unavailable"));
            }
            if d.filters == Filters::default() {
                return empty
                    .child(glyph(&icons::BRANCH, k.c.icon_muted))
                    .child(title(k, "No authored pull requests yet"))
                    .child(small(
                        k,
                        "Pull requests you create in any accessible repository will appear here.",
                    ))
                    .child(ui.button(
                        "gh:activity",
                        "View contributions",
                        ui.action(|p: &mut Self, api| p.change_tab(true, api)),
                    ));
            }
            let message = if d.filters.q.is_empty() {
                "No matching pull requests".into()
            } else {
                format!("No pull requests match “{}”", d.filters.q)
            };
            return empty
                .child(glyph(&icons::MAGNIFYING_GLASS, k.c.icon_muted))
                .child(title(k, message))
                .child(small(
                    k,
                    "Try a different title or search across all repositories.",
                ))
                .child(ui.button(
                    "gh:reset",
                    "Clear filters",
                    ui.action(|p: &mut Self, _| p.filter(Filters::default())),
                ));
        }
        let mut rows = scroll("gh:list".into(), &d.list_y)
            .role("listbox")
            .label("Authored by you")
            .focus_group()
            .no_focus_follows();
        for r in &data.rows {
            rows = rows.child(self.entry(ui, r, list.as_of));
            if ui.width < WIDE {
                rows = rows.child(rule(k));
            }
        }
        if let Some(cursor) = data.next.clone() {
            rows = rows.child(ui.button(
                "gh:more",
                "Load more pull requests",
                ui.action(move |p: &mut Self, api| {
                    if !api.busy() {
                        p.schedule(Read::Queue, Some(cursor.clone()), false);
                    }
                }),
            ));
        }
        rows =
            rows.child(small(k, format!("{} loaded · {}", data.rows.len(), list.coverage)).py(8.));
        let header = line()
            .h(26.)
            .w_full()
            .px(12.)
            .child(title(k, "Authored by you").font(k.ty.ui_medium))
            .child(space())
            .child(small(k, "Recently updated"));
        let mut queue = col().w_full().grow(1.).shrink().gap(6.).child(header);
        if data.sso_hidden > 0 {
            let count = data.sso_hidden;
            let noun = if count == 1 { "PR" } else { "PRs" };
            queue = queue.child(
                line()
                    .px(12.)
                    .role("status")
                    .child(glyph(&icons::INFO, k.c.icon_muted))
                    .child(small(
                        k,
                        format!("{count} {noun} hidden without organization SSO."),
                    )),
            );
        }
        queue.child(rows)
    }
}
