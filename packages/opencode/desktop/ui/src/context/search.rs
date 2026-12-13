use super::*;
use rune::{InputPressHandler, Key, KeyEvent, KeyHandler, TextEdit, TextHighlight, TxHandler, text_input};
use std::{cell::Cell, rc::Rc};

#[derive(Default)]
pub(super) struct Search {
    query: TextEdit,
    hits: Vec<usize>,
    active: usize,
}

impl Search {
    fn find(&mut self, body: &str) {
        self.active = 0;
        self.hits.clear();
        if !self.query.text.is_empty() {
            self.hits.extend(
                body.to_ascii_lowercase()
                    .match_indices(&self.query.text.to_ascii_lowercase())
                    .map(|(i, _)| i),
            );
        }
    }

    fn step(&mut self, back: bool) {
        let count = self.hits.len();
        if count > 0 {
            self.active = (self.active + if back { count - 1 } else { 1 }) % count;
        }
    }

    pub(super) fn render(&self, k: &Kit, body: &str) -> El {
        let mut block = mono(k, body)
            .key("ctx:body")
            .w_full()
            .color(k.c.text_strong)
            .selectable(true);
        if let Some(start) = self.hits.get(self.active) {
            block = block.text_highlight(
                TextHighlight::new(*start..start + self.query.text.len(), k.c.text_accent)
                    .color(k.c.bg_base)
                    .key("ctx:hit"),
            );
        }
        block
    }

    fn command(ui: &Ui, cmd: Option<bool>) -> TxHandler {
        let action = ui.action(move |s: &mut OpenCode, _| {
            if let Some(i) = s.context.inspector.as_mut() {
                if let Some(back) = cmd {
                    i.search.step(back);
                } else {
                    i.search = Self::default();
                }
            }
        });
        TxHandler::from_erased(move |state, tx| {
            action.call(state, tx);
            tx.focus("ctx:find", true);
            if cmd.is_some() {
                tx.scroll_center_highlight_in("ctx:reader", "ctx:body", "ctx:hit");
            }
        })
    }

    fn input(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let event = Rc::new(Cell::new(None::<KeyEvent>));
        let pending = event.clone();
        let edit = ui.action(move |s: &mut OpenCode, _| {
            if let Some(i) = s.context.inspector.as_mut()
                && let Some(ev) = pending.take()
            {
                i.search.query.set_single_line(true);
                i.search.query.key(&ev, None);
                i.search.find(i.body.as_deref().unwrap_or_default());
            }
        });
        let change = TxHandler::from_erased(move |s, tx| {
            edit.call(s, tx);
            tx.scroll_center_highlight_unless_visible_in("ctx:reader", "ctx:body", "ctx:hit");
        });
        let offset = Rc::new(Cell::new(0));
        let position = offset.clone();
        let caret = ui.action(move |s: &mut OpenCode, _| {
            if let Some(i) = s.context.inspector.as_mut() {
                i.search.query.set_selection(offset.get(), offset.get());
            }
        });
        let next = Self::command(ui, Some(false));
        let prev = Self::command(ui, Some(true));
        let clear = Self::command(ui, None);
        let selection = self.query.selected().to_owned();
        text_input(&self.query, k.ty.ui)
            .key("ctx:find")
            .label("Find in selected text")
            .single_line()
            .focusable(true)
            .placeholder("Find in this part", k.c.text_muted)
            .color(k.c.text_strong)
            .grow(1.)
            .shrink()
            .h(28.)
            .py(4.)
            .focus_ring(1., 1., k.c.border_focus)
            .on_input_press_handler(InputPressHandler::from_erased(move |s, press, tx| {
                if let Some(index) = press.offset() {
                    position.set(index);
                    caret.call(s, tx);
                }
                tx.focus("ctx:find", true);
                true
            }))
            .on_key_preview_handler(KeyHandler::from_erased(move |s, ev, tx| {
                match ev.key {
                    Key::Tab => return false,
                    Key::Escape => clear.call(s, tx),
                    Key::Enter if ev.mods.shift => prev.call(s, tx),
                    Key::Enter => next.call(s, tx),
                    _ if ev.is_command('v') => {
                        let pasted = event.clone();
                        let paste = change.clone();
                        tx.read_clipboard_erased(move |s, value, tx| {
                            pasted.set(Some(KeyEvent {
                                key: Key::Text(value.text().to_owned()),
                                mods: Default::default(),
                            }));
                            paste.call(s, tx);
                        });
                    }
                    _ => {
                        if !selection.is_empty() && (ev.is_command('c') || ev.is_command('x')) {
                            tx.copy(selection.clone());
                        }
                        event.set(Some(ev.clone()));
                        change.call(s, tx);
                    }
                }
                true
            }))
    }

    pub(super) fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut bar = row()
            .w(316_f32.min(ui.width))
            .h(36.)
            .items_center()
            .px(8.)
            .gap(5.)
            .radius(7.)
            .border(1., k.c.border_base)
            .child(icon(&icons::MAGNIFYING_GLASS, 15.).color(k.c.icon_muted))
            .child(self.input(ui));
        if !self.query.text.is_empty() {
            let count = self.hits.len();
            bar = bar.child(note(
                k,
                if count == 0 {
                    "No matches".into()
                } else {
                    format!("{} of {count}", self.active + 1)
                },
            ));
            for (key, label, glyph, cmd) in [
                ("ctx:prev", "Previous match", &icons::ARROW_UP, Some(true)),
                ("ctx:next", "Next match", &icons::CHEVRON_DOWN, Some(false)),
                ("ctx:clear", "Clear search", &icons::CLOSE, None),
            ] {
                if count > 0 || cmd.is_none() {
                    bar = bar.child(
                        el().w(22.)
                            .h(26.)
                            .center()
                            .key(key)
                            .role("button")
                            .label(label)
                            .focusable(true)
                            .radius(4.)
                            .hover(k.c.hover)
                            .press(k.c.pressed)
                            .focus_ring(2., -2., k.c.border_focus)
                            .child(icon(glyph, 15.).color(k.c.icon_base))
                            .on_press(Self::command(ui, cmd)),
                    );
                }
            }
        }
        bar
    }
}
