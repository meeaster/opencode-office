use crate::{
    State, button,
    table::{Header, Table, compact},
};
use crate::{
    api::{Answer, Summary},
    decimal, label, link, rule, run_link, title,
};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;
use std::collections::BTreeMap;

fn status(value: &str, dark: bool, leaning: Option<&str>) -> El {
    let c = &oc::kit(dark).c;
    let (caption, tone) = match value {
        "met" => ("Met", c.success.fg),
        "not_met" => ("Not met", c.danger.fg),
        "answered" => ("Answered", c.info.fg),
        "mixed" => ("Mixed", c.info.fg),
        _ => ("Insufficient", c.warning.fg),
    };
    let caption = match (value, direction(leaning)) {
        ("insufficient", Some(d)) => format!("{caption} · leaning {d}"),
        _ => caption.to_string(),
    };
    let ink = tone.mix(c.text_strong, if dark { 0.22 } else { 0.43 });
    el().px(8.)
        .h(24.)
        .radius(6.)
        .center()
        .fill(c.bg_base.mix(tone, if dark { 0.14 } else { 0.09 }))
        .child(label(caption, 12.5, 600., ink))
}

pub(super) fn money(amount: Option<f64>) -> String {
    match amount {
        Some(v) if v > 0. && v < 0.005 => "<$0.01".into(),
        Some(v) => format!("${v:.2}"),
        None => "—".into(),
    }
}

pub fn cost_label<'a>(values: impl Iterator<Item = &'a str>) -> &'static str {
    let mut api = false;
    let mut subscription = false;
    for mode in values {
        api |= matches!(mode, "api" | "mixed");
        subscription |= matches!(mode, "subscription" | "mixed");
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

fn gap_text(text: &str) -> String {
    text.replace("1 more model arm(s)", "another model")
        .replace("model arm(s)", "models")
        .replace("1 more trial(s) ", "1 more trial ")
        .replace("trial(s)", "trials")
}

fn direction(value: Option<&str>) -> Option<&'static str> {
    match value {
        Some("toward_met") => Some("yes"),
        Some("toward_not_met") => Some("no"),
        _ => None,
    }
}

fn confidence(leaning: Option<&str>, score: f64) -> String {
    let caption = match leaning {
        Some("toward_met") => "Leaning yes",
        Some("toward_not_met") => "Leaning no",
        Some("mixed") => "Mixed signals",
        _ if score == 0. => "No data yet",
        _ => "Confidence",
    };
    format!("{caption} · {score:.0}/100")
}

fn friendly(text: &str, a: &Answer) -> String {
    let mut result = gap_text(text);
    for arm in &a.arms {
        for m in &arm.models {
            result = result.replace(&m.model, &m.display_name);
        }
        if a.question.compare.by == "model" {
            result = result.replace(&arm.key, &arm.display_name);
        }
    }
    if a.question.compare.by == "model"
        && let Some(key) = result.strip_prefix("Missing arm: ")
    {
        let key = key.trim_end_matches('.');
        let name = key.replace('-', " ");
        return format!("Missing model: {}", title(&name));
    }
    result
}

fn history(a: &Answer, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let points = &a.confidence.history;
    let mut chart = row().h(26.).label("Confidence history");
    let width = (98. / points.len().max(1) as f32).min(7.);
    for (i, p) in points.iter().enumerate() {
        let h = 2. + 24. * (p.confidence.clamp(0., 100.) as f32 / 100.);
        let ink = if i + 1 == points.len() {
            c.info.fg
        } else {
            c.info.fg.mix(c.bg_base, 0.32)
        };
        chart = chart.child(
            col()
                .w(width)
                .pt(26. - h)
                .child(el().w((width - 1.).max(1.)).h(h).radius(1.).fill(ink)),
        );
    }
    chart
}

fn outlook(mut page: El, a: &Answer, dark: bool, info: bool) -> El {
    let c = &oc::kit(dark).c;
    let limit = &a.confidence.limited_by;
    page = page.child(
        row()
            .w_full()
            .center_y()
            .gap(8.)
            .child(
                label(
                    confidence(a.leaning.as_deref(), a.confidence.value),
                    16.,
                    600.,
                    c.text_strong,
                )
                .grow(1.)
                .shrink()
                .wrap(),
            )
            .child(history(a, dark))
            .child(
                button("About confidence")
                    .w(44.)
                    .child(
                        el().w(19.)
                            .h(19.)
                            .radius(10.)
                            .fill(c.layer_01)
                            .center()
                            .child(label("i", 14., 650., c.text_base)),
                    )
                    .on_press(|s: &mut State| s.info = !s.info),
            )
            .pt(10.),
    );
    if info {
        if let Some(item) = a.criteria.iter().find(|item| item.id == limit.criterion_id) {
            let why = if limit.factor == "coverage" {
                "not enough cases or repeats yet"
            } else if item.confidence.as_ref().is_some_and(|r| r.reason.is_some()) {
                "not enough evidence to measure stability"
            } else {
                "results vary between draws"
            };
            page = page.child(
                label(
                    format!("Limited by: {} ({why})", item.text.trim_end_matches('.')),
                    14.,
                    450.,
                    c.text_base,
                )
                .w_full()
                .wrap()
                .pt(6.),
            );
        }
        let caveat = "How stable the answer is with more of the same evidence — not proof the cases are representative.";
        page = page.child(label(caveat, 13., 450., c.text_base).w_full().wrap().pt(6.));
    }
    next_step(page, a, dark)
}
fn next_step(mut page: El, a: &Answer, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if let Some(step) = &a.next_increment {
        let reviews = if step.cells == 1 { "review" } else { "reviews" };
        let caption = match (step.cells, step.est_usd) {
            (0, _) => "Next step · No reviews planned".into(),
            (n, Some(v)) => format!("Next step ≈ {} · {n} {reviews}", money(Some(v))),
            (n, None) => format!("Next step · {n} {reviews} · Cost unknown"),
        };
        page = page.child(
            label(caption, 16., 600., c.text_strong)
                .w_full()
                .wrap()
                .pt(14.),
        );
    }
    page
}
pub fn home(mut page: El, questions: &[Summary], dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if questions.is_empty() {
        return page.child(label("No questions yet", 18., 550., c.text_strong).pt(28.));
    }
    let mut groups = BTreeMap::new();
    for q in questions {
        groups.entry(&q.area).or_insert_with(Vec::new).push(q);
    }
    for (area, items) in groups {
        page = page.child(
            label(
                title(&area.replace(['-', '_'], " ")),
                23.,
                650.,
                c.text_strong,
            )
            .pt(22.)
            .pb(4.),
        );
        for q in items {
            let mut meta = row().w_full().center_y().gap(8.).child(
                label(
                    if q.decisions.is_empty() {
                        confidence(q.leaning.as_deref(), q.confidence.value)
                    } else {
                        crate::models::summary(&q.decisions)
                    },
                    14.,
                    600.,
                    c.text_strong,
                )
                .grow(1.)
                .shrink()
                .wrap(),
            );
            if q.gaps.count > 0 && q.gaps.est_usd != Some(0.) {
                let cost = q.gaps.est_usd.map_or_else(
                    || "Gap —".to_string(),
                    |v| format!("Gap ≈ {}", money(Some(v))),
                );
                meta = meta.child(label(cost, 13., 500., c.text_base));
            }
            if q.status != "insufficient" {
                meta = meta.child(status(&q.status, dark, None));
            }
            page = page
                .child(
                    link(&q.title, format!("question/{}", q.id))
                        .py(16.)
                        .gap(6.)
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .gap(8.)
                                .child(
                                    label(&q.title, 17., 600., c.text_strong)
                                        .grow(1.)
                                        .shrink()
                                        .wrap(),
                                )
                                .child(
                                    rune::icon(&oc::icons::CHEVRON_RIGHT, 19.).color(c.text_base),
                                ),
                        )
                        .child(
                            label(
                                if !q.decisions.is_empty() {
                                    if q.reference_status.as_deref() == Some("draft") {
                                        "Judge · Draft".into()
                                    } else {
                                        "Effort by model".into()
                                    }
                                } else {
                                    if let Some(a) = q
                                        .detail
                                        .as_ref()
                                        .filter(|_| q.headline.chars().count() > 140)
                                    {
                                        format!(
                                            "{} criteria · {} gaps",
                                            a.criteria.len(),
                                            q.gaps.count
                                        )
                                    } else {
                                        q.detail.as_ref().map_or_else(
                                            || gap_text(&q.headline),
                                            |a| friendly(&q.headline, a),
                                        )
                                    }
                                },
                                14.,
                                450.,
                                c.text_base,
                            )
                            .w_full()
                            .wrap(),
                        )
                        .child(meta.pt(2.)),
                )
                .child(rule(dark));
        }
    }
    let mode = cost_label(
        questions
            .iter()
            .filter(|q| q.gaps.est_usd.is_some_and(|v| v > 0.))
            .map(|q| q.gaps.billing.as_str()),
    );
    if mode != "Billing unknown" {
        page = page.child(label(format!("≈ {mode}"), 12.5, 450., c.text_base).pt(10.));
    }
    page
}

pub(super) fn heading(name: &str, dark: bool) -> El {
    label(name, 18., 620., oc::kit(dark).c.text_strong)
        .pt(24.)
        .pb(9.)
}

fn comparison(page: El, a: &Answer, w: f32, dark: bool) -> El {
    let arms = &a.arms;
    let by = a.question.compare.by.as_str();
    let headers = arms
        .iter()
        .map(|a| {
            let names = a
                .models
                .iter()
                .map(|m| m.display_name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let (short, full) = if by == "model" {
                (compact(&a.display_name), a.display_name.clone())
            } else {
                let skill = if a.display_name == "none" {
                    "—"
                } else {
                    &a.display_name
                };
                let short = if a.models.len() == 1 {
                    format!("{} · {skill}", compact(&names))
                } else {
                    skill.to_string()
                };
                (short, format!("{} · {names}", a.display_name))
            };
            Header::new(short, full)
        })
        .collect();
    let mut grid = Table::new(w, 108., &title(by), headers, dark);
    grid.line(
        "Trials",
        arms.iter().map(|a| a.n.to_string()).collect(),
        false,
    );
    grid.scores(
        "Score",
        None,
        &arms.iter().map(|a| a.score).collect::<Vec<_>>(),
    );
    grid.line(
        "Bugs caught",
        arms.iter()
            .map(|a| {
                a.defect_recall
                    .map_or_else(|| "—".into(), |v| format!("{:.0}%", 100. * v))
            })
            .collect(),
        false,
    );
    grid.named(
        "False alarms",
        "False alarms per clean case".into(),
        arms.iter()
            .map(|a| decimal(a.false_alarms_per_clean))
            .collect(),
    );
    grid.line(
        "Per review",
        arms.iter()
            .map(|a| {
                price(
                    a.cost_per_trial
                        .zip(a.judge_cost_per_trial)
                        .map(|(s, j)| s + j),
                    a.partial || a.judge_partial,
                )
            })
            .collect(),
        true,
    );
    grid.line(
        "Subject",
        arms.iter()
            .map(|a| price(a.cost_per_trial, a.partial))
            .collect(),
        false,
    );
    grid.line(
        "Judges",
        arms.iter()
            .map(|a| price(a.judge_cost_per_trial, a.judge_partial))
            .collect(),
        false,
    );
    let mode = cost_label(
        arms.iter()
            .flat_map(|a| [a.billing.as_str(), a.judge_billing.as_str()])
            .chain(
                a.gaps
                    .iter()
                    .filter(|g| g.est_usd.is_some_and(|v| v > 0.))
                    .map(|g| g.billing.as_str()),
            ),
    );
    let partial = if arms.iter().any(|a| a.partial || a.judge_partial) {
        " · * Partial"
    } else {
        ""
    };
    page.child(heading("Comparison", dark))
        .child(grid.view("comparison"))
        .child(
            label(
                format!("{mode}{partial}"),
                12.5,
                450.,
                oc::kit(dark).c.text_base,
            )
            .pt(8.),
        )
}
pub fn detail(mut page: El, a: &Answer, w: f32, dark: bool, state: &State) -> El {
    let c = &oc::kit(dark).c;
    let body = |s: &str| label(s, 15., 450., c.text_base).w_full().wrap();
    page = page.child(
        label(&a.question.title, 23., 650., c.text_strong)
            .w_full()
            .wrap()
            .pt(16.)
            .pb(12.),
    );
    if !a.decisions.is_empty() {
        page = crate::models::decisions(page, a, w, dark, state);
        if a.next_increment.as_ref().is_some_and(|step| step.cells > 0) {
            page = next_step(page, a, dark);
        }
    } else {
        if a.status != "insufficient" {
            page = page.child(row().child(status(&a.status, dark, None)));
        }
        if let Some(answer) = a
            .conclusion
            .as_ref()
            .or_else(|| (a.status != "insufficient").then_some(&a.headline))
        {
            page = page.child(body(&friendly(answer, a)).pt(6.));
        }
        page = page.child(body(&a.question.decision));
        page = outlook(page, a, dark, state.info);
        if !a.criteria.is_empty() {
            let expand = a.criteria.len() > 1 || state.criteria;
            if a.criteria.len() == 1 {
                page = page.child(
                    button("Criterion")
                        .w_full()
                        .on_press(|s: &mut State| s.criteria = !s.criteria)
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .gap(8.)
                                .child(label("Criterion", 15., 550., c.text_strong).grow(1.))
                                .child(status(&a.criteria[0].result, dark, None))
                                .child(label(
                                    if expand { "−" } else { "+" },
                                    19.,
                                    500.,
                                    c.text_base,
                                )),
                        ),
                );
            } else {
                page = page.child(heading("Criteria", dark));
            }
            if expand {
                for criterion in &a.criteria {
                    let mut copy = col().w_full().py(12.).gap(6.).child(
                        label(&criterion.text, 15., 550., c.text_strong)
                            .w_full()
                            .wrap(),
                    );
                    if a.criteria.len() > 1 {
                        let mut verdict = row().w_full().center_y().gap(10.).child(status(
                            &criterion.result,
                            dark,
                            criterion.leaning.as_deref(),
                        ));
                        if let Some(rating) = &criterion.confidence {
                            verdict = verdict.child(label(
                                format!("{:.0}/100", rating.value),
                                13.5,
                                550.,
                                c.text_base,
                            ));
                        }
                        copy = copy.child(verdict);
                    }
                    if let Some(detail) = criterion
                        .detail
                        .as_deref()
                        .filter(|t| !t.is_empty() && *t != "Not recorded for all required arms.")
                    {
                        copy = copy.child(
                            label(friendly(detail, a), 13.5, 450., c.text_base)
                                .w_full()
                                .wrap_anywhere(),
                        );
                    }
                    page = page.child(rule(dark)).child(copy);
                }
            }
        }
        if !a.arms.is_empty() {
            page = comparison(page, a, w, dark);
        }
    }
    if !a.gaps.is_empty() {
        let total: Option<f64> = a.gaps.iter().map(|g| g.est_usd).sum();
        let cost = match total {
            Some(v) if v > 0. => format!("≈ {}", money(total)),
            None => "—".to_string(),
            _ => String::new(),
        };
        page = page.child(
            button("What’s missing")
                .w_full()
                .on_press(|s: &mut State| s.gaps = !s.gaps)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(10.)
                        .child(
                            label(
                                format!(
                                    "{} {}",
                                    a.gaps.len(),
                                    if a.gaps.len() == 1 { "gap" } else { "gaps" }
                                ),
                                16.,
                                600.,
                                c.text_strong,
                            )
                            .grow(1.),
                        )
                        .child(label(cost, 14., 550., c.text_base))
                        .child(label(
                            if state.gaps { "−" } else { "+" },
                            19.,
                            500.,
                            c.text_base,
                        )),
                ),
        );
        if state.gaps {
            for gap in &a.gaps {
                page = page.child(rule(dark)).child(
                    row()
                        .w_full()
                        .py(11.)
                        .gap(12.)
                        .child(
                            label(friendly(&gap.text, a), 14., 450., c.text_strong)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(label(
                            if gap.est_usd == Some(0.) {
                                String::new()
                            } else {
                                money(gap.est_usd)
                            },
                            14.,
                            550.,
                            c.text_strong,
                        )),
                );
            }
        }
    }
    evidence(page, a, None, dark)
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
