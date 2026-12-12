use super::*;
use rune::{Align, Color, LineCap, Shape, canvas_with};
use std::f32::consts::TAU;

fn circle(x: f32, y: f32, r: f32) -> Vec<[f32; 2]> {
    (0..=120)
        .map(|i| {
            let a = i as f32 * TAU / 120.;
            [x + r * a.cos(), y + r * a.sin()]
        })
        .collect()
}

fn lane(index: usize, total: usize) -> f32 {
    index as f32 - (total as f32 - 1.) / 2.
}

fn lens(k: &Kit, incoming: usize, outgoing: usize, records: Vec<bool>) -> El {
    let accent = k.c.text_accent;
    let source = k.c.warning.fg;
    let evidence = k.c.info.fg;
    canvas_with(move |[w, _], _| {
        let x = w / 2.;
        let y = 208.;
        let r = 144.;
        let mut shape = Shape::new().stroke(circle(x, y, r), 1.5, accent);
        for i in 0..96 {
            let a = i as f32 * TAU / 96.;
            let radial = |d: f32| [x + (r + d) * a.cos(), y + (r + d) * a.sin()];
            shape = shape.stroke(
                vec![radial(5.), radial(if i % 4 == 0 { 14. } else { 8. })],
                1.,
                accent.alpha(0.48),
            );
        }
        for (side, n) in [(-1., incoming), (1., outgoing)] {
            for i in 0..n {
                let offset = lane(i, n);
                let a = offset * 0.5;
                let (x1, y1) = (x + side * r * a.cos(), y + r * a.sin());
                let (x2, y2) = (x + side * w * 0.27, y + offset * 112.);
                let mid = (x1 + x2) / 2.;
                let arrow = if side < 0. { x1 - 12. } else { x2 - 12. };
                let h = if side < 0. { y1 } else { y2 };
                shape = curve(shape, accent, [x1, y1], [x2, y2], mid)
                    .stroke(circle(x2, y2, 4.), 1.8, accent)
                    .stroke(
                        vec![[arrow - 5., h - 4.], [arrow, h], [arrow - 5., h + 4.]],
                        1.3,
                        accent,
                    );
            }
        }
        for (i, is_source) in records.iter().enumerate() {
            let a = lane(i, records.len());
            let color = if *is_source { source } else { evidence };
            let (x1, y1) = (x + r * (a * 0.54).sin(), y + r * (a * 0.54).cos());
            let (x2, y2) = (x + a * w * 0.325, 408.);
            let points = if *is_source {
                vec![
                    [x2 - 5., y2 - 5.],
                    [x2 + 5., y2 - 5.],
                    [x2 + 5., y2 + 5.],
                    [x2 - 5., y2 + 5.],
                    [x2 - 5., y2 - 5.],
                ]
            } else {
                vec![
                    [x2, y2 - 6.],
                    [x2 + 6., y2],
                    [x2, y2 + 6.],
                    [x2 - 6., y2],
                    [x2, y2 - 6.],
                ]
            };
            shape = shape
                .stroke_svg(
                    &format!("M{x1} {y1} C{x1} 380 {x2} 358 {x2} 402"),
                    1.5,
                    LineCap::Round,
                    color,
                )
                .stroke(points, 1.7, color)
                .stroke(circle(x1, y1, 4.), 1.7, color);
        }
        shape
    })
    .absolute(0., 0.)
    .w_full()
    .h_full()
}

fn curve(shape: Shape, c: Color, [x, y]: [f32; 2], [u, v]: [f32; 2], mid: f32) -> Shape {
    shape
        .stroke_svg(
            &format!("M{x} {y} C{mid} {y} {mid} {v} {u} {v}"),
            1.5,
            LineCap::Round,
            c,
        )
        .stroke(circle(x, y, 3.5), 1.5, c)
}

impl Knowledge {
    pub(super) fn atlas(&self, ui: &Ui, doc: &Value) -> El {
        let k = ui.kit;
        let articles = |field: &str| {
            rows(&doc[field])
                .iter()
                .map(|v| self.doc(s(v)))
                .filter(|v| v["type"] == "Article")
                .collect::<Vec<_>>()
        };
        let left = articles("incoming");
        let right = articles("links");
        let mut seen = BTreeSet::new();
        let records = rows(&doc["refs"])
            .iter()
            .filter_map(|r| {
                let path = s(&r["target"]);
                let target = self.doc(path);
                ((!target.is_null() && target["type"] != "Article") && seen.insert(path)).then_some(target)
            })
            .collect::<Vec<_>>();
        let groups = [
            ("Links here", left),
            ("Linked articles", right),
            ("Supporting material", records),
        ];
        let w = ui.width - 6.;
        let name = s(&doc["title"]);
        let description = s(&doc["description"]);
        let summary = format!(
            "{} · {}",
            count_label(
                groups[0]
                    .1
                    .iter()
                    .chain(&groups[1].1)
                    .map(|v| s(&v["path"]))
                    .collect::<BTreeSet<_>>()
                    .len(),
                "linked article"
            ),
            count_label(groups[2].1.len(), "supporting file")
        );
        let grouped = w < 748.
            || self.here.all
            || name.chars().count() > 43
            || description.chars().count() > 115
            || groups.iter().all(|(_, g)| g.is_empty())
            || groups
                .iter()
                .any(|(_, g)| g.iter().take(3).any(|d| s(&d["title"]).chars().count() > 40));
        let read = ui.button(
            "read",
            "Read article",
            Self::go(ui, "read", Location::new(Screen::Read, doc)),
        );
        let mut body = col().w_full().gap(16.);
        if grouped {
            body = body
                .child(title(k, name, 26.))
                .child(note(k, description))
                .child(read);
        } else {
            let center = col()
                .absolute(w / 2. - 113., 88.)
                .size(226., 240.)
                .center()
                .gap(13.)
                .child(title(k, name, 26.).w_full().align(Align::Center))
                .child(note(k, description).w_full().align(Align::Center))
                .child(read);
            body = body.child(
                col()
                    .w_full()
                    .h(510.)
                    .radius(10.)
                    .fill(k.c.bg_deep)
                    .child(lens(
                        k,
                        groups[0].1.len().min(3),
                        groups[1].1.len().min(3),
                        groups[2]
                            .1
                            .iter()
                            .take(3)
                            .map(|d| d["type"] == "Source")
                            .collect(),
                    ))
                    .child(center),
            );
        }
        let more = groups.iter().any(|(_, g)| g.len() > 3);
        for (group, (label, items)) in groups.iter().enumerate() {
            let x = if group == 0 { 16. } else { w * 0.77 + 15. };
            if grouped {
                body = body.child(rule(k)).child(title(k, label, 18.));
                if items.is_empty() {
                    body = body.child(note(k, "None recorded."));
                }
            } else if group < 2 {
                body = body.child(note(k, *label).absolute(x, 20.));
            }
            for (i, target) in items
                .iter()
                .take(if grouped { usize::MAX } else { 3 })
                .enumerate()
            {
                let key = format!("atlas:{group}:{i}");
                let dest = Location::new(if group == 2 { Screen::Record } else { Screen::Atlas }, target);
                if grouped {
                    body = body.child(self.link_row(ui, &key, label, target, dest));
                    continue;
                }
                let title_text = s(&target["title"]);
                let item = clickable(
                    k,
                    &key,
                    format!("{label}: {} · {title_text}", s(&target["type"])),
                    Self::go(ui, &key, dest),
                )
                .gap(6.);
                let offset = lane(i, items.len().min(3));
                body = body.child(if group == 2 {
                    item.absolute(w * (0.35 + offset * 0.325), 417.)
                        .size(w * 0.30, 80.)
                        .center()
                        .child(title(k, title_text, 15.).w_full().align(Align::Center))
                        .child(
                            row()
                                .items_center()
                                .gap(6.)
                                .child(mark(k, target))
                                .child(note(k, s(&target["date"]))),
                        )
                } else {
                    item.absolute(x, 160. + offset * 112.)
                        .size(w * 0.23 - 30., 96.)
                        .justify_center()
                        .child(title(k, title_text, 15.).w_full())
                        .child(note(k, s(&target["description"])).w_full().truncate_fade())
                });
            }
        }
        let mut footer = flow().child(note(k, summary)).child(el().grow(1.));
        if (more && !grouped) || self.here.all {
            footer = footer.child(button(
                ui,
                "show-all",
                if self.here.all { "Show map" } else { "Show all" },
                ui.action(|p: &mut Self, _| p.here.all = !p.here.all),
            ));
        }
        body.child(footer)
    }
}
