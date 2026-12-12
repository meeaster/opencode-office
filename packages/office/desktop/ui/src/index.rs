use super::*;

impl Packages {
    pub(super) fn index(&self, ui: &Ui, items: &[&Value], selected: &Value, width: f32) -> El {
        let k = ui.kit;
        let mut index = scroll(format!("packages-list:{}", self.filter.label())).w(width).pr(4.).gap(12.);
        if self.grouped() {
            let split = width >= 400.;
            let mut left = col().grow(1.).shrink().gap(14.);
            let mut right = col().grow(1.).shrink();
            for group in ["Core", "Local", "Remote", "Unknown", "Official"] {
                let members: Vec<_> = items.iter().copied().filter(|p| p["origin"] == group).collect();
                let Some(first) = members.first() else { continue };
                let mut section = col()
                    .w_full()
                    .child(
                        row()
                            .w_full()
                            .items_center()
                            .gap(8.)
                            .py(7.)
                            .child(label(k, origin(first)))
                            .child(note(k, members.len().to_string())),
                    )
                    .child(rule(k))
                    .child(el().h(4.));
                for p in members {
                    section =
                        section.child(self.item(ui, p, selected, if split { width / 2. } else { width }));
                }
                if split && group == "Official" {
                    right = right.child(section)
                } else {
                    left = left.child(section)
                }
            }
            return if split {
                index.child(
                    row()
                        .w_full()
                        .gap(if width < 550. { 12. } else { 22. })
                        .child(left.w(0.))
                        .child(right.w(0.)),
                )
            } else {
                index.child(left.w_full())
            };
        }
        let title = if !self.query.text.trim().is_empty() {
            "Search results".to_owned()
        } else if self.filter == Filter::Issues {
            "Issues".to_owned()
        } else {
            format!("{} packages", self.filter.label())
        };
        index = index.child(
            row()
                .items_center()
                .gap(10.)
                .py(6.)
                .child(text(title).font(TextStyle::new(20., 600.)).color(k.c.text_strong))
                .child(note(k, items.len().to_string())),
        );
        for p in items {
            index = index.child(self.item(ui, p, selected, width));
        }
        if self.filter == Filter::Remote || self.filter == Filter::Issues {
            index = index.child(rule(k));
            for problem in list(selected, "issues") {
                index = index.child(label(k, problem));
            }
            if selected["locked"].is_string()
                && selected["commit"] == selected["locked"]
                && selected["status"] == "Installed"
            {
                index = index.child(label(k, "The installed commit matches office.lock."));
            }
            if selected["repository"].is_string() {
                for (key, title) in
                    [("ref", "Requested ref"), ("locked", "Locked commit"), ("commit", "Installed commit")]
                {
                    index =
                        index.child(detail::fact(k, title, selected[key].as_str().unwrap_or("Unavailable")));
                }
            }
        }
        index
    }

    fn item(&self, ui: &Ui, p: &Value, selected: &Value, width: f32) -> El {
        let k = ui.kit;
        let active = name(p) == name(selected);
        let required = list(selected, "dependencies").any(|d| d == name(p));
        let problem = Filter::Issues.includes(p);
        let page = list(p, "contributions").any(|c| c == "Desktop page");
        let badge = if problem {
            value(p, "status")
        } else if required {
            "Requires"
        } else if page {
            "Page"
        } else {
            ""
        };
        let glyph = if required || p["origin"] == "Remote" {
            &icons::LINK
        } else if p["origin"] == "Local" {
            &icons::FOLDER
        } else {
            &icons::CUBE
        };
        let id = name(p).to_owned();
        let narrow = ui.width < 550.;
        let mut line = control(k, format!("package:{id}"), format!("{id} {badge}"))
            .w_full()
            .gap(7.)
            .px(if width < 260. { 5. } else { 10. })
            .checked(active)
            .on_press(ui.action(move |s: &mut Self, _| s.select(&id, narrow)));
        if active {
            line = line.fill(k.c.text_accent.alpha(0.22));
        } else if required {
            line = line.fill(k.c.bg_deep);
        }
        let ink = if required {
            k.c.info.fg
        } else if active {
            k.c.text_strong
        } else {
            k.c.text_base
        };
        let mut words = col().grow(1.).shrink().gap(4.).child(
            text(name(p).to_owned())
                .w_full()
                .truncate_fade()
                .font(if active { k.ty.ui_medium } else { k.ty.ui })
                .color(ink),
        );
        if self.grouped() {
            line = line.h(if ui.width < 900. { 23. } else { 28. });
        } else {
            let q = self.query.text.trim().to_lowercase();
            let found = list(p, "contributions")
                .chain(list(p, "integrations"))
                .find(|s| s.to_lowercase().contains(&q));
            let subtitle = if !q.is_empty() {
                format!("{}  ·  {}", origin(p), found.unwrap_or(value(p, "description")))
            } else if p["repository"].is_string() {
                format!("{} · {}", value(p, "repository"), value(p, "subpath"))
            } else {
                p["description"].as_str().unwrap_or("No description available").to_owned()
            };
            words = words.child(note(k, subtitle).w_full().truncate_fade());
            line = line.py(8.);
        }
        line = line
            .child(icon(glyph, 15.).color(if active {
                k.c.icon_accent
            } else if required {
                ink
            } else {
                k.c.icon_muted
            }))
            .child(words);
        if !badge.is_empty() {
            line = line.child(text(badge.to_owned()).font(TextStyle::new(11., 500.)).color(if problem {
                k.c.warning.fg
            } else {
                ink
            }));
        }
        line
    }
}
