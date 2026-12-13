use super::*;
use search::Search;

const SECTIONS: [(&str, &str); 3] = [
    ("system", "System"),
    ("first-turn", "First user turn"),
    ("tools", "Tool definitions"),
];

#[derive(Default)]
pub(super) struct Inspector {
    pub(super) back: String,
    pub(super) index: Value,
    owner: Option<(String, String)>,
    section: &'static str,
    selected: String,
    pub(super) body: Option<String>,
    pub(super) search: Search,
    listing: bool,
}

fn kind(item: &Value) -> String {
    match field(item, "kind") {
        "instruction entry" => "Plugin entry".into(),
        "skill advertisement" => "Skill listing".into(),
        "catalog line" => "Tool catalog".into(),
        "skill attachment" => "Attached skill · Added".into(),
        "loaded skill" => "Loaded skill · Added".into(),
        "synthetic addition" => "Added by OpenCode".into(),
        "attachment" => "Submitted file".into(),
        other => capital(other),
    }
}

fn size(item: &Value) -> String {
    item["estimatedTokens"]
        .as_i64()
        .map(|n| format!("~{}", group(n)))
        .unwrap_or_else(|| "—".into())
}

impl Inspector {
    pub(super) fn new(back: String, owner: Option<(String, String)>) -> Self {
        Self {
            back,
            owner,
            section: "system",
            ..Self::default()
        }
    }

    fn parts(&self, section: &str) -> &[Value] {
        if section == "first-turn" {
            rows(&self.index["firstTurn"]["contributions"])
        } else {
            rows(&self.index[section])
        }
    }

    fn list(&self) -> Vec<&Value> {
        self.parts(self.section)
            .iter()
            .filter(|item| {
                self.section == "first-turn"
                    || self
                        .owner
                        .as_ref()
                        .is_none_or(|(name, scope)| item["owner"] == *name && item["scope"] == *scope)
            })
            .collect()
    }

    fn current(&self) -> Option<&Value> {
        self.parts(self.section)
            .iter()
            .find(|item| item["id"] == self.selected)
    }

    pub(super) fn load(&mut self, data: Value) -> bool {
        self.index = data;
        if SECTIONS.iter().any(|(section, _)| {
            self.parts(section)
                .iter()
                .any(|item| item["section"] != *section || !item["id"].as_str().is_some_and(safe_id))
        }) {
            return false;
        }
        if self.list().is_empty() && !self.parts("tools").is_empty() {
            self.section = "tools";
        }
        self.select(self.section, None);
        true
    }

    fn select(&mut self, section: &'static str, id: Option<String>) {
        self.section = section;
        self.selected = id.unwrap_or_else(|| {
            self.list()
                .first()
                .map(|i| field(i, "id").to_owned())
                .unwrap_or_default()
        });
        self.body = None;
        self.search = Search::default();
        self.listing = false;
    }

    pub(super) fn pending(&self) -> Option<String> {
        (self.body.is_none() && self.current()?["text"] == "available").then(|| self.selected.clone())
    }

    pub(super) fn show(&mut self, mut data: Value) -> bool {
        if self.current() != Some(&data["contribution"]) || data["availability"] != "available" {
            return false;
        }
        if let Value::String(text) = data["text"].take() {
            self.body = Some(text);
            true
        } else {
            false
        }
    }

    fn go(ui: &Ui, section: &'static str, id: Option<String>) -> rune::TxHandler {
        ui.action(move |s: &mut OpenCode, _| {
            if let Some(i) = s.context.inspector.as_mut() {
                if i.section == section && id.as_deref() == Some(&i.selected) {
                    i.listing = false;
                    return;
                }
                s.context.revision += 1;
                i.select(section, id.clone());
                s.focus = Some(format!("ctx:{section}"));
            }
        })
    }

    pub(super) fn view(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut head = flow().gap(4.).key("ctx:sections");
        for (section, label) in SECTIONS {
            let active = self.section == section;
            let mut tab = Button::new(label)
                .variant(ButtonVariant::Ghost)
                .pressed(active)
                .on_press(Self::go(ui, section, None))
                .build(k)
                .key(format!("ctx:{section}"));
            if active {
                tab = tab.border_sides([0., 0., 2., 0.], k.c.text_accent);
            }
            head = head.child(tab);
        }
        let narrow = ui.width < 700.;
        if self.body.is_some() && !(narrow && self.listing) {
            head = head.child(spacer()).child(self.search.view(ui));
        }
        let mut page = stack().grow(1.).shrink().gap(14.).child(rule(k)).child(head);
        if self.index.is_null() {
            return page.child(note(k, "Loading sections…"));
        }
        if self.section == "first-turn" && self.index["firstTurn"]["state"] != "available" {
            let turn = &self.index["firstTurn"];
            page = page.child(
                note(
                    k,
                    format!("First turn {} · {}", field(turn, "state"), field(turn, "reason")),
                )
                .color(k.c.warning.fg),
            );
        }
        let items = self.list();
        if items.is_empty() {
            if let Some((name, _)) = &self.owner
                && self.section != "first-turn"
            {
                let section = self.section;
                return page
                    .child(note(k, format!("No contributions from {name} in this section.")))
                    .child(link(
                        ui,
                        "ctx:all",
                        "Inspect all owners",
                        ui.action(move |s: &mut OpenCode, _| {
                            if let Some(i) = s.context.inspector.as_mut() {
                                s.context.revision += 1;
                                i.owner = None;
                                i.select(section, None);
                            }
                        }),
                    ));
            }
            return page.child(note(k, "No contributions here for this selection."));
        }
        if narrow {
            let button = ui.button(
                "ctx:toggle",
                if self.listing {
                    "Back to text"
                } else {
                    "Browse contributions"
                },
                ui.action(|s: &mut OpenCode, _| {
                    if let Some(i) = s.context.inspector.as_mut() {
                        i.listing = !i.listing;
                    }
                }),
            );
            page.child(button).child(if self.listing {
                self.rail(ui, &items)
            } else {
                self.detail(ui)
            })
        } else {
            let width = (ui.width * 0.28).clamp(220., 300.);
            page.child(
                row()
                    .w_full()
                    .grow(1.)
                    .shrink()
                    .gap(22.)
                    .child(
                        col()
                            .w(width)
                            .pr(16.)
                            .border_sides([0., 1., 0., 0.], k.c.border_muted)
                            .child(self.rail(ui, &items)),
                    )
                    .child(col().grow(1.).shrink().child(self.detail(ui))),
            )
        }
    }

    fn rail(&self, ui: &Ui, items: &[&Value]) -> El {
        let k = ui.kit;
        let turn = self.section == "first-turn";
        let owner = self.owner.as_ref().filter(|_| !turn);
        let heading = owner
            .map(|(name, _)| name.as_str())
            .unwrap_or(match self.section {
                "first-turn" => "Turn 1",
                "tools" => "Definitions",
                _ => "All instructions",
            });
        let total = items
            .iter()
            .map(|v| v["estimatedTokens"].as_i64())
            .sum::<Option<i64>>();
        let mut row_title = flow().child(title(k, heading).grow(1.));
        if let Some(total) = total {
            row_title = row_title.child(mono(k, format!("~{} tokens", group(total))));
        }
        let count = items.len();
        let description = if turn {
            let skills = items
                .iter()
                .filter(|i| matches!(i["kind"].as_str(), Some("skill attachment" | "loaded skill")))
                .count();
            let files = items.iter().filter(|i| i["kind"] == "attachment").count();
            format!(
                "{} · {} · {}",
                plural(count, "part"),
                plural(skills, "skill"),
                plural(files, "file")
            )
        } else {
            format!("{} · in prompt order", plural(count, "contribution"))
        };
        let mut rail = scroll(format!("ctx:list:{}", self.section))
            .gap(7.)
            .child(row_title)
            .child(note(k, description));
        for item in items {
            let id = field(item, "id");
            let active = self.selected == id;
            let label = format!("{}  {}", position(item), kind(item));
            let name = field(item, "name");
            rail = rail.child(
                choice(
                    k,
                    format!("ctx:item:{id}"),
                    format!("{label} · {name}"),
                    active,
                    Self::go(ui, self.section, Some(id.to_owned())),
                )
                .child(
                    row()
                        .w_full()
                        .items_center()
                        .gap(5.)
                        .child(note(k, label).font(k.ty.ui_medium).grow(1.).color(if active {
                            k.c.text_accent
                        } else {
                            k.c.text_strong
                        }))
                        .child(mono(k, size(item))),
                )
                .child(note(k, format!("{} · {name}", capital(field(item, "origin"))))),
            );
        }
        rail = rail
            .child(rule(k))
            .child(strong(k, if turn { "Source" } else { "Ownership" }));
        if let Some(item) = self.current() {
            rail = rail.child(note(k, ownership(item)));
        }
        if turn {
            rail.child(link(
                ui,
                "ctx:system-link",
                "View system instructions",
                Self::go(ui, "system", None),
            ))
        } else {
            rail.child(link(
                ui,
                "ctx:totals",
                "Back to package totals",
                Context::back(ui),
            ))
        }
    }

    fn neighbor(&self, ui: &Ui, item: &Value) -> El {
        let k = ui.kit;
        let label = format!("{}  {} · {}", position(item), kind(item), field(item, "name"));
        if self.section != "first-turn" {
            return row()
                .w_full()
                .items_center()
                .gap(8.)
                .py(4.)
                .child(note(k, label).grow(1.))
                .child(mono(k, format!("{} tokens", size(item))));
        }
        let id = field(item, "id");
        choice(
            k,
            format!("ctx:part:{id}"),
            label.clone(),
            false,
            Self::go(ui, self.section, Some(id.into())),
        )
        .border(1., k.c.border_muted)
        .padding(14.)
        .child(
            flow()
                .child(strong(k, label).grow(1.))
                .child(mono(k, format!("{} tokens", size(item)))),
        )
        .child(note(k, format!("{} · Select to inspect", field(item, "parent"))))
    }

    fn detail(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let Some(item) = self.current() else {
            return note(k, "Select a contribution.");
        };
        let (name, description) = match self.section {
            "first-turn" => (
                "First user message",
                "User role · Stored messages in OpenCode order",
            ),
            "tools" => ("Tool definitions", "Current definitions exposed in the prompt"),
            _ => ("System instructions", "System role · Reconstructed order"),
        };
        let mut detail = scroll("ctx:reader")
            .gap(12.)
            .child(
                title(k, name)
                    .key(format!("ctx:selected:{}", self.selected))
                    .on_mount_handler(rune::TxHandler::from_erased(|_, tx| {
                        tx.scroll_to_instant("ctx:reader", 0., 0.)
                    })),
            )
            .child(note(
                k,
                format!(
                    "{description} · Part {} of {}",
                    position(item),
                    self.parts(self.section).len()
                ),
            ));
        let parts = self.parts(self.section);
        let at = parts.iter().position(|v| v["id"] == self.selected).unwrap();
        if at > 0 {
            detail = detail.child(self.neighbor(ui, &parts[at - 1]));
        }
        let mut selected = col()
            .w_full()
            .padding(15.)
            .gap(9.)
            .radius(8.)
            .fill(k.c.text_accent.alpha(0.13))
            .border(1., k.c.text_accent)
            .child(
                flow()
                    .child(
                        strong(
                            k,
                            format!("{}  {} · {}", position(item), kind(item), field(item, "name")),
                        )
                        .color(k.c.text_accent)
                        .grow(1.),
                    )
                    .child(
                        mono(
                            k,
                            format!(
                                "{} {} · {} tokens",
                                number(&item["chars"]),
                                if item["kind"] == "attachment" {
                                    "bytes"
                                } else {
                                    "chars"
                                },
                                size(item)
                            ),
                        )
                        .color(k.c.text_accent),
                    ),
            )
            .child(note(
                k,
                format!(
                    "{} · {}",
                    field(item, "parent"),
                    match field(item, "origin") {
                        "reconstructed" => "Stored entry · Current renderer",
                        "current" => "Current definition",
                        "stored" => "Stored message",
                        _ => "Origin unknown",
                    }
                ),
            ));
        if ui.width < 700. {
            selected = selected.child(note(k, ownership(item)));
        }
        selected = selected.child(match &self.body {
            Some(body) => self.search.render(k, body),
            None => note(
                k,
                match field(item, "text") {
                    "available" => "Loading selected text…",
                    "empty" => "Empty text",
                    _ if item["kind"] == "attachment" => "File metadata only. Contents are not available.",
                    _ => "Text unavailable",
                },
            ),
        });
        detail = detail.child(selected);
        for id in rows(&item["related"]).iter().filter_map(Value::as_str) {
            let section = if self.section == "first-turn" {
                "system"
            } else {
                "first-turn"
            };
            if let Some(target) = self.parts(section).iter().find(|v| v["id"] == id) {
                if section == "system"
                    && self
                        .owner
                        .as_ref()
                        .is_some_and(|(name, scope)| target["owner"] != *name || target["scope"] != *scope)
                {
                    continue;
                }
                let label = if section == "system" {
                    "View skill listing"
                } else {
                    "Inspect the attached skill"
                };
                if section == "system" {
                    detail = detail.child(link(
                        ui,
                        &format!("ctx:related:{id}"),
                        label,
                        Self::go(ui, section, Some(id.to_owned())),
                    ));
                    continue;
                }
                detail = detail
                    .child(rule(k))
                    .child(strong(k, "Loaded in the first user turn"))
                    .child(note(
                        k,
                        format!(
                            "{} · {} tokens · The listing and the loaded body are counted separately.",
                            field(target, "name"),
                            size(target)
                        ),
                    ))
                    .child(link(
                        ui,
                        &format!("ctx:related:{id}"),
                        label,
                        Self::go(ui, section, Some(id.to_owned())),
                    ));
            }
        }
        if let Some(next) = parts.get(at + 1) {
            detail = detail.child(self.neighbor(ui, next));
        }
        detail.child(rule(k)).child(note(k,match self.section {
            "first-turn"=>"User-role additions and submitted parts are outside the initial estimate.",
            "tools"=>"Only visible definitions are counted. Hidden tool inventory is excluded.",
            _=>"OpenCode rebuilds these instructions with today’s definitions. The provider request was not recorded.",
        }))
    }
}

fn plural(count: usize, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}

fn ownership(item: &Value) -> String {
    format!(
        "{} · {} · {}",
        field(item, "owner"),
        capital(field(item, "confidence")),
        field(item, "evidence")
    )
}

fn position(item: &Value) -> String {
    item["order"]
        .as_u64()
        .map(|n| (n + 1).to_string())
        .unwrap_or_else(|| "—".into())
}
