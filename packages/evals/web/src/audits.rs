use crate::{
    State,
    evals::entry,
    label,
    questions::{heading, prose},
    rule,
};
use rune::{El, col, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Index {
    warning: String,
    audits: Vec<Summary>,
}
#[derive(Deserialize)]
struct Summary {
    id: String,
    date: String,
    counts: String,
    cost: String,
}
#[derive(Deserialize)]
pub struct Report {
    date: String,
    outcome: String,
    groups: Vec<Group>,
}
#[derive(Deserialize)]
struct Group {
    title: String,
    rows: Vec<Proposal>,
}
#[derive(Deserialize)]
struct Proposal {
    title: String,
    subtitle: String,
    category: String,
    details: Vec<String>,
}
#[derive(Deserialize)]
pub struct Change {
    date: String,
    title: String,
    claim: String,
    result: String,
}
#[derive(Deserialize)]
pub struct Judge {
    title: String,
    cost: String,
    metrics: Vec<Metric>,
}
#[derive(Deserialize)]
struct Metric {
    label: String,
    value: String,
}
fn line(title: &str, value: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row()
        .w_full()
        .gap(8.)
        .center_y()
        .child(
            label(title, 15., 570., c.text_strong)
                .grow(1.)
                .shrink()
                .wrap(),
        )
        .child(label(value, 13., 500., c.text_base))
}
pub fn list(mut page: El, index: &Index, dark: bool) -> El {
    page = page.child(heading("Audits", dark));
    if !index.warning.is_empty() {
        page = page.child(prose(&index.warning, dark));
    }
    let audits = &index.audits;
    if audits.is_empty() {
        page = page.child(prose("No audits yet", dark));
    }
    for a in audits {
        page = page.child(
            crate::link(&a.date, format!("audit-report/{}", a.id))
                .py(12.)
                .gap(4.)
                .child(line(&a.date, &a.cost, dark).child(crate::evals::arrow(dark)))
                .child(prose(&a.counts, dark))
                .child(rule(dark).mt(8.)),
        );
    }
    page.child(entry("Changes", "changes".into(), "", "", dark))
}
pub fn report(mut page: El, report: &Report, s: &State, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page
        .child(heading(&report.date, dark))
        .child(prose(&report.outcome, dark));
    let mut idx = 0;
    for g in &report.groups {
        page = page.child(heading(&g.title, dark));
        for p in &g.rows {
            let key = idx;
            idx += 1;
            let open = s.group == Some(key);
            let mut button = col()
                .w_full()
                .min_h(48.)
                .py(13.)
                .gap(5.)
                .role("button")
                .focusable(true)
                .label(p.title.clone())
                .expanded(open)
                .on_press(move |s: &mut State| s.group = if open { None } else { Some(key) })
                .child(line(&p.title, if open { "−" } else { "+" }, dark));
            if !p.subtitle.is_empty() {
                button = button.child(prose(&p.subtitle, dark));
            }
            page = page.child(button);
            if open {
                page = page.child(label(&p.category, 13., 550., c.text_base).pb(7.));
                for detail in &p.details {
                    page = page.child(
                        label(detail, 14., 450., c.text_base)
                            .w_full()
                            .wrap_anywhere()
                            .pb(10.),
                    );
                }
            }
            page = page.child(rule(dark));
        }
    }
    page
}
pub fn changes(mut page: El, changes: &[Change], dark: bool) -> El {
    page = page.child(heading("Changes", dark));
    if changes.is_empty() {
        return page.child(prose("No changes yet", dark));
    }
    for c in changes {
        page = page
            .child(
                col()
                    .w_full()
                    .gap(5.)
                    .py(13.)
                    .child(line(&c.title, "", dark))
                    .child(prose(&c.claim, dark))
                    .child(label(
                        format!("{} · {}", c.date, c.result),
                        13.,
                        500.,
                        oc::kit(dark).c.text_base,
                    )),
            )
            .child(rule(dark));
    }
    page
}
pub fn baseline(mut page: El, judges: &[Judge], dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(heading("Reference checks", dark));
    if judges.is_empty() {
        return page.child(prose("No reference checks yet", dark));
    }
    for j in judges {
        page = page.child(line(&j.title, &j.cost, dark).pt(16.).pb(6.));
        for m in &j.metrics {
            page = page.child(
                row()
                    .w_full()
                    .py(3.)
                    .gap(8.)
                    .child(
                        label(&m.label, 14., 450., c.text_base)
                            .grow(1.)
                            .shrink()
                            .wrap(),
                    )
                    .child(label(&m.value, 14., 550., c.text_strong)),
            );
        }
        page = page.child(rule(dark).mt(12.));
    }
    page
}
