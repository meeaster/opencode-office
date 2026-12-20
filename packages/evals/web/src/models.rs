use crate::{
    State,
    api::{Answer, Audit, Calibration},
    button, decimal, label, link, navigate,
    questions::{cost_label, price},
    rule, run_link,
    table::{Header, Table},
    title,
};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub struct Index {
    rows: Vec<Comparison>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Comparison {
    question_id: String,
    reference_status: Option<String>,
    cells: Vec<Cell>,
    confidence: Option<f64>,
}
impl Comparison {
    fn scope(&self) -> String {
        let scope = self
            .cells
            .first()
            .map_or("", |c| c.scope.as_str())
            .replace("code-review", "Code review")
            .replace("judge-effort", "judge effort");
        if self.reference_status.as_deref() == Some("draft") {
            format!("{scope} · Draft key")
        } else {
            scope
        }
    }
}
#[derive(Deserialize)]
struct Cell {
    id: String,
    name: String,
    effort: String,
    role: String,
    selected: bool,
    scope: String,
    #[serde(flatten)]
    observed: Measures,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Measures {
    n: usize,
    score: Option<f64>,
    bugs_caught: Option<usize>,
    known_bugs: Option<usize>,
    important_false_alarms_per_clean: Option<f64>,
    cost: Option<f64>,
    billing: String,
    partial: bool,
    wall_ms: Option<f64>,
    judge_metrics: Option<JudgeMetrics>,
}
#[derive(Deserialize)]
pub struct Profile {
    cell: Cell,
    rows: Vec<Comparison>,
    evidence: Vec<Evidence>,
}
#[derive(Deserialize)]
struct Evidence {
    id: String,
    title: String,
    #[serde(rename = "trialIds")]
    trials: Vec<String>,
    #[serde(rename = "voteIds")]
    votes: Vec<String>,
    confidence: Option<f64>,
    runs: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Paired {
    criterion_id: String,
    base: Measures,
    candidate: Measures,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    criterion_id: String,
    group: String,
    base_effort: String,
    candidate_effort: String,
    chosen: Option<String>,
    provisional: bool,
    reason_code: String,
    reason: Reason,
    confidence: Option<f64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reason {
    extra_defect_cases: Option<i64>,
    score_delta: Option<f64>,
    cost_ratio: Option<f64>,
    alarm_delta: Option<f64>,
    mae_delta: Option<f64>,
    classification_delta: Option<f64>,
    drift_ratio: Option<f64>,
}
impl Verdict {
    fn explanation(&self, pair: Option<&Paired>, judge: bool) -> String {
        let r = &self.reason;
        match self.reason_code.as_str() {
            "preference" => Some("Judge preference".into()),
            "cost" => r.cost_ratio.map(|v| format!("{v:.2}× cost · over limit")),
            "coverage" => pair.map(|p| {
                let unit = if judge { "votes" } else { "reviews" };
                if p.base.n == 0 {
                    format!("No paired {unit} yet")
                } else {
                    format!("{} paired {unit}", p.base.n)
                }
            }),
            "repeats" => Some("Needs repeat votes".into()),
            "pricing" => Some("Incomplete pricing".into()),
            "alarms" => r
                .alarm_delta
                .map(|v| format!("{v:+.2} alarms / clean review")),
            "defects" => r.extra_defect_cases.map(|v| format!("{v:+} defect cases")),
            "score" => r.score_delta.map(|v| format!("{v:+.2} score")),
            "classification" => r
                .classification_delta
                .map(|v| format!("{:+.1} pp accuracy", 100. * v)),
            "mae" => r.mae_delta.map(|v| format!("{v:+.2} MAE")),
            "drift" => r.drift_ratio.map(|v| format!("{v:.2}× repeat drift")),
            _ => None,
        }
        .unwrap_or_else(|| "Needs more evidence".into())
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JudgeMetrics {
    classification: Option<f64>,
    false_alarm_agreement: Option<f64>,
    consensus_mae: Option<f64>,
    repeat_drift: Option<f64>,
}

const REVIEW: &[&str] = &["Score", "Bugs", "Alarms", "Cost", "Time"];
const JUDGE: &[&str] = &["Key", "Alarms", "MAE", "Drift", "Cost", "Time"];
fn measures(judge: bool) -> &'static [&'static str] {
    if judge { JUDGE } else { REVIEW }
}
fn meaning(metric: &str, judge: bool) -> &'static str {
    match (metric, judge) {
        ("Score", _) => "Score / 10",
        ("Bugs", _) => "Bugs caught",
        ("Alarms", false) => "Important alarms / clean",
        ("Key", _) => "Answer-key accuracy",
        ("Alarms", true) => "False alarm agreement",
        ("MAE", _) => "MAE vs others",
        ("Drift", _) => "Repeat drift",
        ("Cost", true) => "Cost / vote",
        ("Time", true) => "Time / vote",
        ("Cost", false) => "Cost / review",
        _ => "Time / review",
    }
}
fn value(a: &Measures, metric: &str, judge: bool) -> String {
    if a.n == 0 {
        return "—".into();
    }
    let pct = |v: Option<f64>| v.map_or_else(|| "—".into(), |x| format!("{:.0}%", 100. * x));
    let time = |v: Option<f64>| v.map_or_else(|| "—".into(), |x| format!("{:.1}s", x / 1000.));
    match metric {
        "Cost" => {
            return if a.partial && a.cost.is_none() {
                "—*".into()
            } else {
                price(a.cost, a.partial)
            };
        }
        "Time" => return time(a.wall_ms),
        _ => {}
    }
    if judge {
        let Some(m) = &a.judge_metrics else {
            return "—".into();
        };
        return match metric {
            "Key" => pct(m.classification),
            "Alarms" => pct(m.false_alarm_agreement),
            "MAE" => decimal(m.consensus_mae),
            "Drift" => decimal(m.repeat_drift),
            _ => unreachable!(),
        };
    }
    match metric {
        "Score" => decimal(a.score),
        "Bugs" => match (a.bugs_caught, a.known_bugs) {
            (Some(b), Some(n)) if n > 0 => format!("{b}/{n}"),
            _ => "—".into(),
        },
        "Alarms" => decimal(a.important_false_alarms_per_clean),
        _ => unreachable!(),
    }
}

fn rating(v: Option<f64>) -> String {
    v.map_or_else(|| "".into(), |x| format!("{x:.0}/100"))
}
fn effort_order(e: &str) -> usize {
    ["minimal", "low", "medium", "high", "xhigh", "max"]
        .iter()
        .position(|s| *s == e)
        .unwrap_or(10)
}
fn role(judge: bool) -> &'static str {
    if judge { "Judge" } else { "Reviewer" }
}

fn invalid<'a>(audit: Option<&'a Audit>, cell: &Cell) -> Option<&'a Calibration> {
    audit?
        .judges
        .iter()
        .find(|j| j.model == cell.id && j.invalid_rate.is_some_and(|v| v > 0.))
}
fn invalid_chip(j: &Calibration, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let pct = j.invalid_rate.unwrap_or_default() * 100.;
    let rate = if pct < 1. {
        "<1%".into()
    } else {
        format!("{pct:.0}%")
    };
    el().h(18.)
        .px(4.)
        .radius(4.)
        .center()
        .fill(c.bg_base.mix(c.warning.fg, 0.14))
        .child(label(
            format!("{rate} invalid"),
            11.5,
            600.,
            c.warning.fg.mix(c.text_strong, 0.48),
        ))
}
pub fn grid(
    mut page: El,
    index: &Index,
    audit: Option<&Audit>,
    s: &State,
    w: f32,
    dark: bool,
) -> El {
    let c = &oc::kit(dark).c;
    let judge = matches!(s.route.as_str(), "models/judge" | "judges");
    let mut switch = row().w_full().px(3.).py(3.).radius(9.).fill(c.layer_01);
    for j in [false, true] {
        let active = judge == j;
        let mut tab = button(role(j)).w((w - 6.) / 2.).radius(7.).child(label(
            role(j),
            14.,
            600.,
            if active { c.text_strong } else { c.text_base },
        ));
        if active {
            tab = tab.fill(c.bg_base)
        } else {
            tab = tab.on_press(move |_: &mut State| {
                navigate(if j { "models/judge" } else { "models" }, false)
            });
        }
        switch = switch.child(tab);
    }
    page = page
        .child(
            row()
                .w_full()
                .center_y()
                .pt(9.)
                .pb(6.)
                .child(label("Models", 24., 650., c.text_strong).grow(1.))
                .child(
                    button("Room")
                        .w(84.)
                        .on_press(|_: &mut State| navigate("room", false))
                        .child(
                            row()
                                .center_y()
                                .px(11.)
                                .h(31.)
                                .radius(7.)
                                .fill(c.layer_01)
                                .child(label("Room", 14., 550., c.text_strong))
                                .child(
                                    rune::icon(&oc::icons::CHEVRON_RIGHT, 15.).color(c.text_base),
                                ),
                        ),
                ),
        )
        .child(switch);
    let mut scopes = BTreeMap::new();
    for r in &index.rows {
        scopes
            .entry(&r.question_id)
            .or_insert_with(Vec::new)
            .push(r);
    }
    let metrics = measures(judge);
    let selected = s.metric[usize::from(judge)];
    if scopes.is_empty() {
        page = page.child(label("No evidence yet", 15., 500., c.text_base).py(20.));
    }
    for rows in scopes.values() {
        let cells: Vec<_> = rows.iter().flat_map(|r| &r.cells).collect();
        page = page.child(
            label(rows[0].scope(), 14., 500., c.text_base)
                .pt(16.)
                .w_full()
                .wrap(),
        );
        let mut tabs = row().w_full();
        for (i, &metric) in metrics.iter().enumerate() {
            let on = i == selected;
            tabs = tabs.child(
                col()
                    .w(w / metrics.len() as f32)
                    .child(
                        button(metric)
                            .w_full()
                            .on_press(move |s: &mut State| s.metric[usize::from(judge)] = i)
                            .child(label(
                                metric,
                                13.,
                                if on { 650. } else { 500. },
                                if on { c.text_strong } else { c.text_base },
                            )),
                    )
                    .child(el().w_full().h(2.).fill(if on {
                        oc::brand(dark)
                    } else {
                        c.border_weak
                    })),
            );
        }
        let metric = metrics[selected];
        page = page.child(tabs);

        let mut efforts = vec![];
        for cell in &cells {
            if !efforts.contains(&cell.effort) {
                efforts.push(cell.effort.clone());
            }
        }
        efforts.sort_by_key(|e| effort_order(e));
        let mut grid = Table::new(
            w,
            104.,
            "Model",
            efforts
                .iter()
                .map(|e| Header::new(title(e), format!("{} effort", title(e))))
                .collect(),
            dark,
        );
        for r in rows {
            let items = &r.cells;
            let Some(first) = items.first() else { continue };
            let name = &first.name;
            let confidence = r.confidence;
            let left = col()
                .w_full()
                .h(70.)
                .pt(15.)
                .gap(4.)
                .child(
                    label(name, 14., 600., c.text_strong)
                        .w_full()
                        .truncate_fade(),
                )
                .child(
                    label(
                        format!("Conf. {}", rating(confidence)),
                        12.5,
                        450.,
                        c.text_base,
                    )
                    .w_full(),
                );
            grid.custom(left, 70., |i, width| {
                let Some(cell) = items.iter().find(|m| m.effort == *efforts[i]) else {
                    return el()
                        .w(width)
                        .h(70.)
                        .center()
                        .child(label("—", 14., 450., c.text_base));
                };
                let path = format!(
                    "model/{}/{}",
                    cell.role,
                    js_sys::encode_uri_component(&cell.id)
                );
                let issue = invalid(audit, cell);
                let mut inner = col().center().w(width - 4.).h(64.).gap(2.).radius(7.);
                if cell.selected {
                    inner = inner.fill(c.bg_base.mix(c.success.fg, 0.13));
                }
                let second = if metric == "Cost" { "Time" } else { "Cost" };
                inner = inner
                    .child(label(
                        value(&cell.observed, metric, judge),
                        15.,
                        600.,
                        c.text_strong,
                    ))
                    .child(label(
                        if cell.observed.n == 0 {
                            "No data".into()
                        } else if metric == "Score"
                            && cell.observed.score.is_none()
                            && cell.observed.cost.is_none()
                        {
                            format!("{} reviews", cell.observed.n)
                        } else {
                            value(&cell.observed, second, judge)
                        },
                        12.5,
                        450.,
                        c.text_base,
                    ));
                let mut caption = format!("{} · {}", name, cell.effort);
                if let Some(j) = issue {
                    inner = inner.child(invalid_chip(j, dark));
                    caption.push_str(&format!(" · {} of {} invalid", j.invalid, j.requests));
                }
                button(&caption)
                    .w(width)
                    .h(70.)
                    .on_press(move |_: &mut State| navigate(&path, false))
                    .child(inner)
            });
        }
        let unit = if judge { "vote" } else { "review" };
        let second = if metric == "Cost" { "time" } else { "cost" };
        let mode = billing(cells.iter().map(|cell| &cell.observed));
        page = page
            .child(grid.view("effort"))
            .child(
                label(
                    format!("{} · {second} per {unit}", meaning(metric, judge)),
                    13.,
                    500.,
                    c.text_base,
                )
                .w_full()
                .wrap()
                .pt(10.),
            )
            .child(label(mode, 12.5, 450., c.text_base).pt(4.));
    }
    if let Some(audit) = audit {
        page = page.child(label("All-run audit", 18., 600., c.text_strong).pt(24.));
        page = crate::judges(page, audit, w, dark);
    }
    page
}

fn billing<'a>(values: impl Iterator<Item = &'a Measures>) -> String {
    let mut partial = false;
    let mode = cost_label(values.map(|a| {
        partial |= a.partial;
        a.billing.as_str()
    }));
    if partial {
        format!("{mode} · * Partial")
    } else {
        mode.into()
    }
}
fn measures_table(
    mut page: El,
    kind: &str,
    columns: &[(&str, &Measures)],
    judge: bool,
    w: f32,
    dark: bool,
) -> El {
    let c = &oc::kit(dark).c;
    let arms: Vec<_> = columns.iter().map(|(_, a)| *a).collect();
    let headers = columns
        .iter()
        .map(|(e, _)| Header::new(title(e), format!("{} effort", title(e))))
        .collect();
    let mut table = Table::new(w, 155., kind, headers, dark);
    table.line(
        if judge { "Votes" } else { "Reviews" },
        arms.iter().map(|a| a.n.to_string()).collect(),
        false,
    );
    for metric in measures(judge) {
        let numbers = arms.iter().map(|a| value(a, metric, judge)).collect();
        if *metric == "Alarms" {
            table.named(
                if judge {
                    "Alarm agreement"
                } else {
                    "Alarms / clean"
                },
                meaning(metric, judge).into(),
                numbers,
            );
        } else {
            table.line(meaning(metric, judge), numbers, false);
        }
    }
    let mode = billing(arms.into_iter());
    page = page.child(table.view(kind));
    page.child(label(mode, 12.5, 450., c.text_base).pt(6.).pb(12.))
}

pub fn profile(mut page: El, p: &Profile, audit: Option<&Audit>, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let cell = &p.cell;
    let judge = cell.role == "judge";
    page = page
        .child(label(role(judge), 14., 500., c.text_base).pt(18.))
        .child(
            label(
                format!("{} · {}", cell.name, cell.effort),
                24.,
                650.,
                c.text_strong,
            )
            .w_full()
            .wrap()
            .pt(6.)
            .pb(10.),
        );
    if let Some(j) = invalid(audit, cell) {
        page = page.child(
            row()
                .w_full()
                .gap(7.)
                .center_y()
                .pb(10.)
                .child(invalid_chip(j, dark))
                .child(label(
                    format!("{} of {} requests · all runs", j.invalid, j.requests),
                    13.,
                    480.,
                    c.text_base,
                )),
        );
    }
    for r in &p.rows {
        page = page.child(label(r.scope(), 14., 500., c.text_base).pb(8.));
        let columns: Vec<_> = r
            .cells
            .iter()
            .map(|c| (c.effort.as_str(), &c.observed))
            .collect();
        page = measures_table(page, "Observed", &columns, judge, w, dark);
    }
    page = page.child(
        label("Evidence by question", 18., 620., c.text_strong)
            .pt(12.)
            .pb(10.),
    );
    let mut runs = vec![];
    for e in &p.evidence {
        let (n, unit) = if judge {
            (e.votes.len(), "vote")
        } else {
            (e.trials.len(), "review")
        };
        let count = format!("{n} {unit}{}", if n == 1 { "" } else { "s" });
        page = page.child(rule(dark)).child(
            link(&e.title, format!("question/{}", e.id))
                .py(13.)
                .gap(6.)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(8.)
                        .child(
                            label(&e.title, 16., 550., c.text_strong)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(rune::icon(&oc::icons::CHEVRON_RIGHT, 18.).color(c.text_base)),
                )
                .child(
                    row()
                        .w_full()
                        .gap(8.)
                        .child(
                            label(count, 14., 450., c.text_base)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(label(rating(e.confidence), 13., 550., c.text_base)),
                ),
        );
        for id in &e.runs {
            if !runs.contains(&id) {
                runs.push(id);
            }
        }
    }
    if p.evidence.is_empty() {
        page = page.child(label("No matching questions", 14., 450., c.text_base));
    }
    if !runs.is_empty() {
        page = page.child(
            label("Source runs", 17., 600., c.text_strong)
                .pt(16.)
                .pb(8.),
        );
    }
    runs.sort();
    for id in runs.into_iter().rev() {
        page = page.child(rule(dark)).child(run_link(id, None, dark));
    }
    page
}

pub fn summary(groups: &[Verdict]) -> String {
    let pending = groups.iter().filter(|g| g.chosen.is_none()).count();
    let draft = groups
        .iter()
        .filter(|g| g.provisional && g.chosen.is_some())
        .count();
    [
        (groups.len() - pending - draft, "settled"),
        (draft, "provisional"),
        (pending, "pending"),
    ]
    .into_iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, t)| format!("{n} {t}"))
    .collect::<Vec<_>>()
    .join(" · ")
}

pub fn decisions(mut page: El, a: &Answer, w: f32, dark: bool, s: &State) -> El {
    let c = &oc::kit(dark).c;
    let judge = a.role == "judge";
    let mode = if a.reference_status.as_deref() == Some("draft") {
        " · Draft"
    } else {
        ""
    };
    page = page.child(
        label(
            format!("{}{mode} · {}", role(judge), summary(&a.decisions)),
            14.,
            500.,
            c.text_base,
        )
        .pt(4.)
        .pb(14.),
    );
    for (idx, g) in a.decisions.iter().enumerate() {
        let pair = a.paired.iter().find(|p| p.criterion_id == g.criterion_id);
        let efforts = format!("{} / {}", g.base_effort, g.candidate_effort);
        let open = s.group == Some(idx);
        let pending = g.chosen.is_none();
        let caption = if pending {
            "Pending".into()
        } else if g.provisional {
            format!("Favors {}", g.chosen.as_deref().unwrap_or_default())
        } else {
            format!("Use {}", g.chosen.as_deref().unwrap_or_default())
        };
        let ink = if pending || g.provisional {
            c.warning.fg
        } else {
            c.success.fg
        };
        page = page.child(rule(dark)).child(
            col()
                .w_full()
                .role("button")
                .focusable(true)
                .label(format!(
                    "{} · {efforts}: {caption}. {}",
                    g.group,
                    g.explanation(pair, judge)
                ))
                .on_press(move |s: &mut State| s.group = if open { None } else { Some(idx) })
                .py(14.)
                .gap(6.)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(6.)
                        .child(
                            label(format!("{} · {efforts}", g.group), 15., 600., c.text_strong)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(
                            el().px(7.)
                                .h(24.)
                                .center()
                                .radius(5.)
                                .fill(c.bg_base.mix(ink, 0.12))
                                .child(label(caption, 12.5, 600., ink.mix(c.text_strong, 0.38))),
                        ),
                )
                .child(
                    row()
                        .w_full()
                        .gap(6.)
                        .center_y()
                        .child(
                            label(g.explanation(pair, judge), 13.5, 450., c.text_base)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(label(rating(g.confidence), 13., 550., c.text_base))
                        .child(label(if open { "−" } else { "+" }, 17., 500., c.text_base)),
                ),
        );
        if let Some(p) = pair.filter(|_| open) {
            if p.base.n == 0 && p.candidate.n == 0 {
                let route = if judge { "models/judge" } else { "models" };
                page = page.child(
                    link("View observed results", route.into()).child(
                        row()
                            .w_full()
                            .h(44.)
                            .center_y()
                            .child(
                                label("View observed results", 14., 550., c.text_strong).grow(1.),
                            )
                            .child(rune::icon(&oc::icons::CHEVRON_RIGHT, 18.).color(c.text_base)),
                    ),
                );
                continue;
            }
            page = measures_table(
                page,
                "Paired",
                &[
                    (&g.base_effort, &p.base),
                    (&g.candidate_effort, &p.candidate),
                ],
                judge,
                w,
                dark,
            );
        }
    }
    page = page.child(rule(dark)).child(
        button("Decision rule")
            .w_full()
            .on_press(|s: &mut State| s.criteria = !s.criteria)
            .child(
                row()
                    .w_full()
                    .child(label("Decision rule", 14., 550., c.text_base).grow(1.))
                    .child(label(
                        if s.criteria { "−" } else { "+" },
                        16.,
                        500.,
                        c.text_base,
                    )),
            ),
    );
    if s.criteria {
        page = page.child(
            label(&a.question.decision, 14., 450., c.text_base)
                .w_full()
                .wrap()
                .pb(12.),
        );
    }
    page
}
