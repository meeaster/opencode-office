use crate::{
    State,
    api::{Answer, Billing, Confidence},
    audits::{badge, chip, legend},
    decimal,
    identity::{Model, Tag},
    label, link,
    questions::{
        Verdict, arrow, confidence, cost, cost_label, heading, line, note, prose, score, toggle,
    },
    rule,
    table::{Header, Table},
    title,
};
use rune::{Align, El, col, el, row};
use rune_theme_opencode as oc;
use serde::{Deserialize, Serialize};

mod assessments;
pub use assessments::Assessments;
mod decision;
pub use decision::Explanation;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Disclosure {
    pub versions: bool,
    support: bool,
    assessment: Option<String>,
    why: bool,
    flag: Option<(String, usize)>,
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
    verdict: Verdict,
    progress: Progress,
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
struct Progress {
    completed: usize,
    required: usize,
    min_cases: usize,
    min_reps: usize,
    distinct_cases: usize,
    completed_cases: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Side {
    identity: Model,
    measure_rows: Vec<Measure>,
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
    identity: Model,
    choices: Vec<String>,
    agreements: usize,
    comparable: usize,
    vote_ids: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scorer {
    identity: Option<Model>,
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
    #[serde(default)]
    version: Option<serde_json::Value>,
    vote_id: String,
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
    fn side_tag(&self, key: &str) -> Option<Tag> {
        let side = match key {
            "arm" => &self.arm,
            "against" => &self.against,
            _ => return None,
        };
        let m = &side.identity;
        (side.label == format!("{} · {}", m.display_name, m.effort)).then(|| m.tag())
    }
    fn side_label(&self, key: &str, dark: bool) -> El {
        self.side_tag(key)
            .map_or_else(|| chip(&self.name(key), dark), |tag| tag.button(dark))
    }
    fn sides(&self, mode: &str, dark: bool) -> El {
        let left = self.arm.identity.tag();
        let right = self.against.identity.tag();
        if mode == "skill" && left.full() == right.full() {
            return left.button(dark);
        }
        line()
            .gap(4.)
            .child(left.button(dark))
            .child(note("vs", dark))
            .child(right.button(dark))
    }
    fn split(&self, mode: &str, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let side = |x: &Side, key: &str| {
            let mut tag = row().center_y().gap(4.).child(choice(key, dark));
            if mode == "skill"
                || (mode == "variant"
                    && x.label != x.identity.effort
                    && self.side_tag(key).is_none())
            {
                tag = tag.child(
                    label(self.name(key), 13., 550., c.text_strong)
                        .shrink()
                        .wrap(),
                );
            }
            let count = label(x.wins.to_string(), 16., 640., c.text_strong);
            let r = row().gap(4.).center_y().shrink();
            if key == "arm" {
                r.child(tag.shrink()).child(count)
            } else {
                r.child(count).child(tag.shrink())
            }
        };
        let labels = line()
            .gap(4.)
            .child(side(&self.arm, "arm"))
            .child(
                row()
                    .center_y()
                    .gap(4.)
                    .px(5.)
                    .py(3.)
                    .radius(5.)
                    .fill(c.layer_01)
                    .child(choice("none", dark))
                    .child(label(
                        format!("Tie {}", self.none),
                        13.,
                        560.,
                        c.text_strong,
                    )),
            )
            .child(side(&self.against, "against"));
        let mut bar = row().w(w).h(9.).clip_rounded(3.);
        if self.total == 0 {
            bar = bar.fill(c.border_weak);
        }
        for (n, pick) in [
            (self.arm.wins, "arm"),
            (self.none, "none"),
            (self.against.wins, "against"),
        ] {
            if n == 0 {
                continue;
            }
            let width = w * n as f32 / self.total as f32;
            let segment = if pick == "none" {
                hatch(width, 9., dark)
            } else {
                el().w(width).h(9.).fill(if pick == "arm" {
                    c.info.fg
                } else {
                    c.text_strong
                })
            };
            bar = bar.child(segment);
        }
        col().w_full().gap(8.).child(labels).child(bar)
    }
    fn prices(&self, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        line()
            .child(label(self.arm.measures.price(), 14., 570., c.text_strong))
            .child(label(
                self.against.measures.price(),
                14.,
                570.,
                c.text_strong,
            ))
    }
    fn key(&self, dark: bool) -> El {
        let mut r = line().py(12.).gap(6.).flex_wrap();
        for key in ["arm", "none", "against"] {
            r = r.child(
                row()
                    .center_y()
                    .gap(5.)
                    .child(choice(key, dark))
                    .child(self.side_label(key, dark)),
            );
        }
        r
    }
    fn coverage(&self) -> String {
        format!(
            "{} of {} pairs judged",
            self.progress.completed, self.progress.required
        )
    }
    fn billing(&self) -> String {
        billing([&self.arm.measures, &self.against.measures].into_iter())
    }
}
fn billing<'a>(items: impl Iterator<Item = &'a Measures>) -> String {
    let mut partial = false;
    let mode = cost_label(items.map(|m| {
        partial |= m.partial;
        m.billing
    }));
    format!(
        "Per review · {mode}{}",
        if partial { " · * partial" } else { "" }
    )
}
fn hatch(w: f32, h: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut fill = el()
        .w(w)
        .h(h)
        .clip_rounded(1.)
        .fill(c.bg_base.mix(c.text_base, 0.18));
    for i in 0..=(w / 5.).ceil() as usize {
        fill = fill.child(
            el().absolute(i as f32 * 5., -2.)
                .w(1.5)
                .h(h + 4.)
                .rotate(0.48)
                .fill(c.text_base),
        );
    }
    fill
}
fn choice(key: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    match key {
        "arm" => el().w(11.).h(11.).radius(6.).fill(c.info.fg),
        "against" => el().w(11.).h(11.).radius(2.).fill(c.text_strong),
        _ => hatch(11., 11., dark),
    }
}
fn marks<'a>(items: impl Iterator<Item = &'a str>, dark: bool) -> El {
    items.fold(row().center_y().gap(5.).flex_wrap(), |r, key| {
        r.child(choice(key, dark))
    })
}
fn section_row(text: &str, tail: &str, dark: bool) -> El {
    line()
        .py(16.)
        .gap(6.)
        .child(
            label(text, 16., 640., oc::kit(dark).c.text_strong)
                .shrink()
                .wrap(),
        )
        .child(note(tail, dark))
}
impl Quality {
    pub fn requirements(&self, mut page: El, dark: bool) -> El {
        for g in &self.groups {
            let p = &g.progress;
            page = page.child(prose(
                &format!(
                    "{}: {} of {} cases represented, {} with all {} repetitions judged.",
                    g.title, p.distinct_cases, p.min_cases, p.completed_cases, p.min_reps
                ),
                dark,
            ));
        }
        page
    }
    pub fn rows(&self, mut page: El, a: &Answer, s: &State, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let mode = a.question.compare.by.as_str();
        let best = mode == "model";
        if let Some(explanation) = &a.explanation {
            page = explanation.intro(page, best, &a.verdict.result, s, dark);
        }
        page = page.child(
            line()
                .pt(17.)
                .pb(8.)
                .child(label("Judge votes", 16., 630., c.text_strong))
                .child(
                    legend(
                        self.groups
                            .iter()
                            .flat_map(|g| [&g.arm.identity, &g.against.identity]),
                        dark,
                    )
                    .shrink()
                    .align(Align::End),
                ),
        );
        for g in &self.groups {
            page = page.child(g.sides(mode, dark).pt(8.));
            let mut body = col().w_full().gap(6.);
            if !best
                && (mode == "skill"
                    || g.verdict.lean != a.verdict.lean
                    || g.verdict.result != a.verdict.result)
            {
                body = body.child(
                    label(
                        g.verdict.lean.as_ref().unwrap_or(&g.verdict.status),
                        14.,
                        600.,
                        c.text_strong,
                    )
                    .w_full()
                    .wrap(),
                );
            }
            body = body.child(
                line()
                    .child(g.split(mode, w - 21., dark).w(w - 21.))
                    .child(arrow(dark)),
            );
            if !best {
                body = body.child(g.prices(dark));
            }
            page = page.child(
                link(&g.title, format!("matchup/{}/{}", a.question.id, g.id))
                    .py(4.)
                    .child(body),
            );
            if !best {
                page = page.child(
                    line()
                        .child(note(g.coverage(), dark))
                        .child(confidence(g.confidence.value, dark)),
                );
            }
            if s.disclosure.why
                && let Some(explanation) = &a.explanation
            {
                page = explanation.details(page, g, a, s, dark);
            }
            page = page.child(rule(dark));
        }
        if best {
            if let Some(m) = &a.missing {
                page = page.child(note(m, dark).pt(12.).w_full().wrap());
            }
        } else {
            page = page.child(
                note(
                    billing(
                        self.groups
                            .iter()
                            .flat_map(|g| [&g.arm.measures, &g.against.measures]),
                    ),
                    dark,
                )
                .py(14.),
            );
        }
        page
    }
}

pub fn paths(mut page: El, root: &str, paired: bool, dark: bool) -> El {
    for (key, text) in [
        (
            "judges",
            if paired {
                "How each judge voted"
            } else {
                "How each judge scored"
            },
        ),
        ("numbers", "The numbers"),
    ] {
        page = page.child(rule(dark)).child(
            link(text, format!("{root}/{key}")).child(
                line()
                    .h(46.)
                    .child(label(text, 14.5, 550., oc::kit(dark).c.text_strong))
                    .child(arrow(dark)),
            ),
        );
    }
    page
}

fn columns(items: &[(&str, &str)]) -> Vec<Header> {
    items.iter().map(|(k, v)| Header::new(*k, *v)).collect()
}
fn judge_row(
    table: &mut Table,
    tag: Tag,
    name: &str,
    route: String,
    values: Vec<String>,
    dark: bool,
) {
    let c = &oc::kit(dark).c;
    let left = link(name, route).h(44.).child(
        row()
            .h(44.)
            .w_full()
            .gap(2.)
            .center_y()
            .child(row().grow(1.).shrink().child(tag.mark(dark)))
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
#[derive(Deserialize)]
pub struct Measure {
    partial: bool,
    billing: Option<Billing>,
    label: String,
    definition: String,
    unit: String,
    n: usize,
    denominator: String,
    unavailable: Option<String>,
    value: Option<f64>,
}
impl Measure {
    fn text(&self) -> String {
        let Some(v) = self.value else {
            return "—".into();
        };
        match self.unit.as_str() {
            "ms" => format!("{:.1}s{}", v / 1000., if self.partial { "*" } else { "" }),
            "USD" => crate::questions::price(Some(v), self.partial),
            "percent" => pct(Some(v)),
            "characters" => format!("{v:.1}"),
            _ => decimal(Some(v)),
        }
    }
}
pub fn expenses(mut page: El, a: &Answer, s: &State, w: f32, dark: bool) -> El {
    let arms: Vec<_> = a
        .arms
        .iter()
        .filter_map(|arm| arm.measure_rows.as_ref().map(|rows| (arm, rows)))
        .collect();
    let Some((first, rows)) = arms.first() else {
        return page;
    };
    let common = match first.models.as_slice() {
        [m] if a.question.compare.by != "model"
            && arms.iter().all(|(arm, _)| {
                arm.display_name != m.display_name
                    && matches!(arm.models.as_slice(), [other]
                    if other.model == m.model && other.display_name == m.display_name)
            }) =>
        {
            Some(m)
        }
        _ => None,
    };
    if let Some(model) = common {
        page = page.child(
            Tag::display(&model.display_name, &model.model)
                .button(dark)
                .pt(10.),
        );
    }
    let headers = arms
        .iter()
        .map(|(arm, _)| {
            if let [m] = arm.models.as_slice() {
                let tag = Tag::display(&m.display_name, &m.model);
                if common.is_some() {
                    return Header::new(
                        &arm.display_name,
                        format!("{} · {}", arm.display_name, tag.full()),
                    );
                }
                return Header::model(
                    tag,
                    if m.display_name == arm.display_name {
                        ""
                    } else {
                        &arm.display_name
                    },
                    86.,
                );
            }
            let full = arm
                .models
                .iter()
                .map(|m| m.display_name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            if full.is_empty() || full == arm.display_name {
                return Header::new(&arm.display_name, &arm.display_name);
            }
            let identity = format!("{} · {full}", arm.display_name);
            Header::new(&arm.display_name, identity)
        })
        .collect();
    let mut table = Table::new(s, w, 108., "Per review", headers, dark);
    if a.targets.score_goal.is_some() {
        table.line(
            "Score",
            arms.iter()
                .map(|(arm, _)| {
                    arm.score.map_or_else(
                        || "—".into(),
                        |v| {
                            format!("{v:.3}")
                                .trim_end_matches('0')
                                .trim_end_matches('.')
                                .to_owned()
                        },
                    )
                })
                .collect(),
            true,
        );
    }
    let mut partial = false;
    let mut missing = false;
    let mut missing_time = false;
    let mut modes = vec![];
    for (i, m) in rows
        .iter()
        .enumerate()
        .filter(|(_, m)| matches!(m.unit.as_str(), "USD" | "ms"))
    {
        let values = arms
            .iter()
            .map(|(_, items)| {
                let item = &items[i];
                missing |= item.value.is_none();
                missing_time |= item.value.is_none() && item.unit == "ms";
                if item.value.is_some() {
                    partial |= item.partial;
                    modes.extend(item.billing);
                }
                item.text()
            })
            .collect();
        table.line(&m.label, values, false);
    }
    page = page.child(table.view("review-expenses"));
    let mut notes = vec![];
    if !modes.is_empty() {
        notes.push(cost_label(modes.into_iter()));
    }
    if missing {
        notes.push(if missing_time {
            "— unavailable"
        } else {
            "— price unavailable"
        });
    }
    if partial {
        notes.push("* partial");
    }
    if !notes.is_empty() {
        page = page.child(note(notes.join(" · "), dark).w_full().wrap().pt(6.).pb(10.));
    }
    page
}

fn numbers(mut page: El, a: &Answer, group: Option<&Matchup>, s: &State, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(header("The numbers", dark));
    if group.is_none() {
        page = page.child(
            label(&a.question.title, 16., 620., c.text_strong)
                .w_full()
                .wrap()
                .pt(5.),
        );
    }
    if a.question.compare.by == "judge" {
        let mut table = Table::new(
            s,
            w,
            135.,
            "Judge",
            columns(&[
                ("Votes", "Observed votes"),
                ("Key", "Key accuracy"),
                ("MAE", "Mean absolute error"),
                ("Drift", "Repeat drift"),
                ("Cost", "Per vote"),
                ("Time", "Elapsed"),
            ]),
            dark,
        );
        for g in &a.comparisons {
            for e in [&g.candidate, &g.base] {
                let m = &e.observed;
                if m.n == 0 {
                    continue;
                }
                let j = m.judge_metrics.as_ref();
                table.model(
                    Tag::new(&g.decision.group, &e.effort, &e.model),
                    vec![
                        m.n.to_string(),
                        pct(j.and_then(|x| x.classification)),
                        decimal(j.and_then(|x| x.consensus_mae)),
                        decimal(j.and_then(|x| x.repeat_drift)),
                        crate::questions::price(m.cost, m.partial),
                        m.wall_ms
                            .map_or("—".into(), |v| format!("{:.1}s", v / 1000.)),
                    ],
                );
            }
        }
        page = page
            .child(table.view("judge-numbers"))
            .child(prose(&a.headline, dark));
        for text in a.cost_notes.items.iter().filter_map(|n| n.as_deref()) {
            page = page.child(prose(text, dark));
        }
        return page;
    }
    let mut setups = vec![];
    let mut headers = vec![];
    if let Some(g) = group {
        for x in [&g.arm, &g.against] {
            let name = format!("{} · {}", x.identity.display_name, x.identity.effort);
            let id = if a.question.compare.by == "skill" {
                format!("{} · {name}", x.label)
            } else {
                name
            };
            headers.push(Header::model(
                x.identity.tag(),
                if a.question.compare.by == "skill" {
                    &x.label
                } else {
                    ""
                },
                80.,
            ));
            setups.push((id, &x.measure_rows));
        }
        let n = g.pairs.len();
        let mut tail = row().gap(4.).center_y();
        if n <= 12 {
            for _ in 0..n {
                tail = tail.child(el().w(7.).h(7.).radius(4.).fill(c.text_base));
            }
        }
        page = page.child(
            line()
                .py(15.)
                .child(label("Paired averages", 16., 620., c.text_strong))
                .child(tail.child(note(format!("{n} pairs"), dark))),
        );
    } else {
        for arm in &a.arms {
            if let Some(rows) = &arm.measure_rows {
                let name = match arm.models.as_slice() {
                    [m] if a.arms.len() == 1 => &m.display_name,
                    _ => &arm.display_name,
                };
                headers.push(match arm.models.as_slice() {
                    [m] => Header::model(
                        Tag::display(&m.display_name, &m.model),
                        if arm.display_name == m.display_name {
                            ""
                        } else {
                            &arm.display_name
                        },
                        80.,
                    ),
                    _ => Header::new(name, name),
                });
                setups.push((name.clone(), rows));
            }
        }
    }
    let Some((_, rows)) = setups.first() else {
        return page.child(prose("No observations yet.", dark));
    };
    let mut table = Table::new(s, w, 128., "Per review", headers, dark);

    for (i, m) in rows.iter().enumerate() {
        let same = setups.iter().all(|x| x.1[i].n == m.n);
        let unit = match m.unit.as_str() {
            "USD" => cost_label(setups.iter().filter_map(|x| x.1[i].billing)).to_string(),
            "characters" => "Characters".into(),
            "ms" => "Seconds".into(),
            _ if same => format!("{} {}", m.n, m.denominator),
            _ => "Samples differ".into(),
        };
        let left = col()
            .h(54.)
            .pt(7.)
            .child(label(&m.label, 14., 540., c.text_strong).w_full())
            .child(note(unit, dark).w(127.).truncate_fade());
        table.custom(left, 54., |k, width, _| {
            let v = &setups[k].1[i];
            let value = label(
                v.text(),
                14.,
                if matches!(m.unit.as_str(), "USD" | "ms") {
                    630.
                } else {
                    490.
                },
                c.text_strong,
            )
            .w(width)
            .align(Align::Center);
            if matches!(m.unit.as_str(), "USD" | "ms") {
                col()
                    .w(width)
                    .center()
                    .child(value)
                    .child(note(format!("n = {}", v.n), dark))
            } else {
                value
            }
        });
    }
    page = page.child(table.view("numbers"));
    let mut notes = vec![];
    if setups
        .iter()
        .any(|x| x.1.iter().any(|m| m.unavailable.is_some()))
    {
        notes.push("— unavailable");
    }
    if setups
        .iter()
        .any(|x| x.1.iter().any(|m| m.partial && m.value.is_some()))
    {
        notes.push("* partial estimate");
    }
    if !notes.is_empty() {
        page = page.child(note(notes.join(" · "), dark).py(12.));
    }
    page = page
        .child(
            toggle("Definitions and sample sizes", s.info, dark)
                .on_press(|s: &mut State| s.info = !s.info),
        )
        .child(rule(dark));
    if s.info {
        for (i, m) in rows.iter().enumerate() {
            page = page
                .child(heading(&m.label, dark))
                .child(prose(&m.definition, dark));
            for (name, items) in &setups {
                let v = &items[i];
                let sample = v
                    .unavailable
                    .clone()
                    .unwrap_or_else(|| format!("{} {}", v.n, v.denominator));
                let basis = v.billing.map_or(String::new(), |b| {
                    format!(" · {}", cost_label([b].into_iter()))
                });
                page = page.child(prose(&format!("{name}: {sample}{basis}"), dark));
            }
        }
        for text in a.cost_notes.items.iter().filter_map(|n| n.as_deref()) {
            page = page.child(prose(text, dark));
        }
    }
    page
}

impl Scorer {
    fn tag(&self) -> Tag {
        self.identity
            .as_ref()
            .map_or_else(|| Tag::display(&self.display_name, ""), Model::tag)
    }
}
pub fn ordinary(mut page: El, a: &Answer, section: &str, s: &State, w: f32, dark: bool) -> El {
    if section == "numbers" {
        return numbers(page, a, None, s, w, dark);
    }
    page = page.child(header(&a.question.title, dark));
    let judges = a.by_judge.as_deref().unwrap_or_default();
    if let Some(id) = section.strip_prefix("judges/") {
        let Some(j) = judges.iter().find(|j| j.id == id) else {
            return page.child(prose("Judge unavailable", dark));
        };
        page = page.child(j.tag().button(dark));
        if j.grades.is_empty() {
            return page.child(prose("No eligible grades yet.", dark));
        }
        for grade in &j.grades {
            page = page
                .child(heading(&crate::evals::case_name(&grade.case_id), dark))
                .child(
                    line()
                        .child(Tag::display(&grade.model, "").button(dark))
                        .child(note(format!("Score {:.2}", grade.score), dark)),
                );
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
            j.tag(),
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

fn vote(
    mut page: El,
    g: &Matchup,
    p: &Pair,
    v: &Vote,
    judge: &Ballot,
    caption: &str,
    s: &State,
    dark: bool,
) -> El {
    let id = v.vote_id.clone();
    let open = s.disclosure.vote.as_ref() == Some(&id);
    let pick = format!(
        "{caption} · {} → {}",
        judge.identity.tag().full(),
        g.name(&v.preferred)
    );
    let mut body = row()
        .w_full()
        .center_y()
        .gap(6.)
        .child(choice(&v.preferred, dark));
    let mut action = row()
        .role("button")
        .focusable(true)
        .expanded(open)
        .label(pick)
        .center_y()
        .min_h(44.)
        .grow(1.)
        .shrink()
        .gap(6.)
        .on_press(move |s: &mut State| {
            s.disclosure.vote = (!open).then(|| id.clone());
            s.disclosure.reason = None;
        });
    action = action.child(
        label(caption, 14., 550., oc::kit(dark).c.text_strong)
            .grow(1.)
            .shrink()
            .wrap_anywhere(),
    );
    if let Some(tag) = g.side_tag(&v.preferred) {
        body = body.child(tag.button(dark).max_w(170.));
    } else {
        action = action.child(note(g.name(&v.preferred), dark).shrink().wrap_anywhere());
    }
    page = page.child(body.child(action.child(crate::questions::chevron(open, dark))));
    if !open {
        return page.child(rule(dark));
    }
    page = page.child(heading("What’s different", dark));
    let mut mapping = row().w_full().flex_wrap().gap(8.).py(6.);
    for (letter, trial) in [("A", &v.unblind.a), ("B", &v.unblind.b)] {
        let key = if trial == &p.left {
            "arm"
        } else if trial == &p.right {
            "against"
        } else {
            "unknown"
        };
        mapping = mapping.child(
            row()
                .center_y()
                .gap(4.)
                .shrink()
                .child(note(letter, dark))
                .child(g.side_label(key, dark)),
        );
    }
    page = page.child(mapping);
    let mut votes = g.pairs.iter().flat_map(|p| &p.votes);
    // Older data has no versions at all, which says nothing about one vote.
    if v.version.is_none()
        && crate::identity::unversioned(judge.identity.model.as_deref().unwrap_or_default())
        && votes.any(|v| v.version.is_some())
    {
        page = page.child(note("Judge version not recorded", dark));
    }
    for d in &v.differences {
        let mut tags = row()
            .center_y()
            .flex_wrap()
            .gap(5.)
            .pt(10.)
            .child(g.side_label(&d.side, dark))
            .child(chip(&title(&d.importance), dark));
        if d.false_alarm {
            tags = tags.child(badge("wrong", "False alarm", dark));
        }
        page = page.child(tags).child(prose(&d.text, dark));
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
    let c = &oc::kit(dark).c;
    let root = format!("matchup/{}/{id}", a.question.id);
    if section == "numbers" {
        return numbers(page, a, Some(g), s, w, dark);
    }
    let mode = a.question.compare.by.as_str();
    let votes = format!("{} votes", g.total);
    if section == "judges" {
        let stacked = g
            .by_judge
            .iter()
            .any(|j| j.choices.len() > 4 || j.identity.tag().width() > w - 135.);
        page = page
            .child(header("How each judge voted", dark))
            .child(g.sides(mode, dark))
            .child(section_row(
                &votes,
                &format!("{} pairs", g.pairs.len()),
                dark,
            ))
            .child(g.split(mode, w, dark))
            .child(
                line()
                    .pt(24.)
                    .pb(12.)
                    .child(note(if stacked { "Judge · votes" } else { "Judge" }, dark).grow(1.))
                    .child(
                        note(if stacked { "" } else { "Votes" }, dark).w(if w < 320. {
                            66.
                        } else {
                            85.
                        }),
                    )
                    .child(note("Agree", dark).w(if w < 320. { 56. } else { 65. })),
            )
            .child(rule(dark));
        for j in &g.by_judge {
            let agreement = if j.comparable == 0 {
                "—".into()
            } else {
                format!("{} / {}", j.agreements, j.comparable)
            };
            let mut body = line().gap(3.).child(
                row()
                    .grow(1.)
                    .shrink()
                    .child(j.identity.tag().mark(dark).shrink()),
            );
            if !stacked {
                body = body.child(
                    marks(j.choices.iter().map(String::as_str), dark).w(if w < 320. {
                        64.
                    } else {
                        82.
                    }),
                );
            }
            body = body
                .child(label(&agreement, 14., 530., c.text_strong).w(if w < 320. {
                    39.
                } else {
                    46.
                }))
                .child(arrow(dark));
            let mut item = link(
                &format!(
                    "{} · {} · agree {agreement}",
                    j.display_name,
                    j.choices
                        .iter()
                        .map(|k| g.name(k))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
                format!("{root}/judges/{}", j.id),
            )
            .py(15.)
            .child(body);
            if stacked {
                item = item.child(
                    marks(j.choices.iter().map(String::as_str), dark)
                        .w_full()
                        .pt(7.),
                );
            }
            page = page.child(item).child(rule(dark));
        }
        if g.by_judge.is_empty() {
            return page.child(prose("No votes yet", dark));
        }
        page = page
            .child(g.key(dark))
            .child(
                legend(
                    g.by_judge
                        .iter()
                        .map(|j| &j.identity)
                        .chain([&g.arm.identity, &g.against.identity]),
                    dark,
                )
                .pb(10.),
            )
            .child(
                toggle("How agreement works", s.info, dark)
                    .on_press(|s: &mut State| s.info = !s.info),
            )
            .child(rule(dark));
        if s.info {
            page=page.child(prose("Matches the majority of other judges on the same pair and draw. Ties count as a choice. Votes without a majority are excluded.",dark));
        }
        return page;
    }
    page = page.child(g.sides(mode, dark).pt(12.));
    if let Some(id) = section.strip_prefix("judges/") {
        let Some(j) = g.by_judge.iter().find(|j| j.id == id) else {
            return page.child(prose("Judge unavailable", dark));
        };
        page = page.child(j.identity.tag().button(dark));
        for p in &g.pairs {
            for v in p.votes.iter().filter(|v| j.vote_ids.contains(&v.vote_id)) {
                page = vote(
                    page,
                    g,
                    p,
                    v,
                    j,
                    &crate::evals::case_name(&p.case_id),
                    s,
                    dark,
                );
            }
        }
        return page;
    }
    page = page
        .child(score(&g.verdict, g.confidence.value, dark).py(10.))
        .child(rule(dark))
        .child(section_row(&votes, &g.coverage(), dark))
        .child(g.split(mode, w, dark))
        .child(g.prices(dark).pt(9.))
        .child(note(g.billing(), dark).py(16.));
    if mode == "model" {
        page = page.child(legend([&g.arm.identity, &g.against.identity].into_iter(), dark).pb(10.));
    }
    if g.partial_pairs {
        page = page.child(prose("Votes include incomplete pairs.", dark));
    }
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
    let each = g
        .pairs
        .first()
        .filter(|p| g.pairs.iter().all(|x| x.votes.len() == p.votes.len()))
        .map_or(String::new(), |p| format!("{} votes each", p.votes.len()));
    page = paths(page, &root, true, dark)
        .child(rule(dark))
        .child(section_row("Review pairs", &each, dark));
    for p in &g.pairs {
        page = pair_row(page, a, g, p, "", s, dark);
    }
    page.child(g.key(dark))
}

fn pair_row(
    mut page: El,
    a: &Answer,
    g: &Matchup,
    p: &Pair,
    prefix: &str,
    s: &State,
    dark: bool,
) -> El {
    let c = &oc::kit(dark).c;

    let id = format!("{}:{}", g.id, p.left);
    let open = s.disclosure.pair.as_ref() == Some(&id);
    let name = format!(
        "{prefix}{}{}",
        crate::evals::case_name(&p.case_id),
        if p.complete { "" } else { " · partial" }
    );
    let votes = marks(p.votes.iter().map(|v| v.preferred.as_str()), dark);
    let mut body = line().gap(6.).child(
        label(&name, 13.5, 540., c.text_strong)
            .grow(1.)
            .shrink()
            .wrap(),
    );
    if p.votes.len() <= 6 {
        body = body.child(votes);
    }
    body = body.child(crate::questions::chevron(open, dark));
    let mut item = col().w_full().gap(7.).py(14.).child(body);
    if p.votes.len() > 6 {
        item = item.child(marks(p.votes.iter().map(|v| v.preferred.as_str()), dark).w_full());
    }
    page = page
        .child(
            col()
                .role("button")
                .focusable(true)
                .label(format!("{name} · {} votes · {}", p.votes.len(), g.title))
                .min_h(48.)
                .expanded(open)
                .w_full()
                .child(item)
                .on_press(move |s: &mut State| {
                    s.disclosure.assessment = None;
                    s.disclosure.flag = None;
                    s.disclosure.pair = (!open).then(|| id.clone());
                    s.disclosure.vote = None;
                    s.disclosure.reason = None;
                }),
        )
        .child(rule(dark));
    if open {
        page = review_links(page, g, p, dark);
        for v in &p.votes {
            if let Some(j) = g.by_judge.iter().find(|j| j.vote_ids.contains(&v.vote_id)) {
                page = page.child(j.identity.tag().button(dark));
                page = vote(page, g, p, v, j, "Vote", s, dark);
            }
        }
        page = page.child(crate::evals::entry(
            "Case and source runs",
            format!("evidence/{}/{}", a.question.id, p.case_id),
            "",
            "",
            dark,
        ));
    }
    page
}

fn review_links(mut page: El, g: &Matchup, p: &Pair, dark: bool) -> El {
    for (side, key) in [(&g.arm, &p.left), (&g.against, &p.right)] {
        let label = format!("Read review · {}", side.label);
        let mut row = line().gap(6.);
        let caption = if let Some(tag) = g.side_tag(if key == &p.left { "arm" } else { "against" })
        {
            row = row.child(tag.button(dark).w(tag.width()));
            "Read review"
        } else {
            &label
        };
        page = page
            .child(
                row.child(
                    link(
                        &format!("{label} · {}", crate::evals::case_name(&p.case_id)),
                        format!("review/{key}"),
                    )
                    .w(0.)
                    .grow(1.)
                    .child(
                        line()
                            .h(44.)
                            .child(note(caption, dark).shrink().wrap_anywhere())
                            .child(arrow(dark)),
                    ),
                ),
            )
            .child(rule(dark));
    }

    page
}
