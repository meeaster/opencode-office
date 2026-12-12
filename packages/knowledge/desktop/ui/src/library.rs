use super::*;

const TABS: [&str; 4] = ["Articles", "Sources", "Evidence", "Daily review"];

fn highlight(element: El, k: &Kit, body: &str, query: &str) -> El {
    if query.is_empty() {
        return element;
    }
    let folded = body.to_lowercase();
    if folded.len() != body.len() {
        return element;
    }
    let matches = folded
        .match_indices(query)
        .filter_map(|(pos, _)| {
            body.get(pos..pos + query.len()).map(|_| {
                rune::Span::new(pos, pos + query.len())
                    .bg(k.c.text_accent.alpha(0.26), 1.)
                    .bold()
            })
        })
        .collect::<Vec<_>>();
    if matches.is_empty() {
        element
    } else {
        element.spans(matches)
    }
}

fn provenance(doc: &Value) -> String {
    match s(&doc["type"]) {
        "Evidence" => count_label(doc["origins"].as_u64().unwrap_or_default() as usize, "origin"),
        "Source" => s(&doc["kind"]).to_owned(),
        _ if doc["legacy"] == true => "Legacy".into(),
        _ if doc["missingReferences"] == true => "No references file".into(),
        _ if doc["issue"].is_string() => "References unreadable".into(),
        _ => {
            let n = rows(&doc["refs"]).iter().filter(|r| r["entry"] == true).count();
            count_label(n, "reference")
        }
    }
}

impl Knowledge {
    pub(super) fn catalog(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut tabs = flow();
        for (i, name) in TABS.iter().enumerate() {
            let active = i == self.tab;
            let tab = button(
                ui,
                name,
                name,
                ui.action(move |page: &mut Self, _| {
                    if page.tab != i {
                        page.tab = i;
                        page.query = Default::default();
                        page.limit = 0;
                        page.window = None;
                    }
                    if i == 3 && page.review.is_null() {
                        page.review_dirty = true;
                    }
                }),
            )
            .checked(active);
            tabs = tabs.child(if active {
                tab.border_sides([0., 0., 2., 0.], k.c.text_accent)
            } else {
                tab
            });
        }
        if self.pending.is_some() {
            tabs = tabs.child(el().grow(1.)).child(ui.button(
                "accept",
                "Update library",
                ui.action(|p: &mut Self, _| p.accept()),
            ));
        }
        let mut page = col()
            .w_full()
            .grow(1.)
            .shrink()
            .gap(12.)
            .child(tabs)
            .child(rule(k));
        if self.tab == 3 {
            return page.child(self.reviews(ui));
        }
        let name = TABS[self.tab].to_lowercase();
        let query = self.query.borrow().text.trim().to_lowercase();
        let field = rune::text_input(&self.query.borrow(), k.ty.body)
            .single_line()
            .label(format!("Search {name}"))
            .placeholder(format!("Search {name}"), k.c.text_muted)
            .color(k.c.text_base)
            .w(276.)
            .max_w_frac(1.)
            .h(38.)
            .py(8.)
            .px(12.)
            .radius(7.)
            .focus_ring(2., 1., k.c.border_focus)
            .border(1., k.c.border_muted)
            .fill(k.c.bg_deep);
        let tab = self.tab;
        let category = ["Article", "Source", "Evidence"][tab];
        let clear = ui.action(|page: &mut Self, _| {
            page.query = Default::default();
            page.focus = Some("search".into());
        });
        let open = ui.action(move |page: &mut Self, _| {
            let query = page.query.borrow().text.trim().to_lowercase();
            if let Some((_, doc)) = rows(&page.library["items"])
                .iter()
                .enumerate()
                .find(|(i, doc)| doc["type"] == category && page.search[*i].contains(&query))
            {
                let target = Location::new(if tab == 0 { Screen::Read } else { Screen::Record }, doc);
                page.navigate("search", target);
            }
        });
        let keys = self.query.clone();
        let paste = self.query.clone();
        // Page actions erase the concrete Rune host, so route editing through Rune’s erased key handlers.
        let input = col()
            .key("search")
            .role("text-input")
            .a11y_value(self.query.borrow().text.clone())
            .label(format!("Search {name}"))
            .focus_ring(2., 1., k.c.border_focus)
            .child(field.a11y_hidden())
            .child(
                el().a11y_hidden()
                    .absolute(0., 0.)
                    .w_full()
                    .h_full()
                    .on_press(ui.action(|p: &mut Self, _| p.focus = Some("search".into()))),
            )
            .focusable(true)
            .on_press(ui.action(|p: &mut Self, _| p.focus = Some("search".into())))
            .on_key_preview_handler(rune::KeyHandler::from_erased(move |state, event, tx| {
                if matches!(event.key, rune::Key::Tab) {
                    return false;
                }
                if event.is_command('v') {
                    tx.request_paste();
                    return true;
                }
                if matches!(event.key, rune::Key::Escape) {
                    if keys.borrow().text.is_empty() {
                        return false;
                    }
                    clear.call(state, tx);
                    return true;
                }
                if matches!(event.key, rune::Key::Enter) {
                    open.call(state, tx);
                    return true;
                }
                let mut edit = keys.borrow_mut();
                edit.set_single_line(true);
                let before = edit.text.clone();
                if let Some(copy) = edit.key(event, None).copy {
                    tx.copy(copy);
                }
                if edit.text != before {
                    tx.scroll_to_instant(format!("library:{tab}"), 0., 0.);
                }
                true
            }))
            .on_paste_handler(rune::PasteHandler::from_erased(move |_, value, tx| {
                let mut edit = paste.borrow_mut();
                edit.set_single_line(true);
                edit.paste(value);
                tx.scroll_to_instant(format!("library:{tab}"), 0., 0.);
            }));
        let mut header = flow()
            .child(title(k, &format!("All {name}"), 21.))
            .child(el().grow(1.))
            .child(input);
        if !query.is_empty() {
            header = header.child(button(
                ui,
                "clear",
                "Clear",
                ui.action(|page: &mut Self, _| {
                    page.query = Default::default();
                    page.focus = Some("search".into());
                }),
            ));
        }
        page = page.child(header);
        if self.library.is_null() {
            return if self.error.is_none() {
                page.child(note(k, "Loading articles…"))
            } else {
                page
            };
        }
        let mut list = self.scroll(format!("library:{}", self.tab)).gap(0.);
        for error in rows(&self.library["errors"]) {
            list = list.child(ui.error(&format!("Cannot read {}", s(error))));
        }

        let mut count = 0;
        let mut citations = HashMap::<&str, usize>::new();
        let limit = self.limit.max(40);
        for (i, doc) in rows(&self.library["items"]).iter().enumerate() {
            if doc["type"] != category || !self.search[i].contains(&query) {
                continue;
            }
            count += 1;
            if !query.is_empty() {
                for path in rows(&doc["refs"])
                    .iter()
                    .filter_map(|r| r["target"].as_str())
                    .collect::<BTreeSet<_>>()
                {
                    *citations.entry(path).or_default() += 1;
                }
            }
            if count > limit {
                continue;
            }
            let label = s(&doc["title"]);
            let mut details =
                col()
                    .grow(1.)
                    .shrink()
                    .gap(5.)
                    .child(highlight(title(k, label, 15.), k, label, &query));
            let mut detail = s(&doc["description"]);
            if !query.is_empty() {
                if let Some(found) = rows(&doc["sections"])
                    .iter()
                    .flat_map(|r| std::iter::once(s(&r["heading"])).chain(s(&r["body"]).lines()))
                    .find(|line| line.to_lowercase().contains(&query))
                {
                    detail = found;
                } else if s(&doc["path"]).to_lowercase().contains(&query) {
                    detail = s(&doc["path"]);
                }
            }
            if !detail.is_empty() {
                let line = highlight(note(k, detail).w_full(), k, detail, &query);
                details = details.child(line);
            }
            let date = if s(&doc["date"]).is_empty() {
                "Undated"
            } else {
                s(&doc["date"])
            };
            let mut content = row().items_center().w_full().gap(14.).child(details);
            if ui.width > 580. {
                content = content.child(note(k, provenance(doc)).w(125.));
            }
            content = content
                .child(note(k, date).w(100.))
                .child(icon(&icons::CHEVRON_RIGHT, 16.).color(k.c.icon_muted));
            let key = format!("open:{}", s(&doc["path"]));
            let target = Location::new(
                if self.tab == 0 {
                    Screen::Read
                } else {
                    Screen::Record
                },
                doc,
            );
            list = list
                .child(
                    clickable(
                        k,
                        &key,
                        format!("{category}: {} · {date}", s(&doc["title"])),
                        Self::go(ui, &key, target),
                    )
                    .w_full()
                    .py(16.)
                    .px(4.)
                    .child(content),
                )
                .child(rule(k));
        }
        if count == 0 {
            if !query.is_empty() {
                list = list.child(ui.empty("No matches", "Try another search or clear the filter."));
            } else if rows(&self.library["errors"]).is_empty() {
                list = list.child(ui.empty(
                    &format!("No {name} yet"),
                    "Knowledge files appear here when added.",
                ));
            }
        } else if count > limit {
            list = list.child(button(
                ui,
                "more",
                "Show more",
                ui.action(move |p: &mut Self, _| p.limit = limit + 40),
            ));
        }
        if let Some((path, n)) = citations
            .into_iter()
            .filter(|(path, n)| *n > 1 && !self.doc(path).is_null())
            .max_by_key(|(path, n)| (*n, *path))
        {
            let doc = self.doc(path);
            page = page.child(
                clickable(
                    k,
                    "shared",
                    format!(
                        "Shared {}: {} · cited by {n} matches",
                        s(&doc["type"]),
                        s(&doc["title"])
                    ),
                    Self::go(ui, "shared", Location::new(Screen::Uses, doc)),
                )
                .w_full()
                .py(6.)
                .child(flow().child(mark(k, doc)).child(
                    note(k, format!("{} · cited by {n} matches", s(&doc["title"]))).color(k.c.text_accent),
                )),
            );
        }
        let mut labels = row()
            .w_full()
            .gap(14.)
            .px(4.)
            .child(note(k, count_label(count, &category.to_lowercase())).grow(1.));
        if ui.width > 580. {
            labels = labels.child(note(k, ["Provenance", "Kind", "Origins"][self.tab]).w(125.));
        }
        page.child(labels.child(note(k, ["Updated", "Occurred", "Observed"][self.tab]).w(130.)))
            .child(list)
    }
}
