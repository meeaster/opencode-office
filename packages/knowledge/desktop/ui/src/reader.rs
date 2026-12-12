use super::*;
use rune::{LineCap, Shape, canvas_with};

fn supports(reference: &Value, section: &Value, i: usize) -> bool {
    if reference["entry"] != true {
        return false;
    }
    let headings = rows(&reference["supports"]);
    if headings.is_empty() {
        i == 0
    } else {
        i != 0 && headings.contains(&section["heading"])
    }
}

fn section_text(k: &Kit, section: &Value) -> El {
    let mut body = col().w_full().gap(9.);
    if let Some(name) = section["heading"].as_str().filter(|name| !name.is_empty()) {
        body = body.child(title(k, name, 20.).selectable(true));
    }
    if let Some(source) = section["body"].as_str().filter(|src| !src.trim().is_empty()) {
        body = body.child(markdown(k, source.trim_end()));
    }
    body
}

fn connector(k: &Kit, doc: &Value) -> El {
    let color = match s(&doc["type"]) {
        "Source" => k.c.warning.fg,
        "Evidence" => k.c.info.fg,
        _ => k.c.text_accent,
    };
    canvas_with(move |[w, _], _| {
        let x = w - 5.;
        Shape::new()
            .stroke_svg(
                &format!("M0 12 C{} 12 {} 36 {x} 36", w * 0.45, w * 0.55),
                1.4,
                LineCap::Round,
                color,
            )
            .stroke(
                (0..=24)
                    .map(|i| {
                        let a = i as f32 * std::f32::consts::TAU / 24.;
                        [x + a.cos() * 3.5, 36. + a.sin() * 3.5]
                    })
                    .collect::<Vec<_>>(),
                1.7,
                color,
            )
    })
    .w(54.)
    .h(44.)
}

fn metadata(k: &Kit, doc: &Value) -> El {
    let date = s(&doc["date"]);
    let mut line = flow().child(mark(k, doc));
    if !s(&doc["kind"]).is_empty() {
        line = line.child(note(k, s(&doc["kind"])));
    }
    if !date.is_empty() {
        let label = match s(&doc["type"]) {
            "Evidence" => "Observed",
            "Source" => "Occurred",
            _ => "Updated",
        };
        line = line.child(note(k, format!("{label} {date}")));
    }
    line
}

impl Knowledge {
    pub(super) fn link_row(&self, ui: &Ui, key: &str, relation: &str, doc: &Value, target: Location) -> El {
        let k = ui.kit;
        let name = s(&doc["title"]);
        let mut link = clickable(
            k,
            key,
            format!("{relation}: {} · {name}", s(&doc["type"])),
            Self::go(ui, key, target),
        )
        .w_full()
        .gap(6.)
        .py(5.)
        .px(3.);
        if doc["type"] != "Article" {
            link = link.child(metadata(k, doc));
        }
        link = link.child(title(k, name, 15.));
        if !s(&doc["description"]).is_empty() {
            link = link.child(note(k, s(&doc["description"])));
        }
        link
    }

    pub(super) fn reader(&self, ui: &Ui, doc: &Value) -> El {
        let k = ui.kit;
        let refs = rows(&doc["refs"]);
        let wide = ui.width >= 730. && !self.here.quiet;
        let width = (ui.width * 0.29).clamp(210., 310.);
        let mut body = col()
            .w_full()
            .gap(22.)
            .child(title(k, s(&doc["title"]), 30.).selectable(true))
            .child(metadata(k, doc));
        if !s(&doc["description"]).is_empty() {
            body = body.child(
                text(s(&doc["description"]).to_owned())
                    .font(k.ty.body)
                    .color(k.c.text_base)
                    .w_full()
                    .wrap_anywhere()
                    .selectable(true),
            );
        }
        if let Some(issue) = doc["issue"].as_str() {
            body = body.child(if doc["missingReferences"] == true {
                note(k, issue).selectable(true)
            } else {
                ui.error(issue).wrap_anywhere()
            });
        }
        let mut occurrences = HashMap::new();
        for (i, section) in rows(&doc["sections"]).iter().enumerate() {
            let matches: Vec<_> = refs
                .iter()
                .enumerate()
                .filter(|(_, r)| supports(r, section, i))
                .collect();
            if matches.is_empty()
                && s(&section["heading"]).is_empty()
                && s(&section["body"]).trim().is_empty()
            {
                continue;
            }
            let heading = s(&section["heading"]);
            let occurrence = occurrences.entry(heading).or_insert(0);
            *occurrence += 1;
            let anchor = format!("section:{occurrence}:{heading}");
            let mut prose = section_text(k, section);
            if i == 0 && !matches.is_empty() && !self.here.quiet {
                prose = prose.child(note(k, "Whole article"));
            }
            if let Some((path, heading)) = &self.here.passage
                && path == &self.here.path
                && heading == s(&section["heading"])
                && *occurrence == 1
            {
                prose = prose
                    .key("cited-section")
                    .focusable(true)
                    .focus_ring(2., 1., k.c.border_focus);
            }
            if self.here.quiet {
                prose = prose.max_w(740.);
            }
            if self.here.quiet || matches.is_empty() {
                let width = if wide { ui.width - width - 90. } else { ui.width };
                body = body.child(col().key(anchor).w_full().max_w(width).child(prose));
                continue;
            }
            let mut notes = col().gap(10.);
            let expanded = self.here.expanded.contains(&i);
            for &(n, r) in matches.iter().take(if expanded { usize::MAX } else { 2 }) {
                let target = self.doc(s(&r["target"]));
                let card = if target.is_null() {
                    note(k, s(&r["line"])).selectable(true)
                } else {
                    self.link_row(
                        ui,
                        &format!("note:{i}:{n}"),
                        "Supporting",
                        target,
                        Location::new(Screen::Record, target).compare(doc, i),
                    )
                };
                notes = notes.child(if wide {
                    row()
                        .w_full()
                        .gap(12.)
                        .child(connector(k, target))
                        .child(col().w(width).child(card))
                } else {
                    card
                });
            }
            if matches.len() > 2 {
                notes = notes.child(button(
                    ui,
                    &format!("expand:{i}"),
                    if expanded {
                        "Show fewer".into()
                    } else {
                        format!("Show {}", count_label(matches.len() - 2, "more reference"))
                    }
                    .as_str(),
                    ui.action(move |page: &mut Self, _| {
                        if !page.here.expanded.remove(&i) {
                            page.here.expanded.insert(i);
                        }
                    }),
                ));
            }
            body = body.child(if wide {
                row()
                    .key(anchor)
                    .w_full()
                    .gap(14.)
                    .child(col().grow(1.).shrink().child(prose))
                    .child(notes.w(width + 66.))
            } else {
                col()
                    .key(anchor)
                    .w_full()
                    .gap(8.)
                    .child(prose)
                    .child(notes.w_full())
            });
        }
        let mut links = flow()
            .child(self.nav(
                ui,
                "connections",
                "Article connections",
                Location::new(Screen::Atlas, doc),
            ))
            .child(self.nav(
                ui,
                "provenance",
                "View references",
                Location::new(Screen::References, doc),
            ))
            .child(el().grow(1.));
        for path in rows(&doc["links"]) {
            let linked = self.doc(s(path));
            if linked["type"] == "Article" {
                let key = format!("linked:{}", s(path));
                let name = s(&linked["title"]);
                links = links.child(
                    clickable(
                        k,
                        &key,
                        format!("Linked article: {name}"),
                        Self::go(ui, &key, Location::new(Screen::Read, linked)),
                    )
                    .max_w_frac(1.)
                    .padding(6.)
                    .child(note(k, format!("{name} →")).color(k.c.text_accent)),
                );
            }
        }
        body.child(rule(k))
            .child(links)
            .child(note(k, s(&doc["path"])).selectable(true))
    }

    pub(super) fn references(&self, ui: &Ui, doc: &Value) -> El {
        let k = ui.kit;
        let mut body = col()
            .w_full()
            .gap(15.)
            .child(title(k, s(&doc["title"]), 25.))
            .child(note(k, s(&doc["refPath"])).selectable(true));
        if let Some(issue) = doc["issue"].as_str() {
            return body.child(ui.error(issue));
        }
        if rows(&doc["refs"]).is_empty() {
            return body.child(note(k, "No references recorded."));
        }
        for (n, r) in rows(&doc["refs"]).iter().enumerate() {
            body = body.child(rule(k)).child(
                text(s(&r["line"]).to_owned())
                    .font(k.ty.body)
                    .color(k.c.text_base)
                    .wrap_anywhere()
                    .w_full()
                    .selectable(true),
            );
            let target = self.doc(s(&r["target"]));
            if target.is_null() {
                if r["target"].is_string() {
                    body = body.child(ui.error("Linked file unavailable."));
                }
                continue;
            }
            let mut dest = Location::new(
                if target["type"] == "Article" {
                    Screen::Read
                } else {
                    Screen::Record
                },
                target,
            );
            if let Some(i) = rows(&doc["sections"])
                .iter()
                .enumerate()
                .position(|(i, section)| supports(r, section, i))
            {
                dest = dest.compare(doc, i);
            }
            body = body.child(self.link_row(
                ui,
                &format!("ref:{n}"),
                if r["locator"] == true { "Via" } else { "Read" },
                target,
                dest,
            ));
        }
        body
    }

    pub(super) fn related(&self, ui: &Ui, doc: &Value) -> El {
        let k = ui.kit;
        let mut body = col().w_full().gap(15.).child(title(k, s(&doc["title"]), 25.));
        for (field, label) in [("incoming", "Links here"), ("links", "Linked from this article")] {
            body = body.child(rule(k)).child(title(k, label, 19.));
            let mut count = 0;
            for path in rows(&doc[field]) {
                let target = self.doc(s(path));
                if target.is_null() {
                    body = body.child(note(k, format!("Unavailable: {}", s(path))).selectable(true));
                } else if target["type"] == "Article" {
                    body = body.child(self.link_row(
                        ui,
                        &format!("{field}:{}", s(path)),
                        label,
                        target,
                        Location::new(Screen::Read, target),
                    ));
                    count += 1;
                }
            }
            if count == 0 {
                body = body.child(note(k, "No linked articles."));
            }
        }
        body
    }

    pub(super) fn uses(&self, ui: &Ui, doc: &Value) -> El {
        let k = ui.kit;
        let mut body = col()
            .w_full()
            .gap(20.)
            .child(metadata(k, doc))
            .child(title(k, s(&doc["title"]), 27.))
            .child(note(
                k,
                format!("Used in {}", count_label(rows(&doc["incoming"]).len(), "article")),
            ));
        if self
            .history
            .last()
            .is_some_and(|(from, _)| from.screen == Screen::Library)
        {
            body = body.child(self.nav(
                ui,
                "view-record",
                if doc["type"] == "Evidence" {
                    "Read evidence"
                } else {
                    "Read source"
                },
                Location::new(Screen::Record, doc),
            ));
        }
        for path in rows(&doc["incoming"]) {
            let article = self.doc(s(path));
            let mut passages = col().w_full().gap(14.);
            let mut found = false;
            for (i, section) in rows(&article["sections"]).iter().enumerate() {
                if rows(&article["refs"])
                    .iter()
                    .any(|r| r["target"] == doc["path"] && supports(r, section, i))
                {
                    found = true;
                    if i == 0 {
                        passages = passages.child(note(k, "Whole article"));
                    }
                    passages = passages.child(section_text(k, section));
                    let key = format!("context:{}:{i}", s(path));
                    passages = passages.child(self.nav(
                        ui,
                        &key,
                        "Read in context",
                        Location::new(Screen::Read, article).compare(article, i),
                    ));
                }
            }
            if !found {
                for r in rows(&article["refs"])
                    .iter()
                    .filter(|r| r["target"] == doc["path"])
                {
                    passages = passages.child(note(k, s(&r["line"])).selectable(true));
                }
            }
            let link = self.link_row(
                ui,
                s(path),
                "Read in context",
                article,
                Location::new(Screen::Read, article),
            );
            body = body.child(rule(k)).child(if ui.width >= 730. {
                row()
                    .w_full()
                    .gap(14.)
                    .child(col().w_frac(0.3).child(link))
                    .child(connector(k, doc))
                    .child(col().grow(1.).shrink().child(passages))
            } else {
                col().w_full().gap(8.).child(link).child(passages)
            });
        }
        body
    }

    pub(super) fn record_view(&self, ui: &Ui, doc: &Value) -> El {
        let k = ui.kit;
        let mut record = col()
            .w_full()
            .gap(16.)
            .child(metadata(k, doc))
            .child(title(k, s(&doc["title"]), 27.).selectable(true));
        if !s(&doc["description"]).is_empty() {
            record = record.child(note(k, s(&doc["description"])).selectable(true));
        }
        let n = rows(&doc["incoming"]).len();
        if n > 0 {
            record = record.child(self.nav(
                ui,
                "uses",
                &format!("Used in {n} article{}", if n == 1 { "" } else { "s" }),
                Location::new(Screen::Uses, doc),
            ));
        }
        if self.loaded(doc) {
            for section in rows(&self.here.record["sections"]) {
                record = record.child(section_text(k, section));
            }
        } else if let Some(error) = &self.failed {
            record = record.child(ui.error(error));
        } else {
            record = record.child(note(k, "Loading record…"));
        }
        record = record
            .child(rule(k))
            .child(note(k, s(&doc["path"])).selectable(true));
        let pane = self.scroll(format!("record:{}", self.here.path)).scroll_anchor();
        let Some((path, heading)) = &self.here.passage else {
            return pane.child(record);
        };
        let article = self.doc(path);
        let Some((i, section)) = rows(&article["sections"])
            .iter()
            .enumerate()
            .find(|(i, section)| {
                s(&section["heading"]) == heading
                    && rows(&article["refs"])
                        .iter()
                        .any(|r| r["target"] == doc["path"] && supports(r, section, *i))
            })
        else {
            return pane
                .child(note(k, "The original citation is no longer available."))
                .child(record);
        };
        let mut excerpt = section_text(k, section);
        if i == 0 {
            excerpt = excerpt.child(note(k, "Whole article"));
            if s(&section["body"]).trim().is_empty() {
                excerpt = excerpt.child(note(k, s(&article["description"])));
            }
        }
        let passage = col()
            .w_full()
            .gap(16.)
            .child(title(k, s(&article["title"]), 17.))
            .child(
                col()
                    .w_full()
                    .padding(12.)
                    .radius(6.)
                    .fill(k.c.text_accent.alpha(0.09))
                    .child(excerpt),
            );
        let mut others = col().w_full().gap(16.);
        let mut seen = BTreeSet::new();
        for (n, r) in rows(&article["refs"]).iter().enumerate() {
            let target = self.doc(s(&r["target"]));
            if target.is_null() || target["path"] == doc["path"] {
                continue;
            }
            if let Some(index) = rows(&article["sections"])
                .iter()
                .enumerate()
                .position(|(idx, section)| supports(r, section, idx))
            {
                if !seen.insert(s(&target["path"])) {
                    continue;
                }
                if seen.len() == 1 {
                    others = others.child(rule(k)).child(note(k, "Also in this article"));
                }
                others = others.child(self.link_row(
                    ui,
                    &format!("other:{n}"),
                    "Supporting",
                    target,
                    Location::new(Screen::Record, target).compare(article, index),
                ));
            }
        }
        if ui.width < 730. {
            return pane.child(passage).child(rule(k)).child(record).child(others);
        }
        row()
            .w_full()
            .grow(1.)
            .shrink()
            .gap(20.)
            .child(
                col().w(ui.width * 0.39).h_full().child(
                    self.scroll(format!("passage:{path}:{i}"))
                        .child(passage)
                        .child(others),
                ),
            )
            .child(el().w(1.).h_full().fill(k.c.border_muted))
            .child(col().grow(1.).shrink().h_full().child(pane.child(record)))
    }
}
