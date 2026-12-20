use crate::{
    State,
    api::{Answer, Billing, Role, Summary},
    button, label, link, rule, run_link, title,
};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;
use std::collections::BTreeMap;

pub(super) fn money(amount: Option<f64>) -> String {
    match amount {
        Some(v) if v > 0. && v < 0.005 => "<$0.01".into(),
        Some(v) => format!("${v:.2}"),
        None => "—".into(),
    }
}

pub fn cost_label(values: impl Iterator<Item = Billing>) -> &'static str {
    let mut api = false;
    let mut subscription = false;
    for mode in values {
        api |= matches!(mode, Billing::Api | Billing::Mixed);
        subscription |= matches!(mode, Billing::Subscription | Billing::Mixed);
    }
    match (api, subscription) {
        (true, true) => "API-equivalent + spend",
        (true, false) => "Estimated spend",
        (false, true) => "API-equivalent",
        _ => "Billing unknown",
    }
}

pub(super) fn price(value: Option<f64>, partial: bool) -> String {
    let mut result = match value {
        Some(v) if (0.001..1.).contains(&v) => format!("${v:.3}"),
        _ => money(value),
    };
    if value.is_some() && partial {
        result.push('*');
    }
    result
}

pub(super) fn heading(name: &str, dark: bool) -> El {
    label(name, 17., 620., oc::kit(dark).c.text_strong)
        .pt(19.)
        .pb(8.)
        .w_full()
        .wrap()
}
pub(super) fn prose(text: &str, dark: bool) -> El {
    label(text, 14., 450., oc::kit(dark).c.text_base)
        .w_full()
        .wrap_anywhere()
        .py(4.)
}
pub(super) fn arrow(dark: bool) -> El {
    rune::icon(&oc::icons::CHEVRON_RIGHT, 16.).color(oc::kit(dark).c.text_base)
}
fn ink(dark: bool) -> rune::Color {
    let c = &oc::kit(dark).c;
    c.success.fg.mix(c.text_strong, 0.38)
}
pub(super) fn score(name: &str, value: f64, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row()
        .center_y()
        .w_full()
        .gap(7.)
        .child(label(name, 14., 600., ink(dark)).grow(1.).shrink().wrap())
        .child(
            row().w(44.).h(6.).fill(c.border_weak).radius(3.).child(
                el().w((value as f32) * 0.44)
                    .h(6.)
                    .radius(3.)
                    .fill(ink(dark)),
            ),
        )
        .child(label(format!("{value:.0}/100"), 13., 600., ink(dark)))
}
pub fn entry(page: El, q: &Summary, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page.child(
        link(&q.title, format!("question/{}", q.id)).py(14.).child(
            row()
                .center_y()
                .gap(6.)
                .w_full()
                .child(
                    col()
                        .grow(1.)
                        .shrink()
                        .gap(5.)
                        .child(label(&q.title, 17., 600., c.text_strong).w_full().wrap())
                        .child(score(&q.state, q.confidence.value, dark))
                        .child(label(&q.headline, 13.5, 450., c.text_base).w_full().wrap()),
                )
                .child(arrow(dark)),
        ),
    )
    .child(rule(dark))
}
pub fn home(mut page: El, questions: &[Summary], dark: bool) -> El {
    let mut groups = BTreeMap::new();
    for q in questions.iter().filter(|q| q.role != Role::Judge) {
        groups.entry(&q.area).or_insert_with(Vec::new).push(q);
    }
    if groups.is_empty() {
        page = page.child(heading("No reviewer questions yet", dark));
    }
    for (area, items) in groups {
        page = page
            .child(
                label(
                    title(&area.replace(['-', '_'], " ")),
                    23.,
                    650.,
                    oc::kit(dark).c.text_strong,
                )
                .pt(20.)
                .pb(6.),
            )
            .child(prose("Answers and confidence out of 100", dark))
            .child(rule(dark));
        for q in items {
            page = entry(page, q, dark);
        }
    }
    if questions.iter().any(|q| q.role == Role::Judge) {
        page = page.child(crate::evals::entry(
            "Models / Judges",
            "models/judge".into(),
            "Compare judge effort",
            "",
            dark,
        ));
    }
    page
}
pub(super) fn cost(cost: Option<f64>, partial: bool, ms: Option<f64>) -> String {
    let seconds = ms.map_or_else(|| "—".into(), |v| format!("{:.0}s", v / 1000.));
    format!(
        "{}{} · {seconds}",
        money(cost),
        if partial && cost.is_some() { "*" } else { "" }
    )
}
#[derive(Deserialize)]
pub struct Comparison {
    pub decision: Decision,
    pub candidate: Effort,
    pub base: Effort,
}
#[derive(Deserialize)]
pub struct Decision {
    pub group: String,
    state: Option<String>,
    confidence: f64,
}
#[derive(Deserialize)]
pub struct Effort {
    pub effort: String,
    pub observed: crate::quality::Measures,
}
pub(super) fn toggle(text: &str, open: bool, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    button(text).expanded(open).w_full().child(
        row()
            .center_y()
            .w_full()
            .gap(6.)
            .child(
                label(text, 14., 560., c.text_strong)
                    .grow(1.)
                    .shrink()
                    .wrap(),
            )
            .child(label(if open { "−" } else { "+" }, 18., 500., c.text_base)),
    )
}
pub fn detail(mut page: El, a: &Answer, dark: bool, s: &State) -> El {
    let c = &oc::kit(dark).c;
    let judge = a.question.compare.by == "judge";
    let best = a.question.compare.by == "model";
    page = page
        .child(
            label(&a.question.title, 22., 650., c.text_strong)
                .w_full()
                .wrap()
                .pt(18.)
                .pb(10.),
        )
        .child(label(&a.state, 20., 620., ink(dark)).w_full().wrap().pb(6.))
        .child(score("Confidence", a.confidence.value, dark))
        .child(prose(&a.headline, dark));
    if let Some(q) = &a.quality {
        page = q.rows(page, a, dark);
    } else if judge {
        for g in &a.comparisons {
            let title = format!(
                "{} · {} vs {}",
                g.decision.group, g.candidate.effort, g.base.effort
            );
            page = page
                .child(rule(dark))
                .child(
                    label(title, 15., 600., c.text_strong)
                        .pt(12.)
                        .w_full()
                        .wrap(),
                )
                .child(score(
                    g.decision.state.as_deref().unwrap_or_default(),
                    g.decision.confidence,
                    dark,
                ));
            for e in [&g.candidate, &g.base]
                .into_iter()
                .filter(|e| e.observed.recorded())
            {
                page = page.child(prose(
                    &format!("{} · {}", e.effort, e.observed.price()),
                    dark,
                ));
            }
        }
    } else {
        for criterion in &a.criteria {
            page = page
                .child(
                    label(&criterion.text, 15., 560., c.text_strong)
                        .w_full()
                        .wrap()
                        .pt(10.),
                )
                .child(prose(
                    criterion.detail.as_deref().unwrap_or("Unscored"),
                    dark,
                ));
        }
    }
    if best || a.quality.is_none() && !judge {
        page = page.child(rule(dark));
        for arm in &a.arms {
            let name = match arm.models.as_slice() {
                [m] => &m.display_name,
                _ => &arm.display_name,
            };
            page = page.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(6.)
                    .pt(8.)
                    .child(
                        label(name, 14., 500., c.text_strong)
                            .grow(1.)
                            .shrink()
                            .wrap(),
                    )
                    .child(label(
                        cost(arm.cost_per_trial, arm.partial, arm.wall_ms_per_trial),
                        14.,
                        600.,
                        c.text_strong,
                    )),
            );
        }
    }
    let billing = if let Some(q) = &a.quality {
        q.billing()
    } else if judge {
        cost_label(
            a.comparisons
                .iter()
                .flat_map(|g| [g.candidate.observed.billing, g.base.observed.billing]),
        )
    } else {
        cost_label(a.arms.iter().map(|arm| arm.billing))
    };
    if judge && billing == "Billing unknown" {
        page = page.child(prose("Price and time per vote unavailable.", dark));
    } else {
        page = page.child(prose(
            &format!(
                "Per {} · {billing} · * partial price",
                if judge { "vote" } else { "review" }
            ),
            dark,
        ));
    }
    if a.quality.is_none() {
        page = crate::quality::paths(page, &format!("report/{}", a.question.id), false, dark);
    }
    if let Some(m) = &a.missing {
        page = page
            .child(heading("What’s missing", dark))
            .child(prose(m, dark));
    }
    page = page.child(rule(dark)).child(
        toggle("What counts as a win?", s.criteria, dark)
            .on_press(|s: &mut State| s.criteria = !s.criteria),
    );
    if s.criteria {
        page = page.child(prose(&a.question.decision, dark));
        for prior in &a.rule_history {
            let date = prior.at.split('T').next().unwrap_or(&prior.at);
            page = page
                .child(heading(
                    &format!("Previous rule v{} · {date} · {}", prior.version, prior.status),
                    dark,
                ))
                .child(prose(&prior.rule, dark));
            for criterion in &prior.criteria {
                page = page.child(prose(
                    &format!("{}: {}", criterion.text, criterion.result),
                    dark,
                ));
                if let Some(detail) = &criterion.detail {
                    page = page.child(prose(detail, dark));
                }
            }
        }
    }
    page = page.child(rule(dark)).child(
        toggle("How confidence works", s.info, dark).on_press(|s: &mut State| s.info = !s.info),
    );
    if s.info {
        page=page.child(prose("The score measures how often the result holds when resampling these cases. Missing evidence caps it. The lowest score sets overall confidence. Cases may not represent other work.",dark));
    }
    page = page.child(rule(dark)).child(
        toggle("Cases and source runs", s.gaps, dark).on_press(|s: &mut State| s.gaps = !s.gaps),
    );
    if s.gaps {
        page = evidence(page, a, None, dark);
    }
    page
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    case_id: String,
    trial_id: String,
    trial: String,
    run_id: String,
    version: String,
    vote_ids: Vec<String>,
}
pub fn evidence(
    mut page: El,
    a: &Answer,
    case: Option<(&str, &crate::evals::Definition)>,
    dark: bool,
) -> El {
    let c = &oc::kit(dark).c;
    let selector = &a.question.selector;
    let panel = selector.panel.first();
    let target = |path: String| match panel {
        Some(p) => format!("{path}?panel={p}"),
        None => path,
    };
    let eval = &selector.eval;
    let name = title(&eval.replace('-', " "));
    let mut cases = BTreeMap::new();
    for e in &a.evidence {
        let trials = cases.entry(&e.case_id).or_insert_with(BTreeMap::new);
        let (_, votes) = trials
            .entry(&e.trial_id)
            .or_insert_with(|| (e, std::collections::BTreeSet::new()));
        votes.extend(&e.vote_ids);
    }
    if let Some((id, definition)) = case {
        page = page
            .child(
                label(&a.question.title, 13., 450., c.text_base)
                    .w_full()
                    .wrap()
                    .pt(16.),
            )
            .child(
                label(crate::evals::case_name(id), 22., 630., c.text_strong)
                    .w_full()
                    .wrap()
                    .pt(6.)
                    .pb(9.),
            )
            .child(crate::evals::entry(
                "Case & answer key",
                target(format!("case/{eval}/{id}")),
                "",
                "",
                dark,
            ));
        if let Some((_, trials)) = cases.iter().find(|(k, _)| k.as_str() == id) {
            let mut entries: Vec<_> = trials.values().collect();
            entries.sort_by_key(|(e, _)| std::cmp::Reverse(&e.run_id));
            for (e, votes) in entries {
                let date = crate::run_date(&e.run_id).unwrap_or_else(|| e.run_id.clone());
                let key: String = e.version.chars().take(7).collect();
                let setup = e.trial.split("__").nth(1).unwrap_or(&e.trial);
                let caption = definition.setup(setup);
                page = page.child(crate::evals::entry(
                    &caption,
                    target(format!("run/{}", e.run_id)),
                    &format!("{date} · {key}"),
                    &format!("{} votes", votes.len()),
                    dark,
                ));
            }
        }
        return page;
    }
    page = page
        .child(heading("Evidence", dark))
        .child(crate::evals::entry(
            &name,
            target(format!("eval/{eval}")),
            "",
            "Eval",
            dark,
        ));
    for (id, trials) in &cases {
        let n = trials.len();
        page = page.child(crate::evals::entry(
            &crate::evals::case_name(id),
            format!("evidence/{}/{id}", a.question.id),
            "",
            &format!("{n} review{}", if n == 1 { "" } else { "s" }),
            dark,
        ));
    }
    if cases.is_empty() {
        if a.runs.is_empty() {
            page = page.child(label("No matching runs yet.", 14., 450., c.text_base).pt(12.));
        }
        for id in a.runs.iter().rev() {
            page = page.child(run_link(id, panel, dark)).child(rule(dark));
        }
    }
    page
}
