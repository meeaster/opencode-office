mod detail;
mod index;
use office_ui::{Api, Page, Ui, icons};
use rune::{
    El, Icon, Key, KeyHandler, ScrollSpec, TextEdit, TextStyle, col, el, icon, row, text, text_input,
};
use rune_kit_core::Kit;
use serde_json::Value;

pub fn page() -> Box<dyn Page> {
    Box::new(Packages::default())
}

#[derive(Default)]
struct Packages {
    items: Option<Vec<Value>>,
    error: Option<String>,
    selected: String,
    query: TextEdit,
    filter: Filter,
    focus: Option<String>,
    detail: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Filter {
    #[default]
    Installed,
    Local,
    Remote,
    Issues,
}

impl Filter {
    fn label(self) -> &'static str {
        match self {
            Self::Installed => "Installed",
            Self::Local => "Local",
            Self::Remote => "Remote",
            Self::Issues => "Issues",
        }
    }

    fn includes(self, p: &Value) -> bool {
        match self {
            Self::Installed => p["installed"] == true,
            Self::Issues => list(p, "issues").next().is_some(),
            _ => p["origin"] == self.label(),
        }
    }
}

fn value<'a>(p: &'a Value, key: &str) -> &'a str {
    p[key].as_str().unwrap_or_default()
}

fn list<'a>(p: &'a Value, key: &str) -> impl Iterator<Item = &'a str> + Clone {
    p[key].as_array().into_iter().flatten().filter_map(Value::as_str)
}

fn name(p: &Value) -> &str {
    value(p, "name")
}

fn origin(p: &Value) -> &'static str {
    match value(p, "origin") {
        "Official" => "Official · Git",
        "Local" => "Local",
        "Remote" => "Remote",
        _ => "Unknown source",
    }
}

fn matches(p: &Value, query: &str) -> bool {
    query.is_empty()
        || [name(p), value(p, "description")]
            .into_iter()
            .chain(list(p, "contributions"))
            .chain(list(p, "integrations"))
            .any(|s| s.to_lowercase().contains(query))
}

fn note(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.ui).color(k.c.text_muted).wrap_anywhere()
}

fn label(k: &Kit, s: impl Into<String>) -> El {
    text(s.into()).font(k.ty.body_medium).color(k.c.text_strong).wrap_anywhere()
}

fn rule(k: &Kit) -> El {
    el().h(1.).w_full().fill(k.c.border_muted)
}

fn scroll(key: impl Into<String>) -> El {
    col().key(key.into()).grow(1.).shrink().h_full().scroll(ScrollSpec { stick_bottom: false })
}

fn control(k: &Kit, key: impl Into<String>, title: impl Into<String>) -> El {
    row()
        .key(key.into())
        .role("button")
        .label(title.into())
        .focusable(true)
        .items_center()
        .radius(6.)
        .hover(k.c.hover)
        .press(k.c.pressed)
        .focus_ring(2., -2., k.c.border_focus)
}

impl Page for Packages {
    fn title(&self) -> &'static str {
        "Packages"
    }
    fn icon(&self) -> &'static Icon {
        &icons::CUBE
    }
    fn live(&self) -> bool {
        true
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn refresh(&mut self, api: &mut Api) {
        api.get("/packages", |s: &mut Self, result, _| {
            match result.and_then(|mut data| match data["packages"].take() {
                Value::Array(items) => Ok(items),
                _ => Err("Invalid package inventory.".into()),
            }) {
                Ok(items) => {
                    if s.items.is_none() {
                        s.focus = Some("packages-search".into());
                    }
                    s.items = Some(items);
                    s.error = None;
                    s.reconcile();
                }
                Err(error) => s.error = Some(error),
            }
        });
    }

    fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut page = col().role("main").w_full().h_full().gap(14.);
        if let Some(error) = &self.error {
            page = page.child(ui.error(error).wrap_anywhere());
            if self.items.is_none() {
                return page.child(ui.button(
                    "packages-retry",
                    if ui.busy { "Retrying…" } else { "Retry" },
                    ui.action(|s: &mut Self, api| {
                        if !api.busy() {
                            s.refresh(api)
                        }
                    }),
                ));
            }
            page = page.child(note(k, "Showing the last inventory. Refresh to reconnect."));
        }
        let Some(items) = &self.items else {
            return page.child(note(k, "Loading packages…").key("packages-loading"));
        };
        if let Some(notice) = items.first().map(|p| value(p, "notice")).filter(|s| !s.is_empty()) {
            page = page.child(note(k, notice).color(k.c.warning.fg));
        }
        let single = ui.width < 550.;
        let visible = self.visible();
        let selected = visible.iter().find(|p| name(p) == self.selected).or(visible.first()).copied();
        page =
            page.on_key_preview_handler(self.keys(ui)).child(self.toolbar(ui, items).key("packages-toolbar"));
        let Some(p) = selected else {
            let searching = !self.query.text.trim().is_empty();
            let message = if !searching {
                match self.filter {
                    Filter::Issues => "No installation issues found".into(),
                    _ => format!("No {} packages", self.filter.label().to_lowercase()),
                }
            } else {
                format!("No matches for “{}”", self.query.text.chars().take(60).collect::<String>())
            };
            return page.child(
                col().grow(1.).w_full().center().gap(14.).child(label(k, message).max_w_frac(0.85)).child(
                    ui.button(
                        "packages-reset",
                        if searching { "Clear search" } else { "Show installed packages" },
                        ui.action(move |s: &mut Self, _| {
                            if !searching {
                                s.filter = Filter::Installed;
                            }
                            s.clear_search();
                        }),
                    ),
                ),
            );
        };
        if single && self.detail {
            return page
                .child(ui.button(
                    "packages-back",
                    "Back to packages",
                    ui.action(|s: &mut Self, _| {
                        s.detail = false;
                        s.focus = Some(format!("package:{}", s.selected));
                    }),
                ))
                .child(self.inspector(ui, p, ui.width));
        }
        let width = (ui.width * 0.36).clamp(265., 408.);
        let gap = if ui.width < 900. { 12. } else { 22. };
        let available = if single { ui.width } else { ui.width - width - gap };
        let mut body =
            row().w_full().grow(1.).shrink().gap(gap).child(self.index(ui, &visible, p, available));
        if !single {
            body = body.child(self.inspector(ui, p, width));
        }
        page.child(body.key("packages-content"))
    }
}

impl Packages {
    fn visible(&self) -> Vec<&Value> {
        let q = self.query.text.trim().to_lowercase();
        let mut result: Vec<_> =
            self.items.iter().flatten().filter(|p| self.filter.includes(p) && matches(p, &q)).collect();
        if self.grouped() {
            result.sort_by_key(|p| match value(p, "origin") {
                "Local" => 1,
                "Remote" => 2,
                "Unknown" => 3,
                _ => 4,
            });
        } else if !q.is_empty() {
            result.sort_by_key(|p| (name(p) != q, !name(p).starts_with(&q), !name(p).contains(&q)));
        }
        result
    }

    fn grouped(&self) -> bool {
        self.filter == Filter::Installed && self.query.text.trim().is_empty()
    }

    fn reconcile(&mut self) {
        let rows = self.visible();
        if !rows.iter().any(|p| name(p) == self.selected) {
            self.selected = rows.first().map(|p| name(p).to_owned()).unwrap_or_default();
            self.detail = false;
        }
    }

    fn reset(&mut self) {
        self.query = TextEdit::default();
        self.filter = Filter::Installed;
        self.detail = false;
    }

    fn clear_search(&mut self) {
        self.query = TextEdit::default();
        self.detail = false;
        self.reconcile();
        self.focus = Some("packages-search".into());
    }

    fn select(&mut self, id: &str, narrow: bool) {
        self.selected = id.to_owned();
        self.detail = narrow;
        self.focus = Some(if narrow { "packages-back".into() } else { format!("package:{id}") });
    }

    fn keys(&self, ui: &Ui) -> KeyHandler {
        let clear = ui.action(|s: &mut Self, _| s.clear_search());
        let find = ui.action(|s: &mut Self, _| {
            s.query.set_selection(0, s.query.text.len());
            s.focus = Some("packages-search".into());
        });
        let step = |delta: isize| {
            ui.action(move |s: &mut Self, _| {
                let rows = s.visible();
                if rows.is_empty() {
                    return;
                }
                let index = rows.iter().position(|p| name(p) == s.selected).unwrap_or(0);
                let target = name(rows[index.saturating_add_signed(delta).min(rows.len() - 1)]).to_owned();
                s.select(&target, false);
            })
        };
        let (up, down) = (step(-1), step(1));
        let searching = !self.query.text.is_empty();
        KeyHandler::from_erased(move |state, ev, tx| {
            match ev.key {
                Key::Command('f') => find.call(state, tx),
                Key::Escape if searching => clear.call(state, tx),
                Key::Up => up.call(state, tx),
                Key::Down => down.call(state, tx),
                _ => return false,
            }
            true
        })
    }

    fn search(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let narrow = ui.width < 550.;
        let open = ui.action(move |s: &mut Self, _| {
            if !s.selected.is_empty() {
                s.select(&s.selected.clone(), narrow);
            }
        });
        // Ui::action carries no payload. Forward input to the page-owned Rune editor in the same dispatch.
        let event = std::rc::Rc::new(std::cell::Cell::new(None::<rune::KeyEvent>));
        let next = event.clone();
        let change = ui.action(move |s: &mut Self, _| {
            if let Some(ev) = next.take() {
                let old = s.query.text.clone();
                s.query.set_single_line(true);
                s.query.key(&ev, None);
                if old != s.query.text {
                    s.detail = false;
                    s.selected.clear();
                    s.reconcile();
                }
            }
        });
        let selection = self.query.selected().to_owned();
        text_input(&self.query, k.ty.body)
            .key("packages-search")
            .label("Find a package or contribution")
            .grow(1.)
            .shrink()
            .h(26.)
            .py(3.)
            .focusable(true)
            .color(k.c.text_strong)
            .single_line()
            .placeholder("Find a package or contribution", k.c.text_muted)
            .focus_ring(1., 1., k.c.border_focus)
            .on_input_press_handler(rune::InputPressHandler::any(|_, tx| {
                tx.focus("packages-search", true);
                true
            }))
            .on_key_preview_handler(KeyHandler::from_erased(move |state, ev, tx| {
                if ev.key == Key::Enter {
                    open.call(state, tx);
                    return true;
                }
                if matches!(ev.key, Key::Tab | Key::Escape) {
                    return false;
                }
                if ev.is_command('v') {
                    let pasted = event.clone();
                    let paste = change.clone();
                    tx.read_clipboard_erased(move |state, value, tx| {
                        if !value.text().is_empty() {
                            pasted.set(Some(rune::KeyEvent {
                                key: Key::Text(value.text().to_owned()),
                                mods: Default::default(),
                            }));
                            paste.call(state, tx);
                        }
                    });
                    return true;
                }
                if !selection.is_empty() && (ev.is_command('c') || ev.is_command('x')) {
                    tx.copy(selection.clone());
                }
                event.set(Some(ev.clone()));
                change.call(state, tx);
                true
            }))
    }

    fn toolbar(&self, ui: &Ui, items: &[Value]) -> El {
        let k = ui.kit;
        let mut search = row()
            .grow(1.)
            .shrink()
            .h(36.)
            .items_center()
            .px(10.)
            .gap(8.)
            .radius(7.)
            .fill(k.c.bg_deep)
            .border(1., k.c.border_base)
            .child(icon(&icons::MAGNIFYING_GLASS, 16.).color(k.c.icon_muted))
            .child(self.search(ui));
        if self.query.text.is_empty() {
            search = search.child(note(k, "Ctrl F"));
        } else {
            search = search.child(
                control(k, "packages-clear", "Clear search")
                    .child(note(k, "Clear"))
                    .on_press(ui.action(|s: &mut Self, _| s.clear_search())),
            );
        }
        let mut filters = row().items_center().flex_wrap().gap(6.);
        for f in [Filter::Installed, Filter::Local, Filter::Remote, Filter::Issues] {
            let caption = format!("{} {}", f.label(), items.iter().filter(|p| f.includes(p)).count());
            let active = self.filter == f;
            filters = filters.child(
                control(k, format!("packages:{}", f.label()), caption.clone())
                    .checked(active)
                    .h(32.)
                    .px(10.)
                    .fill(if active { k.c.layer_03 } else { k.c.layer_01 })
                    .child(text(caption).font(k.ty.ui_medium).color(k.c.text_strong))
                    .on_press(ui.action(move |s: &mut Self, _| {
                        s.filter = f;
                        s.detail = false;
                        s.reconcile();
                    })),
            );
        }
        if ui.width < 680. {
            col().w_full().gap(8.).child(search.w_full()).child(filters.w_full())
        } else {
            row().w_full().items_center().gap(14.).child(search).child(filters)
        }
    }
}
