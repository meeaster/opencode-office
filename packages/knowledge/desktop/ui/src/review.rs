use super::*;

fn stamp(value: &Value) -> String {
    s(value)
        .trim_end_matches('Z')
        .trim_end_matches(".000")
        .replace('T', " ")
        + " UTC"
}

impl Knowledge {
    pub(super) fn reviews(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let windows = rows(&self.review["windows"]);
        let mut page = col().w_full().grow(1.).shrink().gap(16.);
        if self.review.is_null() {
            return page.child(note(k, "Loading review history…"));
        }
        if let Some(message) = self.review["error"].as_str() {
            return page.child(ui.error(message));
        }
        let state = if self.review["enabled"] == true {
            format!(
                "Enabled · Daily at {} · {}",
                s(&self.review["schedule"]),
                s(&self.review["timezone"])
            )
        } else {
            "Daily review disabled".into()
        };
        page = page.child(
            flow()
                .child(title(k, "Review history", 21.))
                .child(el().grow(1.))
                .child(note(k, state)),
        );
        if windows.is_empty() {
            return page.child(note(k, "No review history on this machine."));
        }
        let wide = ui.width >= 900.;
        let selected = self
            .window
            .as_deref()
            .or_else(|| wide.then(|| s(&windows[0]["finish"])));
        let mut list = self.scroll("windows").gap(4.);
        let mut detail = self.scroll(format!("receipt:{selected:?}"));
        if !wide {
            detail = detail.child(button(
                ui,
                "history",
                "← Review history",
                ui.action(|p: &mut Self, _| {
                    p.focus = p.window.take();
                }),
            ));
        }
        for window in windows {
            let finish = s(&window["finish"]);
            let key = finish.to_owned();
            let active = Some(finish) == selected;
            let state = if window["receipt"].is_null() {
                "Open"
            } else {
                "Completed"
            };
            let dates = format!(
                "{} – {}",
                s(&window["start"]).split('T').next().unwrap_or(""),
                finish.split('T').next().unwrap_or("")
            );
            let item = clickable(
                k,
                finish,
                format!("{dates} · {state}"),
                ui.action(move |p: &mut Self, _| {
                    p.window = Some(key.clone());
                    if !wide {
                        p.focus = Some("history".into());
                    }
                }),
            )
            .w_full()
            .padding(12.)
            .gap(8.)
            .checked(active)
            .child(title(k, &dates, 15.))
            .child(note(k, state));
            list = list.child(if active {
                item.radius(8.)
                    .fill(k.c.text_accent.alpha(0.13))
                    .border(1., k.c.text_accent)
            } else {
                item
            });
            if active {
                detail = detail
                    .child(title(k, &dates, 21.))
                    .child(note(k, state))
                    .child(note(k, format!("After      {}", stamp(&window["start"]))))
                    .child(note(k, format!("Through   {}", stamp(&window["finish"]))))
                    .child(rule(k));
                if let Some(receipt) = window["receipt"].as_str() {
                    detail = detail.child(title(k, "Receipt", 17.)).child(
                        text(receipt.to_owned())
                            .w_full()
                            .wrap_anywhere()
                            .font(k.ty.body)
                            .color(k.c.text_base)
                            .selectable(true),
                    );
                    for doc in rows(&self.library["items"]) {
                        let path = s(&doc["path"]);
                        if receipt
                            .split(|c: char| c.is_whitespace() || "`[]()<>,'\"".contains(c))
                            .any(|word| {
                                word.trim_end_matches(['.', ':', ';'])
                                    .trim_start_matches("knowledge/")
                                    == path
                            })
                        {
                            let screen = if doc["type"] == "Article" {
                                Screen::Read
                            } else {
                                Screen::Record
                            };
                            detail = detail.child(self.nav(
                                ui,
                                path,
                                s(&doc["title"]),
                                Location::new(screen, doc),
                            ));
                        }
                    }
                } else {
                    detail = detail.child(note(k, "No receipt has been saved for this window."));
                }
            }
        }
        if selected.is_some_and(|key| !windows.iter().any(|w| w["finish"] == key)) {
            detail = detail.child(ui.error("This review window is no longer available."));
        }
        page.child(if wide {
            row()
                .w_full()
                .grow(1.)
                .shrink()
                .gap(28.)
                .child(col().w(300.).h_full().child(list))
                .child(el().w(1.).h_full().fill(k.c.border_muted))
                .child(col().grow(1.).shrink().h_full().child(detail))
        } else if selected.is_some() {
            detail
        } else {
            list
        })
    }
}
