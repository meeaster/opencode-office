use super::*;
use rune::Align;

pub(super) fn fact(k: &Kit, key: &str, val: &str) -> El {
    row().w_full().gap(8.).child(note(k, key).max_w_frac(0.46)).child(
        text(val.to_owned())
            .grow(1.)
            .shrink()
            .align(Align::End)
            .selectable(true)
            .wrap_anywhere()
            .font(k.ty.ui)
            .color(k.c.text_strong),
    )
}

impl Packages {
    pub(super) fn inspector(&self, ui: &Ui, p: &Value, width: f32) -> El {
        let k = ui.kit;
        let stale = self.error.is_some();
        let status = if stale { "Saved" } else { value(p, "status") };
        let color = if stale {
            k.c.warning.fg
        } else if p["installed"] != true {
            k.c.danger.fg
        } else if Filter::Issues.includes(p) {
            k.c.warning.fg
        } else {
            k.c.success.fg
        };
        let compact = width < 315.;
        let mut panel = scroll(format!("package-inspector:{}", name(p)))
            .w_full()
            .gap(if compact { 9. } else { 13. })
            .padding(if compact { 14. } else { 20. })
            .child(
                row()
                    .w_full()
                    .items_center()
                    .gap(6.)
                    .child(
                        text(name(p).to_owned())
                            .grow(1.)
                            .shrink()
                            .wrap_anywhere()
                            .font(TextStyle::new(if compact { 18. } else { 22. }, 600.))
                            .color(k.c.text_strong),
                    )
                    .child(el().size(7., 7.).radius(4.).fill(color))
                    .child(text(status.to_owned()).font(k.ty.ui_medium).color(color)),
            )
            .child(
                text(p["description"].as_str().unwrap_or("No description available.").to_owned())
                    .font(k.ty.ui)
                    .color(k.c.text_base)
                    .w_full()
                    .wrap_anywhere(),
            );
        for issue in list(p, "issues") {
            panel = panel.child(note(k, issue).color(k.c.warning.fg).w_full());
        }
        let source = match value(p, "origin") {
            "Local" if p["installed"] == true => "Local · Live link",
            "Remote" => "Remote · Git",
            _ => origin(p),
        };
        panel = panel
            .child(rule(k))
            .child(label(k, "Installation"))
            .child(fact(k, "Source", source))
            .child(fact(k, "Selection", value(p, "selection")));
        if p["repository"].is_string() {
            for (key, title) in [
                ("repository", if p["ref"].is_string() { "Requested repo" } else { "Repository" }),
                ("subpath", if p["ref"].is_string() { "Requested path" } else { "Path" }),
                ("ref", "Requested ref"),
                ("track", "Tracking"),
                ("locked", "Locked commit"),
                ("installedRepository", "Installed repo"),
                ("installedPath", "Installed path"),
                ("installedRef", "Installed ref"),
                ("commit", "Installed commit"),
                ("version", "Version"),
            ] {
                if key.starts_with("installed") && !p[key].is_string() {
                    continue;
                }
                let fallback = if key == "track" { "No track" } else { "Unavailable" };
                panel = panel.child(fact(k, title, p[key].as_str().unwrap_or(fallback)));
            }
        } else if p["origin"] == "Local" {
            panel = panel.child(fact(k, "Version", p["version"].as_str().unwrap_or("No package pin")));
        } else {
            let sha = value(p, "commit");
            panel = panel.child(fact(
                k,
                "CLI at install",
                if sha.is_empty() { "Unknown" } else { &sha[..sha.len().min(12)] },
            ));
        }
        if let Some(path) = p["path"].as_str() {
            panel = panel.child(note(k, format!("{path}/")).w_full().selectable(true));
        }
        panel = panel.child(rule(k)).child(label(k, "Contributions"));
        let mut known = false;
        for item in list(p, "contributions") {
            known = true;
            let glyph = if item.starts_with("Skill") {
                &icons::BULLET_LIST
            } else if item == "Desktop page" {
                &icons::WINDOW_CURSOR
            } else {
                &icons::TERMINAL
            };
            panel = panel.child(
                row()
                    .w_full()
                    .items_center()
                    .gap(7.)
                    .child(icon(glyph, 15.).color(k.c.icon_muted))
                    .child(note(k, item).color(k.c.text_base).grow(1.).shrink()),
            );
        }
        if !known {
            panel = panel.child(note(k, "No contribution evidence available.").w_full());
        }
        let items = self.items.as_deref().unwrap_or_default();
        let reverse =
            items.iter().filter(|other| list(other, "dependencies").any(|d| d == name(p))).map(name);
        for (title, ids) in [
            ("Requires", list(p, "dependencies").collect::<Vec<_>>()),
            ("Required by", reverse.collect()),
            ("Optional integrations", list(p, "integrations").collect()),
        ] {
            if ids.is_empty() {
                continue;
            }
            let heading =
                if title == "Required by" { format!("{title} · {}", ids.len()) } else { title.to_owned() };
            let mut links = row().w_full().flex_wrap().gap(6.);
            for id in ids {
                if let Some(target) = items.iter().find(|item| name(item) == id) {
                    let filter = if target["installed"] == true { Filter::Installed } else { Filter::Issues };
                    let narrow = ui.width < 550.;
                    let dest = id.to_owned();
                    links = links.child(
                        control(k, format!("{title}:{id}"), format!("{title}: {id}"))
                            .max_w_frac(1.)
                            .gap(5.)
                            .py(3.)
                            .child(icon(&icons::LINK, 14.).color(k.c.info.fg))
                            .child(note(k, id).color(k.c.info.fg).shrink())
                            .on_press(ui.action(move |s: &mut Self, _| {
                                s.reset();
                                s.filter = filter;
                                s.select(&dest, narrow);
                            })),
                    );
                } else {
                    links = links.child(note(k, format!("{id} · Not listed")).max_w_frac(1.));
                }
            }
            panel = panel.child(rule(k)).child(label(k, heading)).child(links);
        }
        panel = panel.child(rule(k)).child(label(k, "Applied settings")).child(
            note(k, "Not checked. Files and declarations don’t confirm activation or runtime health.")
                .w_full(),
        );
        col().w(width).h_full().radius(12.).clip_rounded(12.).fill(k.c.layer_01).child(panel)
    }
}
