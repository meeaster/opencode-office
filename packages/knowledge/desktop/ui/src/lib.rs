mod atlas;
mod library;
mod reader;
mod review;

use office_ui::{Api, Page, Ui, icons};
use rune::{El, ScrollSpec, TextEdit, TextStyle, TxHandler, col, el, icon, row, text};
use rune_kit_core::{Button, ButtonVariant, Kit, Markdown};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};

pub fn page() -> Box<dyn Page> {
    Box::new(Knowledge::default())
}

#[derive(Clone, Default, Debug, PartialEq)]
enum Screen {
    #[default]
    Library,
    Read,
    References,
    Related,
    Atlas,
    Record,
    Uses,
}

#[derive(Clone, Default)]
struct Location {
    screen: Screen,
    path: String,
    passage: Option<(String, String)>,
    quiet: bool,
    expanded: BTreeSet<usize>,
    all: bool,
    record: std::rc::Rc<Value>,
    offsets: std::rc::Rc<std::cell::RefCell<HashMap<String, f32>>>,
}
impl Location {
    fn new(screen: Screen, doc: &Value) -> Self {
        Self {
            screen,
            path: s(&doc["path"]).into(),
            ..Self::default()
        }
    }
    fn compare(mut self, article: &Value, section: usize) -> Self {
        self.passage = Some((
            s(&article["path"]).into(),
            s(&article["sections"][section]["heading"]).into(),
        ));
        self
    }
}

#[derive(Default)]
struct Knowledge {
    library: Value,
    index: HashMap<String, usize>,
    search: Vec<String>,
    pending: Option<Value>,
    error: Option<String>,
    here: Location,
    history: Vec<(Location, String)>,
    focus: Option<String>,
    tab: usize,
    query: std::rc::Rc<std::cell::RefCell<TextEdit>>,
    limit: usize,
    failed: Option<String>,
    review: Value,
    review_dirty: bool,
    window: Option<String>,
}

impl Page for Knowledge {
    fn title(&self) -> &'static str {
        "Knowledge"
    }
    fn icon(&self) -> &'static rune::Icon {
        static BOOK: rune::Icon = rune::Icon {
            name: "knowledge-book",
            view: 20.,
            body: r#"<path d="M10 5 Q6 2 2 4 V16 Q6 14 10 17 Q14 14 18 16 V4 Q14 2 10 5 V17" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>"#,
        };
        &BOOK
    }
    fn live(&self) -> bool {
        true
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn refresh(&mut self, api: &mut Api) {
        self.changed(&BTreeSet::new(), api);
    }
    fn changed(&mut self, keys: &BTreeSet<String>, api: &mut Api) {
        if keys.is_empty() || keys.contains("review") {
            self.review_dirty = true;
        }
        if keys.is_empty() || keys.contains("library") {
            self.failed = None;
            api.get("/library", |page: &mut Self, reply, _| match reply {
                Ok(data) => {
                    page.error = None;
                    page.pending = None;
                    if page.library != data {
                        if page.library.is_null() || (page.here.screen == Screen::Library && page.tab == 3) {
                            page.install(data);
                        } else {
                            page.pending = Some(data);
                        }
                    }
                }
                Err(error) => {
                    page.pending = None;
                    page.error = Some(error);
                }
            });
        }
    }
    fn idle(&mut self, api: &mut Api) {
        if self.here.screen == Screen::Library && self.tab == 3 && self.review_dirty {
            self.review_dirty = false;
            api.get("/review", |page: &mut Self, reply, _| {
                page.review = reply.unwrap_or_else(|error| serde_json::json!({"error":error}));
            });
        } else if self.here.screen == Screen::Record && self.failed.is_none() {
            let doc = self.doc(&self.here.path);
            if doc.is_null() || self.loaded(doc) {
                return;
            }
            let path = self.here.path.clone();
            api.get(s(&doc["url"]), move |page: &mut Self, reply, _| {
                if page.here.screen != Screen::Record || path != page.here.path {
                    return;
                }
                match reply {
                    Ok(data) if data["revision"] == page.doc(&path)["revision"] => {
                        page.here.record = data.into()
                    }
                    Ok(_) => page.failed = Some("Record changed. Refresh to load the new version.".into()),
                    Err(message) => page.failed = Some(message),
                }
            });
        }
    }
    fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut page = col().w_full().h_full().gap(14.).key("knowledge");
        if let Some(error) = &self.error {
            page = page.child(ui.error(error));
            if !self.library.is_null() {
                page = page.child(note(k, "Showing previously loaded knowledge."));
            }
        }
        if self.here.screen == Screen::Library {
            return page.child(self.catalog(ui));
        }
        let doc = self.doc(&self.here.path);
        let restore = self.history.last().map(|(location, _)| location.offsets.clone());
        let back = ui.action(|p: &mut Self, _| p.back());
        let mut bar = flow().child(button(
            ui,
            "back",
            self.back_label(),
            TxHandler::from_erased(move |state, tx| {
                back.call(state, tx);
                if let Some(offsets) = &restore {
                    for (key, y) in offsets.borrow().iter() {
                        tx.scroll_to_instant(key.clone(), 0., *y);
                    }
                }
            }),
        ));
        if self.pending.is_some() {
            bar = bar.child(ui.button(
                "accept",
                "New version available",
                ui.action(|p: &mut Self, _| p.accept()),
            ));
        }
        bar = bar.child(el().grow(1.));
        if doc.is_null() {
            return page
                .child(bar)
                .child(ui.error(&format!("No longer available: {}", self.here.path)));
        }
        if doc["type"] == "Article" {
            for (screen, name) in [
                (Screen::Read, "Article"),
                (Screen::References, "References"),
                (Screen::Related, "Related"),
                (Screen::Atlas, "Atlas"),
            ] {
                bar = bar.child(self.nav(ui, name, name, Location::new(screen, doc)));
            }
            if self.here.screen == Screen::Read {
                bar = bar.child(button(
                    ui,
                    "quiet",
                    if self.here.quiet {
                        "Show notes"
                    } else {
                        "Quiet reading"
                    },
                    ui.action(|p: &mut Self, _| p.here.quiet = !p.here.quiet),
                ));
            }
        } else {
            bar = bar.child(mark(k, doc));
        }
        page = page.child(bar).child(rule(k));
        let key = format!("kb:{:?}:{}", self.here.screen, self.here.path);
        let body = match self.here.screen {
            Screen::Library => unreachable!(),
            Screen::Atlas => self.atlas(ui, doc),
            Screen::Read => self.reader(ui, doc),
            Screen::Related => self.related(ui, doc),
            Screen::References => self.references(ui, doc),
            Screen::Uses => self.uses(ui, doc),
            Screen::Record => return page.child(self.record_view(ui, doc)),
        };
        page.child(self.scroll(key).scroll_anchor().child(body))
    }
}

impl Knowledge {
    fn loaded(&self, doc: &Value) -> bool {
        self.here.record["path"] == doc["path"] && self.here.record["revision"] == doc["revision"]
    }
    fn install(&mut self, data: Value) {
        self.index.clear();
        self.search.clear();
        for (i, doc) in rows(&data["items"]).iter().enumerate() {
            self.index.insert(s(&doc["path"]).into(), i);
            let mut fields = vec![s(&doc["title"]), s(&doc["description"]), s(&doc["path"])];
            for section in rows(&doc["sections"]) {
                fields.extend([s(&section["heading"]), s(&section["body"])]);
            }
            self.search.push(fields.join("\n").to_lowercase());
        }
        self.library = data;
    }
    fn accept(&mut self) {
        if let Some(data) = self.pending.take() {
            self.install(data);
            self.failed = None;
        }
    }
    fn doc(&self, path: &str) -> &Value {
        self.index
            .get(path)
            .map_or(&Value::Null, |i| &self.library["items"][*i])
    }
    fn back_label(&self) -> &'static str {
        match self.history.last().map(|(loc, _)| &loc.screen) {
            Some(Screen::Read) => "← Article",
            Some(Screen::Atlas) => "← Atlas",
            Some(Screen::Record) => "← Record",
            Some(Screen::Uses) => "← Citing articles",
            Some(Screen::Related) => "← Related",
            Some(Screen::References) => "← References",
            _ => ["← Articles", "← Sources", "← Evidence", "← Daily review"][self.tab],
        }
    }
    fn back(&mut self) {
        let (location, key) = self.history.pop().unwrap_or_default();
        self.here = location;
        self.focus = Some(key);
        self.failed = None;
    }
    fn go(ui: &Ui, key: &str, target: Location) -> TxHandler {
        let key = key.to_owned();
        ui.action(move |page: &mut Self, _| {
            page.navigate(&key, target.clone());
        })
    }
    fn navigate(&mut self, key: &str, target: Location) {
        if self.here.screen == target.screen && self.here.path == target.path {
            return;
        }
        let old = std::mem::replace(&mut self.here, target);
        self.history.push((old, key.to_owned()));
        self.failed = None;
        self.focus = Some(
            if self.here.screen == Screen::Read && self.here.passage.is_some() {
                "cited-section"
            } else {
                "back"
            }
            .into(),
        );
    }
    fn nav(&self, ui: &Ui, key: &str, label: &str, target: Location) -> El {
        let active = target.screen == self.here.screen && target.path == self.here.path;
        let item = button(ui, key, label, Self::go(ui, key, target)).checked(active);
        if active {
            item.fill(ui.kit.c.text_accent.alpha(0.15))
        } else {
            item
        }
    }
}

fn count_label(n: usize, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn flow() -> El {
    row().w_full().items_center().flex_wrap().gap(8.)
}
fn rule(k: &Kit) -> El {
    el().w_full().h(1.).fill(k.c.border_muted)
}
impl Knowledge {
    fn scroll(&self, key: impl Into<String>) -> El {
        let key = key.into();
        let offsets = self.here.offsets.clone();
        col()
            .w_full()
            .grow(1.)
            .shrink()
            .pr(6.)
            .pb(18.)
            .gap(14.)
            .key(key.clone())
            .scroll(ScrollSpec { stick_bottom: false })
            .on_scroll_offset(move |pos| {
                let mut map = offsets.borrow_mut();
                if let Some(y) = map.get_mut(&key) {
                    *y = pos.offset[1];
                } else {
                    map.insert(key.clone(), pos.offset[1]);
                }
            })
    }
}
fn note(k: &Kit, value: impl Into<String>) -> El {
    text(value.into())
        .font(k.ty.ui)
        .color(k.c.text_muted)
        .wrap_anywhere()
        .shrink()
}
fn title(k: &Kit, value: &str, size: f32) -> El {
    text(value.to_owned())
        .font(TextStyle::new(size, 600.))
        .color(k.c.text_strong)
        .wrap_anywhere()
        .role("heading")
}
fn button(ui: &Ui, key: &str, label: &str, action: TxHandler) -> El {
    Button::new(label)
        .variant(ButtonVariant::GhostMuted)
        .on_press(action)
        .build(ui.kit)
        .key(key.to_owned())
}
fn clickable(k: &Kit, key: &str, label: impl Into<String>, action: TxHandler) -> El {
    col()
        .key(key.to_owned())
        .role("button")
        .label(label.into())
        .focusable(true)
        .focus_ring(2., -2., k.c.border_focus)
        .hover(k.c.hover)
        .press(k.c.pressed)
        .on_press(action)
}
fn mark(k: &Kit, doc: &Value) -> El {
    let (name, color) = match s(&doc["type"]) {
        "Evidence" => ("◇  Evidence", k.c.info.fg),
        "Source" => ("□  Source", k.c.warning.fg),
        _ => ("○  Article", k.c.text_accent),
    };
    text(name).font(k.ty.ui_medium).color(color)
}
fn markdown(k: &Kit, body: &str) -> El {
    Markdown::new(body)
        .tasks_read_only()
        .selectable(true)
        .wrap_anywhere(true)
        .build(k)
}
