use crate::{
    State,
    api::{Answer, Billing, Confidence},
    decimal, label, link,
    questions::{arrow, cost, cost_label, heading, prose, score, toggle},
    rule,
    session::model_name,
    table::{Header, Table, compact},
    title,
};
use rune::{Align, El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Default)]
pub struct Disclosure {
    pair: Option<String>,
    vote: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
pub struct Quality {
    groups: Vec<Matchup>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Matchup {
    partial_pairs: bool,
    id: String,
    title: String,
    state: String,
    confidence: Confidence,
    arm: Side,
    against: Side,
    total: usize,
    none: usize,
    pairs: Vec<Pair>,
    by_judge: Vec<Ballot>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Side {
    label: String,
    wins: usize,
    serious_false_alarms: usize,
    #[serde(flatten)]
    measures: Measures,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Measures {
    n: usize,
    cost: Option<f64>,
    partial: bool,
    pub billing: Billing,
    wall_ms: Option<f64>,
    characters: Option<f64>,
    lengths: Option<usize>,
    defect_recall: Option<f64>,
    defect_reviews: Option<usize>,
    alarms: Option<f64>,
    judged_pairs: Option<usize>,
    judge_metrics: Option<Calibration>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Calibration {
    classification: Option<f64>,
    consensus_mae: Option<f64>,
    repeat_drift: Option<f64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ballot {
    id: String,
    display_name: String,
    arm: usize,
    against: usize,
    ties: usize,
    agreements: usize,
    comparable: usize,
    vote_ids: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scorer {
    id: String,
    display_name: String,
    score: Option<f64>,
    grades: Vec<Grade>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grade {
    case_id: String,
    model: String,
    score: f64,
    reasons: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pair {
    case_id: String,
    left: String,
    right: String,
    complete: bool,
    votes: Vec<Vote>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vote {
    vote_id: String,
    judge: Judge,
    preferred: String,
    unblind: Map,
    reasons: String,
    whats_different: String,
    differences: Vec<Difference>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Difference {
    side: String,
    importance: String,
    false_alarm: bool,
    text: String,
}
#[derive(Deserialize)]
struct Judge {
    model: String,
}
#[derive(Deserialize)]
struct Map {
    #[serde(rename = "A")]
    a: String,
    #[serde(rename = "B")]
    b: String,
}

fn header(name: &str, dark: bool) -> El {
    label(name, 21., 650., oc::kit(dark).c.text_strong)
        .w_full()
        .wrap()
        .pt(18.)
        .pb(9.)
}
fn pct(v: Option<f64>) -> String {
    v.map_or_else(|| "—".into(), |x| format!("{:.0}%", x * 100.))
}
impl Measures {
    pub fn recorded(&self) -> bool {
        self.cost.is_some() || self.wall_ms.is_some()
    }
    pub fn price(&self) -> String {
        cost(self.cost, self.partial, self.wall_ms)
    }
    fn values(&self, ordinary: Option<f64>) -> Vec<String> {
        let mut values = vec![self.n.to_string()];
        if let Some(j) = &self.judge_metrics {
            values.extend([
                pct(j.classification),
                decimal(j.consensus_mae),
                decimal(j.repeat_drift),
            ]);
        } else {
            values.extend([pct(self.defect_recall), decimal(self.alarms.or(ordinary))]);
        }
        values.extend([
            crate::questions::price(self.cost, self.partial),
            self.wall_ms
                .map_or("—".into(), |v| format!("{:.1}s", v / 1000.)),
        ]);
        if self.judge_metrics.is_none() {
            values.push(self.characters.map_or("—".into(), |x| format!("{x:.0}")));
        }
        values
    }
}

impl Matchup {
    fn name(&self, side: &str) -> String {
        match side {
            "arm" => title(&self.arm.label),
            "against" => title(&self.against.label),
            "none" => "Tie".into(),
            _ => "Unknown".into(),
        }
    }
    fn result(&self, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        row()
            .w_full()
            .center_y()
            .gap(6.)
            .child(
                label(
                    format!("{}: {}", compact(&self.name("arm")), self.arm.wins),
                    14.,
                    600.,
                    c.text_strong,
                )
                .grow(1.)
                .shrink()
                .wrap(),
            )
            .child(
                label(
                    format!("{}: {}", compact(&self.name("against")), self.against.wins),
                    14.,
                    480.,
                    c.text_strong,
                )
                .grow(1.)
                .shrink()
                .wrap(),
            )
            .child(label(
                format!("Tie: {}", self.none),
                14.,
                480.,
                c.text_strong,
            ))
    }
    fn bar(&self, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let mut line = row().w_full().h(7.).fill(c.border_weak);
        for (n, color) in [
            (self.arm.wins, c.success.fg),
            (self.against.wins, c.info.fg),
        ] {
            if n > 0 {
                line = line.child(el().w(w * n as f32 / self.total as f32).h(7.).fill(color));
            }
        }
        line
    }
}
impl Quality {
    pub fn billing(&self) -> &'static str {
        cost_label(
            self.groups
                .iter()
                .flat_map(|g| [g.arm.measures.billing, g.against.measures.billing]),
        )
    }
    pub fn rows(&self, mut page: El, a: &Answer, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let best = a.question.compare.by == "model";
        page = page
            .child(prose("Tap a matchup for judge votes and averages", dark))
            .child(rule(dark));
        for g in &self.groups {
            let mut body = col().grow(1.).shrink().gap(4.);
            if !best {
                body = body
                    .child(label(&g.title, 15., 610., c.text_strong).w_full().wrap())
                    .child(score(&g.state, g.confidence.value, dark));
            }
            body = body.child(g.result(dark));
            if !best {
                let mut prices = row().w_full().gap(5.);
                for side in [&g.arm, &g.against] {
                    prices = prices.child(
                        label(
                            format!("{} {}", title(&side.label), side.measures.price()),
                            13.,
                            450.,
                            c.text_base,
                        )
                        .grow(1.)
                        .shrink()
                        .wrap(),
                    );
                }
                body = body.child(prices);
            }
            page = page
                .child(
                    link(&g.title, format!("matchup/{}/{}", a.question.id, g.id))
                        .py(12.)
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .gap(5.)
                                .child(body)
                                .child(arrow(dark)),
                        ),
                )
                .child(rule(dark));
        }
        page
    }
}

pub fn paths(page: El, root: &str, paired: bool, dark: bool) -> El {
    page.child(rule(dark))
        .child(crate::evals::entry(
            if paired {
                "How each judge voted"
            } else {
                "How each judge scored"
            },
            format!("{root}/judges"),
            if paired {
                "Picks, ties and agreement"
            } else {
                "Average scores and reasons"
            },
            "",
            dark,
        ))
        .child(crate::evals::entry(
            "The numbers",
            format!("{root}/numbers"),
            "Averages, price and time",
            "",
            dark,
        ))
}

fn columns(items: &[(&str, &str)]) -> Vec<Header> {
    items.iter().map(|(k, v)| Header::new(*k, *v)).collect()
}
fn judge_row(table: &mut Table, name: &str, route: String, values: Vec<String>, dark: bool) {
    let c = &oc::kit(dark).c;
    let left = link(name, route).h(44.).child(
        row()
            .h(44.)
            .w_full()
            .gap(2.)
            .center_y()
            .child(
                label(compact(name), 13., 580., c.text_strong)
                    .grow(1.)
                    .shrink()
                    .truncate_fade(),
            )
            .child(arrow(dark)),
    );
    table.custom(left, 44., |i, w, column| {
        let value = &values[i];
        label(value, 14., 480., c.text_strong)
            .role("cell")
            .label(format!("{name}, {column}: {value}"))
            .w(w)
            .align(Align::Center)
    });
}
fn numbers(mut page: El, a: &Answer, group: Option<&Matchup>, s: &State, w: f32, dark: bool) -> El {
    let judge = a.question.compare.by == "judge";
    let mut headers = columns(&[("n", "Reviews or votes in this row")]);
    let alarm_label = if group.is_some() {
        "Meaningful or critical false alarms unique to this side, averaged across judges then pairs"
    } else {
        "Important false alarms per clean review"
    };
    headers.extend(if judge {
        columns(&[
            ("Key", "Answer key accuracy"),
            ("MAE", "Mean absolute error against peers"),
            ("Drift", "Repeat drift"),
        ])
    } else {
        columns(&[
            (
                "Bugs",
                "Mean share of known defects caught per scored defect review",
            ),
            ("Alarms", alarm_label),
        ])
    });
    headers.extend(columns(&[
        ("Price", "Average USD per review or vote"),
        ("Time", "Average elapsed seconds"),
    ]));
    if !judge {
        headers.push(Header::new("Length", "Mean review length in characters"));
    }
    let mut table = Table::new(
        s,
        w,
        if judge { 135. } else { 112. },
        if judge { "Judge" } else { "Review" },
        headers,
        dark,
    );
    let mut modes = vec![];
    let mut notes = Vec::new();
    let mut add = |name: &str, m: &Measures, alarms: Option<f64>| {
        table.named(&compact(&title(name)), name.to_owned(), m.values(alarms));
        modes.push(m.billing);
        if !judge {
            notes.push(format!(
                "{} · bugs n={}{} · length n={}",
                title(name),
                m.defect_reviews.unwrap_or(0),
                m.judged_pairs
                    .map_or(String::new(), |n| format!(" · alarms n={n}")),
                m.lengths.unwrap_or(0)
            ));
        }
    };
    if let Some(g) = group {
        for side in [&g.arm, &g.against] {
            add(&side.label, &side.measures, None);
        }
    } else if judge {
        for g in &a.comparisons {
            for e in [&g.candidate, &g.base] {
                add(
                    &format!("{} · {}", g.decision.group, e.effort),
                    &e.observed,
                    None,
                );
            }
        }
    } else {
        for arm in &a.arms {
            if let Some(m) = &arm.measures {
                let name = match arm.models.as_slice() {
                    [model] if a.arms.len() == 1 => &model.display_name,
                    _ => &arm.display_name,
                };
                add(name, m, arm.important_false_alarms_per_clean);
            }
        }
    }
    page = page
        .child(heading("The numbers", dark))
        .child(prose(
            if group.is_some() {
                "Averages for paired reviews · swipe for more"
            } else {
                "Averages · swipe for more"
            },
            dark,
        ))
        .child(table.view("numbers"))
        .child(prose(
            &format!(
                "{} · * partial price · — unavailable",
                cost_label(modes.into_iter())
            ),
            dark,
        ));
    if !judge {
        page = page
            .child(prose(
                "Bugs: share of known defects caught. Length: characters.",
                dark,
            ))
            .child(prose(&format!("Alarms: {alarm_label}."), dark));
        for note in notes {
            page = page.child(prose(&note, dark));
        }
    }
    page
}

pub fn ordinary(mut page: El, a: &Answer, section: &str, s: &State, w: f32, dark: bool) -> El {
    page = page.child(header(&a.question.title, dark));
    if section == "numbers" {
        return numbers(page, a, None, s, w, dark);
    }
    let judges = a.by_judge.as_deref().unwrap_or_default();
    if let Some(id) = section.strip_prefix("judges/") {
        let Some(j) = judges.iter().find(|j| j.id == id) else {
            return page.child(prose("Judge unavailable", dark));
        };
        page = page.child(heading(&j.display_name, dark));
        if j.grades.is_empty() {
            return page.child(prose("No eligible grades yet.", dark));
        }
        for grade in &j.grades {
            page = page
                .child(heading(&crate::evals::case_name(&grade.case_id), dark))
                .child(prose(
                    &format!("{} · {:.2}", grade.model, grade.score),
                    dark,
                ));
            for reason in &grade.reasons {
                page = page.child(prose(reason, dark));
            }
        }
        return page;
    }
    page = page.child(heading("How each judge scored", dark));
    let mut table = Table::new(
        s,
        w,
        169.,
        "Judge",
        columns(&[
            ("Average", "Average score per review"),
            ("Reviews", "Scored reviews"),
        ]),
        dark,
    );
    for j in judges {
        judge_row(
            &mut table,
            &j.display_name,
            format!("report/{}/judges/{}", a.question.id, j.id),
            vec![decimal(j.score), j.grades.len().to_string()],
            dark,
        );
    }
    page.child(table.view("scores")).child(prose(
        "Tap a judge for scores and reasons. A dash means no eligible grades.",
        dark,
    ))
}

fn vote(mut page: El, g: &Matchup, p: &Pair, v: &Vote, caption: &str, s: &State, dark: bool) -> El {
    let id = v.vote_id.clone();
    let open = s.disclosure.vote.as_ref() == Some(&id);
    let pick = format!("{caption} → {}", compact(&g.name(&v.preferred)));
    page = page.child(toggle(&pick, open, dark).on_press(move |s: &mut State| {
        s.disclosure.vote = (!open).then(|| id.clone());
        s.disclosure.reason = None;
    }));
    if !open {
        return page.child(rule(dark));
    }
    page = page.child(heading("What’s different", dark));
    let name = |key: &str| {
        g.name(if key == p.left {
            "arm"
        } else if key == p.right {
            "against"
        } else {
            "unknown"
        })
    };
    page = page.child(prose(
        &format!("A = {} · B = {}", name(&v.unblind.a), name(&v.unblind.b)),
        dark,
    ));
    for d in &v.differences {
        let caption = format!(
            "{} · {}{}",
            g.name(&d.side),
            d.importance,
            if d.false_alarm { " · false alarm" } else { "" }
        );
        page = page
            .child(
                label(caption, 14., 600., oc::kit(dark).c.text_strong)
                    .pt(8.)
                    .w_full()
                    .wrap(),
            )
            .child(prose(&d.text, dark));
    }
    if v.differences.is_empty() && v.reasons == v.whats_different {
        page = page.child(prose("No separate findings listed.", dark));
    }
    if v.reasons != v.whats_different {
        page = page.child(prose(&v.whats_different, dark));
    }
    {
        let id = v.vote_id.clone();
        let full = s.disclosure.reason.as_ref() == Some(&id);
        page = page.child(
            toggle("Full reason", full, dark)
                .on_press(move |s: &mut State| s.disclosure.reason = (!full).then(|| id.clone())),
        );
        if full {
            page = page.child(prose(&v.reasons, dark));
        }
    }
    page.child(rule(dark))
}

pub fn evidence(mut page: El, a: &Answer, path: &str, s: &State, w: f32, dark: bool) -> El {
    let (id, section) = path.split_once('/').unwrap_or((path, ""));
    let Some(g) = a
        .quality
        .as_ref()
        .and_then(|q| q.groups.iter().find(|g| g.id == id))
    else {
        return page.child(heading("Matchup unavailable", dark));
    };
    page = page.child(header(&g.title, dark));
    let root = format!("matchup/{}/{id}", a.question.id);
    if section == "numbers" {
        return numbers(page, a, Some(g), s, w, dark);
    }
    if section == "judges" {
        page = page
            .child(heading("How each judge voted", dark))
            .child(prose("Tap a judge for each vote · swipe for more", dark));
        let mut table = Table::new(
            s,
            w,
            169.,
            "Judge",
            vec![
                Header::new(compact(&g.name("arm")), &g.arm.label),
                Header::new(compact(&g.name("against")), &g.against.label),
                Header::new("Ties", "No preference"),
                Header::new("Agree", "Agrees with other judges’ majority"),
            ],
            dark,
        );
        for j in &g.by_judge {
            let agreement = if j.comparable == 0 {
                "—".into()
            } else {
                format!("{}/{}", j.agreements, j.comparable)
            };
            judge_row(
                &mut table,
                &j.display_name,
                format!("{root}/judges/{}", j.id),
                vec![
                    j.arm.to_string(),
                    j.against.to_string(),
                    j.ties.to_string(),
                    agreement,
                ],
                dark,
            );
        }
        if g.by_judge.is_empty() {
            return page.child(prose("No votes yet", dark));
        }
        return page.child(table.view("votes")).child(prose("Agree: matches the majority of the other judges on the same pair and draw. Skips votes without a majority. Ties count as a choice.",dark));
    }
    if let Some(id) = section.strip_prefix("judges/") {
        let Some(j) = g.by_judge.iter().find(|j| j.id == id) else {
            return page.child(prose("Judge unavailable", dark));
        };
        page = page.child(heading(&j.display_name, dark));
        for p in &g.pairs {
            for v in p.votes.iter().filter(|v| j.vote_ids.contains(&v.vote_id)) {
                page = vote(page, g, p, v, &crate::evals::case_name(&p.case_id), s, dark);
            }
        }
        return page;
    }
    page = page
        .child(score(&g.state, g.confidence.value, dark))
        .child(g.result(dark).py(9.))
        .child(g.bar(w, dark))
        .child(prose(
            &format!(
                "{} votes across {} pairs{}",
                g.total,
                g.pairs.len(),
                if g.partial_pairs {
                    " · includes partial pairs"
                } else {
                    ""
                }
            ),
            dark,
        ));
    for side in [&g.arm, &g.against] {
        if side.serious_false_alarms > 0 {
            page = page.child(prose(
                &format!(
                    "{} · serious false alarm flags: {}",
                    title(&side.label),
                    side.serious_false_alarms
                ),
                dark,
            ));
        }
    }
    page = paths(page, &root, true, dark).child(heading("Review pairs", dark));
    for (i, p) in g.pairs.iter().enumerate() {
        let id = p.left.clone();
        let open = s.disclosure.pair.as_ref() == Some(&id);
        let name = format!(
            "{}. {} · {} votes{}",
            i + 1,
            crate::evals::case_name(&p.case_id),
            p.votes.len(),
            if p.complete { "" } else { " · partial" }
        );
        page = page
            .child(toggle(&name, open, dark).on_press(move |s: &mut State| {
                s.disclosure.pair = (!open).then(|| id.clone());
                s.disclosure.vote = None;
                s.disclosure.reason = None;
            }))
            .child(rule(dark));
        if open {
            for v in &p.votes {
                page = vote(page, g, p, v, &model_name(&v.judge.model), s, dark);
            }
            page = page.child(crate::evals::entry(
                "Reviews and answer key",
                format!("evidence/{}/{}", a.question.id, p.case_id),
                "",
                "",
                dark,
            ));
        }
    }
    page
}
