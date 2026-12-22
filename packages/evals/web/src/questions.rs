use crate::{
    State,
    api::{Answer, Billing, Role, Summary},
    audits::{badge, chip, mark},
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
#[derive(Deserialize)]
pub struct Verdict {
    pub result: String,
    pub status: String,
    pub lean: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Targets {
    sample: String,
    coverage: Option<Coverage>,
    pub score_goal: Option<String>,
}
#[derive(Deserialize)]
struct Coverage {
    scope: Option<String>,
    minimum: String,
    rows: Vec<Progress>,
}
#[derive(Deserialize)]
struct Progress {
    summary: String,
    fraction: f32,
    detail: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    label: String,
    short_goal: String,
    observed: String,
    status: String,
    reviews: usize,
    sample: String,
}

pub(super) fn line() -> El {
    row().w_full().center_y().justify_between()
}
pub(super) fn note(text: impl Into<String>, dark: bool) -> El {
    label(text, 12.5, 510., oc::kit(dark).c.text_base)
}
pub(super) fn confidence(value: f64, dark: bool) -> El {
    use rune::{LineCap, Path, Shape, canvas};
    let c = &oc::kit(dark).c;
    let start = -std::f32::consts::FRAC_PI_2;
    let arc = |portion: f32| {
        Path::arc(
            [10., 10.],
            8.,
            start,
            start + std::f32::consts::TAU * portion,
        )
    };
    let meter = Shape::new()
        .stroke_path(
            &arc(1.),
            3.,
            LineCap::Butt,
            c.bg_base
                .mix(c.text_strong, if dark { 0.065 } else { 0.22 }),
        )
        .stroke_path(
            &arc((value as f32 / 100.).clamp(0., 1.)),
            3.,
            LineCap::Butt,
            c.info.fg.mix(c.text_strong, 0.25),
        );
    let title = format!("Confidence {value:.0}/100");
    let help = format!(
        "{title} · Evidence strength on a 0–100 scale, not a probability. Each criterion takes the lower of coverage and stability under resampling. The lowest criterion sets overall confidence. Cases may not represent other work."
    );
    row()
        .gap(5.)
        .center_y()
        .min_h(34.)
        .role("button")
        .focusable(true)
        .label(format!("{title}. How confidence works"))
        .on_press(move |s: &mut State| s.show_detail(&help))
        .child(canvas(meter).w(20.).h(20.))
        .child(label(format!("{value:.0}/100"), 13., 620., c.text_strong))
}
fn symbol(result: &str) -> &'static str {
    match result {
        "met" => "verified",
        "not_met" => "wrong",
        "insufficient" => "awaiting",
        _ => "mixed",
    }
}
pub(super) fn score(v: &Verdict, value: f64, dark: bool) -> El {
    let icon = if v.status == "No clear winner" {
        "mixed"
    } else {
        symbol(&v.result)
    };
    let mut out = line()
        .gap(6.)
        .flex_wrap()
        .child(badge(icon, &v.status, dark).shrink());
    if let Some(lean) = &v.lean {
        out = out.child(
            label(
                lean,
                if lean.len() > 13 { 13. } else { 15. },
                630.,
                oc::kit(dark).c.text_strong,
            )
            .grow(1.)
            .shrink()
            .wrap(),
        );
    }
    out.child(confidence(value, dark))
}
pub fn entry(page: El, q: &Summary, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page.child(
        col()
            .w_full()
            .py(10.)
            .child(
                link(&q.title, format!("question/{}", q.id)).child(
                    row()
                        .center_y()
                        .gap(6.)
                        .w_full()
                        .child(
                            col()
                                .grow(1.)
                                .shrink()
                                .gap(8.)
                                .child(label(&q.title, 17., 600., c.text_strong).w_full().wrap())
                                .child(label(&q.headline, 13.5, 450., c.text_base).w_full().wrap()),
                        )
                        .child(arrow(dark)),
                ),
            )
            .child(score(&q.verdict, q.confidence.value, dark)),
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
    #[serde(default)]
    pub model: String,
    pub effort: String,
    pub observed: crate::quality::Measures,
}
pub(super) fn chevron(open: bool, dark: bool) -> El {
    rune::icon(
        if open {
            &crate::audits::UP
        } else {
            &oc::icons::CHEVRON_DOWN
        },
        18.,
    )
    .color(oc::kit(dark).c.text_base)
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
            .child(chevron(open, dark)),
    )
}
fn show_total(criteria: usize, last_sample: Option<&str>, total: &str) -> bool {
    match last_sample {
        None => true,
        Some(sample) => criteria != 1 && !sample.ends_with(&format!(" · {total}")),
    }
}

#[test]
fn grade_total_only_collapses_when_already_visible() {
    let sample = Some("1 review · 2 grades");
    assert!(!show_total(2, sample, "2 grades"));
    assert!(show_total(2, sample, "12 grades"));
    assert!(show_total(2, Some("1 review · 12 grades"), "2 grades"));
    assert!(show_total(2, Some("1 review · 2 defect calls"), "2 grades"));
    assert!(show_total(2, None, "2 grades"));
}

fn targets(mut page: El, a: &Answer, dark: bool, s: &State, w: f32) -> El {
    let c = &oc::kit(dark).c;
    let t = &a.targets;
    if let Some(goal) = &t.score_goal {
        page = page.child(
            line()
                .pt(14.)
                .gap(8.)
                .child(
                    label(goal, 15., 590., c.text_strong)
                        .grow(1.)
                        .shrink()
                        .wrap_anywhere(),
                )
                .child(note(&t.sample, dark)),
        );
    } else {
        for item in &a.criteria {
            if let Some(target) = &item.target {
                let mut actual = row().center_y().gap(5.);
                if a.criteria.len() > 1 {
                    actual = actual.child(mark(symbol(&item.result), dark));
                }
                page = page
                    .child(
                        line()
                            .pt(14.)
                            .gap(6.)
                            .flex_wrap()
                            .child(label(&target.label, 15., 590., c.text_strong))
                            .child(actual.child(label(&target.observed, 19., 650., c.text_strong)))
                            .child(note(&target.short_goal, dark)),
                    )
                    .child(note(&target.sample, dark).pt(3.).wrap());
            } else {
                page = page
                    .child(prose(&item.text, dark).pt(12.))
                    .child(prose(item.detail.as_deref().unwrap_or("Unscored"), dark));
            }
        }
        let last_target = a.criteria.last().and_then(|item| item.target.as_ref());
        if show_total(
            a.criteria.len(),
            last_target.map(|target| target.sample.as_str()),
            &t.sample,
        ) {
            page = page.child(note(&t.sample, dark));
        }
    }
    if let Some(coverage) = &t.coverage {
        let mut body = col().w_full().gap(5.);
        let mut accessible = String::from("Coverage");
        for (index, item) in coverage.rows.iter().enumerate() {
            accessible.push_str(&format!(", {}", item.summary));
            body = body
                .child(
                    line()
                        .gap(7.)
                        .child(if index == 0 {
                            label("Coverage", 13., 600., c.text_strong)
                        } else {
                            el()
                        })
                        .child(
                            label(&item.summary, 13., 490., c.text_base)
                                .grow(1.)
                                .shrink()
                                .wrap_anywhere(),
                        )
                        .child(chevron(s.coverage, dark)),
                )
                .child(
                    row()
                        .w_full()
                        .h(5.)
                        .radius(3.)
                        .fill(c.border_weak)
                        .child(el().h(5.).radius(3.).w(w * item.fraction).fill(c.info.fg)),
                );
        }
        page = page.child(
            el().role("button")
                .focusable(true)
                .label(accessible)
                .expanded(s.coverage)
                .w_full()
                .pt(15.)
                .pb(10.)
                .child(body)
                .on_press(|s: &mut State| s.coverage = !s.coverage),
        );
        if s.coverage {
            if let Some(scope) = &coverage.scope {
                page = page.child(prose(scope, dark));
            }
            page = page.child(prose(&coverage.minimum, dark));
            for item in &coverage.rows {
                page = page.child(prose(&item.detail, dark));
            }
            if let Some(m) = &a.missing {
                page = page.child(prose(m, dark));
            }
        }
    }
    page
}

pub fn detail(mut page: El, a: &Answer, dark: bool, s: &State, w: f32) -> El {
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
        .child(
            if a.builds.is_some() {
                // A profile has no winner to lean towards.
                let plain = Verdict {
                    result: a.verdict.result.clone(),
                    status: a.verdict.status.clone(),
                    lean: None,
                };
                score(&plain, a.confidence.value, dark)
            } else {
                score(&a.verdict, a.confidence.value, dark)
            }
            .py(10.),
        )
        .child(rule(dark));
    if let Some(builds) = &a.builds {
        return crate::builds::question(page, a, builds, s, w, dark);
    }
    let observed_judges = a
        .comparisons
        .iter()
        .any(|g| g.candidate.observed.recorded() || g.base.observed.recorded());
    if let Some(q) = &a.quality {
        if best {
            page = page.child(prose(&a.headline, dark).pt(12.));
        }
        page = q.rows(page, a, s, w, dark);
        if let Some(support) = &a.assessments {
            page = support.view(page, q, &a.question.id, s, dark);
        }
    } else if judge {
        page = page.child(heading(&a.headline, dark));
        for g in &a.comparisons {
            if a.paired_grades == Some(0)
                && !g.candidate.observed.recorded()
                && !g.base.observed.recorded()
            {
                continue;
            }
            page = page.child(
                line()
                    .pt(14.)
                    .gap(5.)
                    .child(prose(g.decision.state.as_deref().unwrap_or_default(), dark).shrink())
                    .child(confidence(g.decision.confidence, dark)),
            );
            for e in [&g.candidate, &g.base] {
                let tag = crate::Tag::new(&g.decision.group, &e.effort, &e.model);
                page = page.child(
                    line()
                        .child(tag.button(dark))
                        .child(note(e.observed.price(), dark)),
                );
            }
        }
        if observed_judges {
            let mode = cost_label(
                a.comparisons
                    .iter()
                    .flat_map(|g| [g.candidate.observed.billing, g.base.observed.billing]),
            );
            page = page.child(note(format!("Per vote · {mode} · * partial"), dark));
        }
        if let Some(m) = &a.missing {
            page = page.child(prose(m, dark));
        }
    } else {
        page = targets(page, a, dark, s, w);
    }
    if a.quality.is_none() && !judge {
        page = crate::quality::expenses(page, a, s, w, dark);
    } else if best {
        let billing = cost_label(a.arms.iter().map(|arm| arm.billing));
        let partial = if a.arms.iter().any(|arm| arm.partial) {
            " · * partial"
        } else {
            ""
        };
        page = page.child(
            line()
                .child(label("Per review", 16., 620., c.text_strong))
                .child(note(format!("{billing}{partial}"), dark))
                .pt(16.)
                .pb(6.),
        );
        for arm in &a.arms {
            let tag = match arm.models.as_slice() {
                [m] => crate::Tag::display(&m.display_name, &m.model).button(dark),
                _ => chip(&arm.display_name, dark),
            };
            page = page.child(line().py(9.).gap(6.).child(tag.shrink()).child(label(
                cost(arm.cost_per_trial, arm.partial, arm.wall_ms_per_trial),
                14.,
                580.,
                c.text_strong,
            )));
        }
    }
    if a.quality.is_none() && (!judge || a.paired_grades != Some(0) || observed_judges) {
        page = crate::quality::paths(page, &format!("report/{}", a.question.id), false, dark);
    }
    let notes = &a.version_notes.items;
    if !notes.is_empty() {
        let open = s.disclosure.versions;
        let name = if a.older_versions.items.is_empty() {
            "Version not recorded"
        } else {
            "Older versions not counted"
        };
        page = page.child(rule(dark)).child(
            toggle(name, open, dark).on_press(move |s: &mut State| s.disclosure.versions = !open),
        );
        if open {
            for text in notes.iter().filter_map(|n| n.as_deref()) {
                page = page.child(prose(text, dark));
            }
        }
    }
    page = page.child(rule(dark)).child(
        toggle("What counts as a win?", s.criteria, dark)
            .on_press(|s: &mut State| s.criteria = !s.criteria),
    );
    if s.criteria {
        page = page.child(prose(&a.question.decision, dark));
        if let Some(q) = &a.quality {
            page = q.requirements(page, dark);
            if let Some(m) = &a.missing {
                page = page.child(prose(m, dark));
            }
        } else if !judge {
            for item in &a.criteria {
                if (a.targets.score_goal.is_some() || item.target.is_some())
                    && item.text != a.question.decision
                {
                    page = page.child(prose(&item.text, dark));
                }
                if a.targets.score_goal.is_some() {
                    if let Some(detail) = &item.detail {
                        page = page.child(prose(detail, dark));
                    }
                }
                if let Some(target) = &item.target {
                    if a.criteria.len() == 1 {
                        page = page.child(note(&a.targets.sample, dark));
                    }
                    if target.reviews > 0 {
                        page = page
                            .child(prose(&format!("{}: {}", target.label, target.status), dark));
                    }
                }
            }
        }
        page = history(page, a, dark);
    }
    page = page.child(rule(dark)).child(
        toggle("Cases and source runs", s.gaps, dark).on_press(|s: &mut State| s.gaps = !s.gaps),
    );
    if s.gaps {
        page = evidence(page, a, None, dark);
    }
    page
}
pub(super) fn history(mut page: El, a: &Answer, dark: bool) -> El {
    for prior in &a.rule_history {
        let date = prior.at.split('T').next().unwrap_or(&prior.at);
        page = page
            .child(heading(
                &format!(
                    "Previous rule v{} · {date} · {}",
                    prior.version, prior.status
                ),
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
    page
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    #[serde(default)]
    model: String,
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
                "Case & checks",
                target(format!("case/{eval}/{id}")),
                "",
                "",
                dark,
            ));
        if let Some((_, trials)) = cases.iter().find(|(k, _)| k.as_str() == id) {
            let mut entries: Vec<_> = trials.values().collect();
            entries.sort_by_key(|(e, _)| std::cmp::Reverse(&e.run_id));
            let mut current_run = None;
            for (e, votes) in entries {
                if current_run != Some(&e.run_id) {
                    current_run = Some(&e.run_id);
                    let date = crate::run_date(&e.run_id).unwrap_or_else(|| e.run_id.clone());
                    page = page.child(crate::evals::entry(
                        &format!("Full run · {date}"),
                        target(format!("run/{}", e.run_id)),
                        "Checks, tools and grades",
                        "",
                        dark,
                    ));
                }
                let key: String = e.version.chars().take(7).collect();
                let mut parts = e.trial.split("__").skip(1);
                let setup = parts.next().unwrap_or(&e.trial);
                let rep = parts.next().unwrap_or_default().replace('-', " ");
                let configured = definition.setup(setup);
                let tag = match &configured {
                    Some((tag, _)) if e.model.is_empty() || tag.matches(&e.model) => {
                        tag.button(dark)
                    }
                    _ => crate::Tag::raw(&e.model).button(dark),
                };
                page = page
                    .child(line().gap(6.).child(tag).child(note(
                        format!(
                            "{} vote{} · {key}",
                            votes.len(),
                            if votes.len() == 1 { "" } else { "s" }
                        ),
                        dark,
                    )))
                    .child(crate::evals::entry(
                        &format!("Review · {setup} · {rep}"),
                        format!("review/{}/{}", e.run_id, e.trial),
                        configured
                            .filter(|(_, skill)| *skill != setup && *skill != "—")
                            .map_or("", |(_, skill)| skill),
                        "",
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
            "Experiment",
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
