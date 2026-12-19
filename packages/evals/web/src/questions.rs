use crate::{
    api::{Answer, Arm, Summary},
    decimal, label, link, rule, run_link, title,
};
use rune::{Align, El, col, el, row};
use rune_theme_opencode as oc;
use std::collections::BTreeMap;

fn status(value: &str, dark: bool, criterion: bool, leaning: Option<&str>) -> El {
    let c = &oc::kit(dark).c;
    let (caption, tone) = match value {
        "met" => ("Met", c.success.fg),
        "not_met" => ("Not met", c.danger.fg),
        "answered" => ("Answered", c.info.fg),
        "mixed" => ("Mixed", c.info.fg),
        _ => (
            if criterion {
                "Not enough data"
            } else {
                "Insufficient"
            },
            c.warning.fg,
        ),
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

fn money(amount: Option<f64>) -> String {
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

fn price(value: Option<f64>, partial: bool) -> String {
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

fn confidence(answer: Option<&Answer>, score: f64) -> String {
    let mut directions = answer
        .into_iter()
        .flat_map(|a| &a.criteria)
        .filter_map(|c| direction(c.leaning.as_deref()));
    let caption = match directions.next() {
        Some(first) if directions.all(|d| d == first) => format!("Leaning {first}"),
        Some(_) => "Mixed signals".into(),
        None if score == 0. => "No data yet".into(),
        None => "Confidence".into(),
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

fn outlook(mut page: El, a: &Answer, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let limit = &a.confidence.limited_by;
    page = page.child(
        row()
            .w_full()
            .center_y()
            .gap(8.)
            .child(
                label(
                    confidence(Some(a), a.confidence.value),
                    16.,
                    600.,
                    c.text_strong,
                )
                .grow(1.)
                .shrink()
                .wrap(),
            )
            .child(history(a, dark))
            .pt(10.),
    );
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
    page=page.child(label("How stable the answer is with more of the same evidence — not proof the cases are representative.",13.,450.,c.text_base).w_full().wrap().pt(6.));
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
        if step.cells > 0 && step.est_usd.is_some() {
            let mode = cost_label(
                a.arms
                    .iter()
                    .flat_map(|a| [a.billing.as_str(), a.judge_billing.as_str()]),
            );
            page = page.child(
                label(format!("{mode} · Includes grading"), 13., 450., c.text_base)
                    .w_full()
                    .wrap(),
            );
        }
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
            let mut meta = row()
                .w_full()
                .center_y()
                .gap(10.)
                .child(status(&q.status, dark, false, None));
            if q.gaps.count > 0 && q.gaps.est_usd != Some(0.) {
                let cost = q.gaps.est_usd.map_or_else(
                    || "Gap cost unknown".to_string(),
                    |v| {
                        format!(
                            "Gap ~{} · {}",
                            money(Some(v)),
                            cost_label(std::iter::once(q.gaps.billing.as_str()))
                        )
                    },
                );
                meta = meta.child(label(cost, 13., 450., c.text_base).grow(1.).shrink().wrap());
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
                                q.detail.as_ref().map_or_else(
                                    || gap_text(&q.headline),
                                    |a| friendly(&q.headline, a),
                                ),
                                14.,
                                450.,
                                c.text_base,
                            )
                            .w_full()
                            .wrap(),
                        )
                        .child(
                            label(
                                confidence(q.detail.as_ref(), q.confidence.value),
                                14.,
                                600.,
                                c.text_strong,
                            )
                            .w_full()
                            .wrap(),
                        )
                        .child(meta.pt(2.)),
                )
                .child(rule(dark));
        }
    }
    page
}

fn heading(name: &str, dark: bool) -> El {
    label(name, 18., 620., oc::kit(dark).c.text_strong)
        .pt(24.)
        .pb(9.)
}

fn comparison(mut page: El, arms: &[Arm], by: &str, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(heading("Comparison", dark));
    for group in arms.chunks(if by == "model" { 2 } else { 3 }) {
        let cw = ((w - 115.) / group.len() as f32).floor();
        let line = |name: &str, values: Vec<String>, bold: bool| {
            let weight = if bold { 600. } else { 450. };
            let mut r = row()
                .w_full()
                .py(5.)
                .center_y()
                .child(label(name, 13., weight, c.text_base).grow(1.));
            for value in values {
                r = r.child(
                    label(value, 14., weight, c.text_strong)
                        .w(cw)
                        .align(Align::End)
                        .wrap_anywhere(),
                );
            }
            r
        };
        page = page
            .child(line(
                &title(by),
                group.iter().map(|a| a.display_name.clone()).collect(),
                true,
            ))
            .child(rule(dark));
        for (name, value) in [
            ("Trials", (|a: &Arm| a.n.to_string()) as fn(&Arm) -> String),
            ("Score", |a| decimal(a.score)),
            ("Bugs caught", |a| {
                a.defect_recall
                    .map_or_else(|| "—".into(), |v| format!("{:.0}%", 100. * v))
            }),
            ("False alarms¹", |a| decimal(a.false_alarms_per_clean)),
        ] {
            page = page.child(line(name, group.iter().map(value).collect(), false));
        }
        page = page
            .child(rule(dark))
            .child(line(
                "Per review",
                group
                    .iter()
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
            ))
            .child(line(
                "Subject",
                group
                    .iter()
                    .map(|a| price(a.cost_per_trial, a.partial))
                    .collect(),
                false,
            ))
            .child(line(
                "Judges",
                group
                    .iter()
                    .map(|a| price(a.judge_cost_per_trial, a.judge_partial))
                    .collect(),
                false,
            ));
    }
    let mode = cost_label(
        arms.iter()
            .flat_map(|a| [a.billing.as_str(), a.judge_billing.as_str()]),
    );
    let partial = if arms.iter().any(|a| a.partial || a.judge_partial) {
        " · * Partial estimate"
    } else {
        ""
    };
    page.child(label("¹ Per clean case · — Not recorded", 12.5, 450., c.text_base).pt(6.))
        .child(
            label(format!("{mode} USD{partial}"), 12.5, 450., c.text_base)
                .w_full()
                .wrap()
                .pt(2.),
        )
}

pub fn detail(mut page: El, a: &Answer, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let body = |s: &str| label(s, 15., 450., c.text_base).w_full().wrap();
    page = page
        .child(
            label(&a.question.title, 23., 650., c.text_strong)
                .w_full()
                .wrap()
                .pt(16.)
                .pb(12.),
        )
        .child(row().w_full().child(status(&a.status, dark, false, None)));
    if let Some(conclusion) = a
        .conclusion
        .as_deref()
        .filter(|s| !s.is_empty() && *s != a.headline)
    {
        page = page.child(
            label(conclusion, 17., 550., c.text_strong)
                .w_full()
                .wrap()
                .pt(10.),
        );
    }
    page = page
        .child(
            label(friendly(&a.headline, a), 16., 500., c.text_strong)
                .w_full()
                .wrap()
                .pt(9.),
        )
        .child(body(&format!("Decision: {}", a.question.decision)).pt(6.));
    page = outlook(page, a, dark);
    if !a.criteria.is_empty() {
        page = page.child(heading("Criteria", dark));
        for criterion in &a.criteria {
            let mut copy = col().w_full().py(12.).gap(6.).child(
                label(&criterion.text, 15., 550., c.text_strong)
                    .w_full()
                    .wrap(),
            );
            let mut verdict = row().w_full().center_y().gap(10.).child(status(
                &criterion.result,
                dark,
                true,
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
    if !a.arms.is_empty() {
        page = comparison(page, &a.arms, &a.question.compare.by, w, dark);
    }
    if !a.gaps.is_empty() {
        page = page.child(heading("What’s missing", dark));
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
        let total: Option<f64> = a.gaps.iter().map(|g| g.est_usd).sum();
        if total != Some(0.) {
            let mode = cost_label(
                a.gaps
                    .iter()
                    .filter(|g| g.est_usd != Some(0.))
                    .map(|g| g.billing.as_str()),
            );
            page = page.child(rule(dark)).child(
                row()
                    .w_full()
                    .pt(10.)
                    .child(label(format!("Total · {mode}"), 13., 550., c.text_strong).grow(1.))
                    .child(label(
                        total.map_or_else(|| "Unknown".into(), |v| money(Some(v))),
                        14.,
                        600.,
                        c.text_strong,
                    )),
            );
        }
    }
    page = page.child(heading("Evidence", dark));
    if a.runs.is_empty() {
        page = page.child(body("No matching runs yet."));
    }
    for id in a.runs.iter().rev() {
        page = page.child(rule(dark)).child(run_link(
            id,
            None,
            a.question.selector.panel.first(),
            dark,
        ));
    }
    page
}
