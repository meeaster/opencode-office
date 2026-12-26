#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(test)]
mod tests;
mod themes;
include!("pages.rs");

use office_ui::{Host, Panel, icons};
use rune::{AppSpec, Cx, El, Icon, ScrollSpec, TextStyle, Tx, col, el, icon, row, text};
use rune_kit_core::{Button, Kit};
use serde_json::{Value, json};
use std::{any::Any, fs, path::PathBuf};

const MODES: [&str; 3] = ["System", "Light", "Dark"];

struct Bookmark {
    index: usize,
    state: Box<dyn Any>,
    focus: Option<String>,
}

struct Desktop {
    office: String,
    bookend: rune::Pixels,
    panels: Vec<Panel>,
    selected: usize,
    history: Vec<Bookmark>,
    settings: bool,
    mode: &'static str,
    themes: Vec<themes::Theme>,
    theme: String,
    errors: Vec<String>,
    preferences: PathBuf,
    save_error: Option<String>,
}

impl Host for Desktop {
    fn active(&mut self) -> &mut Panel {
        &mut self.panels[self.selected]
    }

    fn navigate(&mut self, index: usize, url: &str, tx: &mut Tx) {
        if self.history.len() == 32 {
            self.history.remove(0);
        }
        self.history.push(Bookmark {
            index: self.selected,
            state: self.panels[self.selected].page.bookmark(),
            focus: tx.focused().map(str::to_owned),
        });
        self.selected = index;
        tx.focus("resource:back", tx.focus_visible());
        self.active().open(url, tx);
    }
}

fn read(file: PathBuf) -> Value {
    fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

impl Desktop {
    fn new() -> Self {
        let exe = std::env::current_exe().expect("Office Desktop executable");
        let preferences = exe.with_file_name("preferences.json");
        let saved = read(preferences.clone());
        let connection = read(exe.with_file_name("connection.json"));
        let (themes, errors) = themes::load(&exe.with_file_name("themes"));
        let theme = themes
            .iter()
            .find(|t| t.id == saved["theme"])
            .map_or_else(|| "opencode".into(), |t| t.id.clone());
        Self {
            office: connection["office"].as_str().unwrap_or("Office").into(),
            bookend: rune::Pixels::from_rgba(
                96,
                96,
                include_bytes!(concat!(env!("OUT_DIR"), "/bookend.rgba")).to_vec(),
            ),
            panels: vec![],
            selected: 0,
            history: vec![],
            settings: false,
            mode: MODES.into_iter().find(|&v| v == saved["mode"]).unwrap_or("System"),
            themes,
            theme,
            errors,
            preferences,
            save_error: None,
        }
    }

    fn setup(&mut self, wake: rune::Waker) {
        self.panels = pages().into_iter().map(|(id, page)| Panel::new(id, page, wake.clone())).collect();
        let saved = read(self.preferences.clone());
        self.selected = self.panels.iter().position(|p| p.package == saved["page"]).unwrap_or(0);
        Panel::subscribe(&self.panels, wake);
        if let Some(panel) = self.panels.get_mut(self.selected)
            && !panel.page.live()
        {
            panel.activate();
        }
    }

    fn back(&mut self, tx: &mut Tx) {
        let Some(bookmark) = self.history.pop() else { return };
        self.selected = bookmark.index;
        if let Some(key) = bookmark.focus {
            tx.focus_when_shown(key.clone(), tx.focus_visible());
            tx.scroll_into_view(key);
        }
        self.active().restore(bookmark.state, tx);
    }

    fn save(&mut self) {
        let page = self.panels.get(self.selected).map(|p| p.package);
        let data = json!({"mode": self.mode, "theme": self.theme, "page": page});
        self.save_error = fs::write(&self.preferences, data.to_string())
            .err()
            .map(|e| format!("Cannot save preferences: {e}"));
    }

    fn poll(&mut self, _now: f64, tx: &mut Tx) -> bool {
        let mut changed = false;
        for (i, panel) in self.panels.iter_mut().enumerate() {
            changed |= panel.poll(!self.settings && self.selected == i, tx);
        }
        changed
    }

    fn view(&self, cx: &mut Cx<Self>) -> El {
        let dark = match self.mode {
            "Light" => false,
            "Dark" => true,
            _ => cx.system_dark(),
        };
        let k = self
            .themes
            .iter()
            .find(|t| t.id == self.theme)
            .map_or_else(|| rune_theme_opencode::kit(dark), |t| t.kit(dark));
        cx.press_on_return();
        let (width, _) = cx.window_size();
        let (rail, padding) = if width < 960. { (180., 16.) } else { (224., 30.) };
        let page_width = (width - rail - padding * 2.).max(0.);
        let mut content = col().grow(1.).shrink().h_full().padding(padding).gap(24.);
        if let Some(error) = &self.save_error {
            content = content.child(text(error.clone()).color(k.c.danger.fg));
        }
        content = if self.settings {
            content.child(heading(k, "Settings")).child(self.appearance(k))
        } else if let Some(panel) = self.panels.get(self.selected) {
            let refresh = Button::new(if panel.busy() { "Updating…" } else { "Refresh" })
                .leading_with(|ink| icon(&icons::REFRESH, 15.).color(ink))
                .disabled(panel.busy())
                .on_press(|s: &mut Self| s.active().refresh())
                .build(k)
                .key("refresh");
            let mut header = row().w_full().items_center().gap(12.);
            if !self.history.is_empty() {
                header = header.child(
                    Button::new("Back")
                        .leading_with(|ink| icon(&icons::ARROW_LEFT, 15.).color(ink))
                        .on_press(Self::back)
                        .build(k)
                        .key("resource:back"),
                );
            }
            content.child(header.child(heading(k, panel.page.title()).grow(1.)).child(refresh)).child(
                col()
                    .key(format!("page:{}", panel.package))
                    .w_full()
                    .grow(1.)
                    .shrink()
                    .child(panel.view::<Self>(k, page_width, &self.panels)),
            )
        } else {
            content.child(office_ui::empty(
                k,
                "No pages yet",
                "Enable a page in office.nix, commit, then run office apply.\nSee docs/nix/windows.md to update the service and rebuild Desktop.",
            ))
        };
        row().w_full().h_full().fill(k.c.bg_base).child(self.sidebar(k, rail)).child(content)
    }

    fn sidebar(&self, k: &Kit, width: f32) -> El {
        let mut list =
            col().key("pages").w_full().grow(1.).shrink().gap(4.).scroll(ScrollSpec { stick_bottom: false });
        for (i, panel) in self.panels.iter().enumerate() {
            list = list.child(
                nav(k, panel.page.title(), panel.page.icon(), !self.settings && i == self.selected)
                    .key(format!("nav:{}", panel.package))
                    .on_press(move |s: &mut Self| {
                        s.settings = false;
                        s.history.clear();
                        s.selected = i;
                        s.active().activate();
                        s.save();
                    }),
            );
        }
        col()
            .w(width)
            .h_full()
            .fill(k.c.bg_deep)
            .px(14.)
            .py(18.)
            .gap(12.)
            .child(
                row()
                    .items_center()
                    .gap(11.)
                    .px(8.)
                    .pt(6.)
                    .pb(20.)
                    .child(el().w(34.).h(34.).pixels(&self.bookend))
                    .child(
                        col()
                            .gap(2.)
                            .shrink()
                            .child(text("Office Desktop").font(k.ty.body_medium).color(k.c.text_strong))
                            .child(
                                text(self.office.clone())
                                    .font(k.ty.text_xsmall)
                                    .color(k.c.text_muted)
                                    .truncate_fade(),
                            ),
                    ),
            )
            .child(text("Pages").px(10.).font(k.ty.text_xsmall_medium).color(k.c.text_muted))
            .child(list)
            .child(el().w_full().h(1.).fill(k.c.border_muted))
            .child(nav(k, "Settings", &icons::SETTINGS_GEAR, self.settings).key("settings").on_press(
                |s: &mut Self| {
                    s.history.clear();
                    s.settings = true;
                },
            ))
    }

    fn appearance(&self, k: &Kit) -> El {
        let mut modes = row().gap(6.);
        for mode in MODES {
            modes = modes.child(choice(k, mode, mode == self.mode).key(format!("mode:{mode}")).on_press(
                move |s: &mut Self| {
                    s.mode = mode;
                    s.save();
                },
            ));
        }
        let mut body = col()
            .key("appearance")
            .w_full()
            .grow(1.)
            .shrink()
            .gap(14.)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(text("Appearance").font(k.ty.body_medium).color(k.c.text_strong))
            .child(
                row()
                    .w_full()
                    .padding(16.)
                    .radius(12.)
                    .border(1., k.c.border_base)
                    .items_center()
                    .child(text("Color mode").grow(1.).font(k.ty.ui_medium).color(k.c.text_base))
                    .child(modes),
            )
            .child(text("Theme").pt(12.).font(k.ty.body_medium).color(k.c.text_strong));
        for error in &self.errors {
            body = body.child(text(error.clone()).w_full().font(k.ty.ui).color(k.c.danger.fg));
        }
        let options = std::iter::once(("opencode", "OpenCode", rune_theme_opencode::kit(k.dark)))
            .chain(self.themes.iter().map(|t| (t.id.as_str(), t.name.as_str(), t.kit(k.dark))));
        for (id, name, sample) in options {
            let id = id.to_owned();
            let mut swatches = row().gap(5.);
            for color in [
                sample.c.bg_base,
                sample.c.text_base,
                sample.c.bg_accent,
                sample.c.success.icon,
                sample.c.warning.icon,
            ] {
                swatches =
                    swatches.child(el().w(16.).h(16.).radius(8.).fill(color).border(1., k.c.border_muted));
            }
            body = body.child(
                choice(k, name, id == self.theme)
                    .w_full()
                    .h(56.)
                    .key(format!("theme:{id}"))
                    .child(el().grow(1.))
                    .child(swatches)
                    .on_press(move |s: &mut Self| {
                        s.theme = id.clone();
                        s.save();
                    }),
            );
        }
        body
    }
}

fn heading(k: &Kit, title: &'static str) -> El {
    text(title).font(TextStyle::new(26., 600.)).color(k.c.text_strong)
}

fn nav(k: &Kit, label: &'static str, glyph: &'static Icon, selected: bool) -> El {
    row()
        .w_full()
        .items_center()
        .h(40.)
        .px(11.)
        .gap(10.)
        .radius(8.)
        .role("button")
        .focusable(true)
        .label(label)
        .fill(if selected { k.c.layer_03 } else { k.c.bg_deep })
        .hover(k.c.hover)
        .press(k.c.pressed)
        .child(icon(glyph, 18.).color(if selected { k.c.icon_accent } else { k.c.icon_muted }))
        .child(text(label).font(k.ty.ui_medium).color(if selected { k.c.text_strong } else { k.c.text_base }))
}

fn choice(k: &Kit, label: &str, selected: bool) -> El {
    let item = row()
        .items_center()
        .h(36.)
        .px(14.)
        .gap(8.)
        .radius(9.)
        .role("button")
        .focusable(true)
        .label(label.to_owned())
        .border(1., if selected { k.c.border_focus } else { k.c.border_base })
        .fill(if selected { k.c.layer_02 } else { k.c.bg_base })
        .hover(k.c.hover)
        .press(k.c.pressed)
        .child(text(label.to_owned()).font(k.ty.ui_medium).color(k.c.text_strong));
    if selected { item.child(icon(&icons::CHECK, 16.).color(k.c.icon_accent)) } else { item }
}

fn main() {
    if !rune::is_headless() {
        let exe = std::env::current_exe().expect("Office Desktop executable");
        let owner = fs::read_to_string(exe.with_file_name(".office-desktop")).unwrap_or_default();
        if !rune::single_instance(&format!("office.desktop.{owner}")) {
            return;
        }
        #[cfg(windows)]
        rune::set_app_icon_resource(1);
    }
    let mut spec = AppSpec::new("Office Desktop", (1080., 720.), Desktop::new, Desktop::view);
    spec.fonts = rune_theme_opencode::FONTS;
    spec.families = rune_theme_opencode::FAMILIES;
    spec.setup = Some(Desktop::setup);
    spec.poll = Some(Desktop::poll);
    rune::run(spec);
}
