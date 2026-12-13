mod inspector;
mod overview;
mod search;
#[cfg(test)]
mod test;

use super::*;
use inspector::Inspector;

#[derive(Default)]
pub(super) struct Context {
    sessions: Value,
    session: String,
    summary: Value,
    picker: bool,
    inspector: Option<Inspector>,
    error: Option<&'static str>,
    revision: u64,
}

#[derive(PartialEq, Debug)]
enum Request {
    Sessions,
    Summary,
    Index,
    Text(String),
}

impl Context {
    pub(super) fn reset(&mut self) {
        *self = Self {
            session: std::mem::take(&mut self.session),
            revision: self.revision + 1,
            ..Self::default()
        };
    }

    fn select(&mut self, id: String) {
        let sessions = self.sessions.take();
        self.reset();
        self.sessions = sessions;
        self.session = id;
    }

    fn pending(&self) -> Option<Request> {
        if self.error.is_some() || self.picker {
            return None;
        }
        if self.sessions.is_null() {
            return Some(Request::Sessions);
        }
        if self.session.is_empty() {
            return None;
        }
        if self.summary.is_null() {
            return Some(Request::Summary);
        }
        let inspector = self.inspector.as_ref()?;
        if inspector.index.is_null() {
            return Some(Request::Index);
        }
        inspector.pending().map(Request::Text)
    }

    // The page shares a single worker with live status reads. Start only the latest destination.
    pub(super) fn request(&self, api: &mut Api) {
        let Some(request) = self.pending() else { return };
        let base = format!("/context/{}", self.session);
        let path = match &request {
            Request::Sessions => "/context/sessions".to_owned(),
            Request::Summary => base,
            Request::Index => format!("{base}/sections"),
            Request::Text(id) => format!("{base}/sections/{id}"),
        };
        let revision = self.revision;
        api.get::<OpenCode>(path, move |page, reply, _| {
            page.context.accept(revision, request, reply);
        });
    }

    fn accept(&mut self, revision: u64, request: Request, reply: office_ui::Reply) {
        if revision != self.revision || self.pending().as_ref() != Some(&request) {
            return;
        }
        let data = match reply {
            Err(message) => {
                self.error = Some(match message.split(':').next() {
                    Some("HTTP 409") => "Context changed. Refresh to reload the sections.",
                    Some("HTTP 404") => "Session or contribution no longer available. Refresh to update.",
                    Some("HTTP 503") => "OpenCode is no longer verified. Refresh to check the server.",
                    _ => "Could not read context from OpenCode. Refresh to try again.",
                });
                return;
            }
            Ok(data) => data,
        };
        let invalid = Some("Incomplete context response. Refresh to try again.");
        if request != Request::Sessions && data["sessionID"] != self.session {
            self.error = invalid;
            return;
        }
        match request {
            Request::Sessions if data["sessions"].is_array() => {
                let choices = rows(&data["sessions"]);
                if !choices.iter().all(|s| {
                    s["id"]
                        .as_str()
                        .is_some_and(|id| id.starts_with("ses_") && safe_id(id))
                }) {
                    self.error = invalid;
                    return;
                }
                let missing = !self.session.is_empty() && !choices.iter().any(|s| s["id"] == self.session);
                if self.session.is_empty() || missing {
                    self.session = if missing {
                        String::new()
                    } else {
                        choices
                            .first()
                            .map(|s| field(s, "id").to_owned())
                            .unwrap_or_default()
                    };
                }
                self.sessions = data["sessions"].clone();
                if missing && !choices.is_empty() {
                    self.error = Some("This session is no longer listed. Choose another session.");
                    self.picker = true;
                }
            }
            Request::Summary
                if data["estimate"]["total"].is_number()
                    && data["estimate"]["owners"].is_array()
                    && data["estimate"]["lifecycle"].is_array()
                    && data["measurements"]["available"].is_boolean() =>
            {
                self.summary = data
            }
            Request::Index
                if data["system"].is_array()
                    && data["tools"].is_array()
                    && data["firstTurn"]["contributions"].is_array() =>
            {
                let inspector = self.inspector.as_mut().unwrap();
                if !inspector.load(data) {
                    self.error = invalid;
                }
            }
            Request::Text(id) if data["contribution"]["id"] == id => {
                let inspector = self.inspector.as_mut().unwrap();
                if !inspector.show(data) {
                    self.error = Some("Contribution changed. Refresh to reload the sections.");
                }
            }
            _ => self.error = invalid,
        }
    }

    fn back(ui: &Ui) -> rune::TxHandler {
        ui.action(|s: &mut OpenCode, _| {
            let c = &mut s.context;
            s.focus = c.inspector.take().map(|i| i.back);
            c.revision += 1;
            c.error = None;
        })
    }

    fn inspect(ui: &Ui, back: String, owner: Option<(String, String)>) -> rune::TxHandler {
        ui.action(move |s: &mut OpenCode, _| {
            s.context.inspector = Some(Inspector::new(back.clone(), owner.clone()));
            s.focus = Some("ctx:system".into());
        })
    }

    pub(super) fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut page = stack()
            .grow(1.)
            .shrink()
            .on_key_preview_handler(rune::KeyHandler::from_erased({
                let back = Self::back(ui);
                let can_back = self.inspector.is_some() && !self.picker;
                let picker = self.picker;
                let close = ui.action(|s: &mut OpenCode, _| {
                    s.context.picker = false;
                    s.focus = Some("ctx:session".into());
                });
                let can_find = !picker && self.inspector.as_ref().is_some_and(|i| i.body.is_some());
                move |s, ev, tx| {
                    if can_find && ev.is_command('f') {
                        tx.focus("ctx:find", true);
                        return true;
                    }
                    if ev.key == rune::Key::Escape && picker {
                        close.call(s, tx);
                        return true;
                    }
                    if ev.key == rune::Key::Escape && can_back && tx.focused() != Some("ctx:find") {
                        back.call(s, tx);
                        return true;
                    }
                    false
                }
            }));
        if let Some(message) = self.error {
            page = page.child(ui.error(message).key("ctx:error"));
        }
        if self.sessions.is_null() {
            return if self.error.is_some() {
                page
            } else {
                page.child(note(k, "Loading sessions…"))
            };
        }
        if rows(&self.sessions).is_empty() {
            return page.child(ui.empty(
                "No sessions in this office",
                "Refresh after starting a session in the office folder.",
            ));
        }
        let session = rows(&self.sessions)
            .iter()
            .find(|item| item["id"] == self.session);
        let label = session
            .map(|item| field(item, "label"))
            .unwrap_or("Choose session");
        let current = if self.picker {
            "Close session list".into()
        } else {
            shorten(label, if ui.width < 700. { 26 } else { 38 })
        };
        let mut bar = flow().key("ctx:toolbar").child(note(k, "Session")).child(
            Button::new(current)
                .control_size(rune_kit_core::ControlSize::Large)
                .leading_with(|c| icon(&icons::CHEVRON_DOWN, 16.).color(c))
                .on_press(ui.action(|s: &mut OpenCode, _| s.context.picker = !s.context.picker))
                .build(k)
                .key("ctx:session")
                .label(format!("Choose session: {label}")),
        );
        if let Some(item) = session {
            let model = self.summary["model"]
                .as_str()
                .or(item["model"].as_str())
                .unwrap_or("Model unknown");
            bar = bar.child(mono(k, model).grow(1.));
        }
        if self.picker {
            return page.child(bar).child(self.choices(ui));
        }
        if self.inspector.is_some() {
            bar = bar.child(
                Button::new("Back to overview")
                    .control_size(rune_kit_core::ControlSize::Large)
                    .on_press(Self::back(ui))
                    .build(k)
                    .key("ctx:back"),
            );
        } else if !self.summary.is_null() {
            bar = bar.child(
                Button::new("Inspect prompt")
                    .control_size(rune_kit_core::ControlSize::Large)
                    .variant(ButtonVariant::Submit)
                    .on_press(Self::inspect(ui, "ctx:inspect".into(), None))
                    .build(k)
                    .key("ctx:inspect"),
            );
        }
        page = page.child(bar);
        if self.error.is_some() {
            return page;
        }
        if self.summary.is_null() {
            return page.child(note(k, "Loading session context…"));
        }
        if let Some(inspector) = &self.inspector {
            return page.child(inspector.view(ui).key("ctx:inspector"));
        }
        page.child(
            scroll(format!("ctx:overview:{}", self.session))
                .gap(20.)
                .child(overview::view(ui, &self.summary)),
        )
    }
    fn choices(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut list = scroll("ctx:sessions")
            .gap(3.)
            .child(note(k, "Recent root sessions · times in UTC"));
        for item in rows(&self.sessions) {
            let id = field(item, "id").to_owned();
            let label = format!(
                "{}{} · {}",
                field(item, "label"),
                if item["active"] == true { " · Active" } else { "" },
                id
            );
            list = list.child(
                choice(
                    k,
                    format!("ctx:{id}"),
                    label.clone(),
                    id == self.session,
                    ui.action(move |s: &mut OpenCode, _| {
                        s.context.select(id.clone());
                        s.focus = Some("ctx:session".into());
                    }),
                )
                .child(note(k, label).color(k.c.text_base))
                .child(mono(k, field(item, "model"))),
            );
        }
        list
    }
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn shorten(s: &str, n: usize) -> String {
    match s.char_indices().nth(n) {
        Some((end, _)) => format!("{}…", &s[..end]),
        None => s.to_owned(),
    }
}

fn scroll(key: impl Into<String>) -> El {
    col()
        .key(key.into())
        .grow(1.)
        .shrink()
        .w_full()
        .scroll(ScrollSpec { stick_bottom: false })
}

fn choice(k: &Kit, key: String, label: String, selected: bool, action: rune::TxHandler) -> El {
    let item = col()
        .key(key)
        .w_full()
        .padding(9.)
        .gap(4.)
        .radius(7.)
        .role("button")
        .label(label)
        .focusable(true)
        .a11y_selected(selected)
        .focus_ring(2., -2., k.c.border_focus)
        .hover(k.c.hover)
        .press(k.c.pressed)
        .on_press(action);
    if selected {
        item.fill(k.c.text_accent.alpha(0.14))
    } else {
        item
    }
}

fn number(value: &Value) -> String {
    value.as_i64().map(group).unwrap_or_else(|| "—".into())
}

fn group(n: i64) -> String {
    let s = n.unsigned_abs().to_string();
    let mut out = if n < 0 { "−".to_owned() } else { String::new() };
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}
