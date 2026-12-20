use crate::{
    State,
    api::{Answer, Status},
    button, label,
    questions::{heading, status},
    rule,
    session::model_name,
    table::{Header, Table, compact},
};
use rune::{El, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Default)]
pub struct Disclosure {
    history: bool,
    matchup: Option<String>,
    pair: Option<String>,
}

#[derive(Deserialize)]
pub struct Quality {
    winner: Option<String>,
    groups: Vec<Matchup>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Matchup {
    id: String,
    arm_key: String,
    against_key: String,
    model: Option<String>,
    rating: ResultRating,
    winner: Option<String>,
    arm: Side,
    against: Side,
    total: usize,
    none: usize,
    pairs: Vec<Pair>,
}
#[derive(Deserialize)]
struct ResultRating {
    result: Status,
    confidence: crate::api::Rating,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Side {
    share: Option<f64>,
    interval95: Option<[f64; 2]>,
    differences: Counts,
    serious_false_alarms: usize,
}
#[derive(Deserialize)]
struct Counts {
    meaningful: usize,
    critical: usize,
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
    judge: Judge,
    preferred: Preferred,
    unblind: Map,
    reasons: String,
    whats_different: String,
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
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Preferred {
    Arm,
    Against,
    None,
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    version: usize,
    group: String,
    owner_decision: Choice,
}
#[derive(Deserialize)]
struct Choice {
    setting: Setting,
    choice: String,
    note: String,
    at: String,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Setting {
    Personal,
    Work,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize)]
pub struct Previous {
    version: usize,
    rule: String,
    at: String,
    status: Status,
    criteria: Vec<PriorCriterion>,
}
#[derive(Deserialize)]
struct PriorCriterion {
    text: String,
    result: Status,
    detail: Option<String>,
}

fn arm<'a>(a: &'a Answer, key: &'a str) -> &'a str {
    if a.question.compare.by == "skill" {
        match key {
            "none" => return "No skill",
            "new" => return "New skill",
            _ => {}
        }
    }
    a.arms
        .iter()
        .find(|x| x.key == key)
        .map_or(key, |x| &x.display_name)
}
fn model(a: &Answer, id: &str) -> String {
    a.arms
        .iter()
        .flat_map(|arm| &arm.models)
        .find(|m| m.model == id)
        .map_or_else(|| model_name(id), |m| m.display_name.clone())
}
fn prose(text: &str, dark: bool) -> El {
    label(text, 14., 450., oc::kit(dark).c.text_base)
        .w_full()
        .wrap_anywhere()
        .py(4.)
}
fn toggle(text: &str, open: bool, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    button(text).expanded(open).w_full().child(
        row()
            .w_full()
            .center_y()
            .gap(6.)
            .child(
                label(text, 14., 550., c.text_strong)
                    .grow(1.)
                    .shrink()
                    .truncate_fade(),
            )
            .child(label(if open { "−" } else { "+" }, 18., 500., c.text_base)),
    )
}
impl Decision {
    fn label(&self, a: &Answer) -> String {
        let choice = arm(a, &self.owner_decision.choice);
        if self.group == "overall" {
            return choice.to_owned();
        }
        let group = a
            .quality
            .as_ref()
            .and_then(|q| q.groups.iter().find(|g| g.id == self.group))
            .and_then(|g| g.model.as_deref())
            .map(|m| {
                if m.contains('#') {
                    compact(&model(a, m))
                } else {
                    model(a, &format!("{m}#{choice}"))
                }
            });
        match group {
            Some(name) if a.question.compare.by == "skill" => format!("{name} · {choice}"),
            Some(name) => name,
            None => format!(
                "{} · {choice}",
                a.decisions
                    .iter()
                    .find(|d| d.criterion_id == self.group)
                    .map_or_else(|| crate::title(&self.group), |d| d.group.clone())
            ),
        }
    }
}
pub fn owner(mut page: El, a: &Answer, s: &State, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(label("Owner decisions", 16., 620., c.text_strong).pb(5.));
    for (setting, name) in [(Setting::Personal, "Personal"), (Setting::Work, "Work")] {
        let choices = a
            .owner_decisions
            .iter()
            .filter(|d| d.owner_decision.setting == setting)
            .map(|d| d.label(a))
            .collect::<Vec<_>>()
            .join(", ");
        page = page.child(
            row()
                .w_full()
                .py(3.)
                .child(label(name, 14., 450., c.text_base).w(84.))
                .child(
                    label(
                        if choices.is_empty() {
                            "Not recorded".into()
                        } else {
                            choices
                        },
                        14.,
                        550.,
                        c.text_strong,
                    )
                    .grow(1.)
                    .shrink()
                    .wrap_anywhere(),
                ),
        );
    }
    let open = s.disclosure.history;
    page = page
        .child(
            toggle(
                &format!("Rules & history · v{}", a.question.rule_version),
                open,
                dark,
            )
            .on_press(|s: &mut State| s.disclosure.history = !s.disclosure.history),
        )
        .child(rule(dark));
    if open {
        page = page.child(prose(&a.question.decision, dark));
        for d in a.decision_history.iter().rev() {
            let choice = &d.owner_decision;
            let setting = match choice.setting {
                Setting::Personal => "Personal",
                Setting::Work => "Work",
                Setting::Unknown => "Unknown",
            };
            page = page
                .child(rule(dark))
                .child(prose(
                    &format!(
                        "{} · v{} · {setting} · {}",
                        date(&choice.at),
                        d.version,
                        d.label(a)
                    ),
                    dark,
                ))
                .child(prose(&choice.note, dark));
        }
        for prior in &a.rule_history {
            page = page
                .child(rule(dark))
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .py(8.)
                        .child(
                            label(
                                format!("{} · v{}", date(&prior.at), prior.version),
                                14.,
                                600.,
                                c.text_strong,
                            )
                            .grow(1.),
                        )
                        .child(status(prior.status, dark, None)),
                )
                .child(prose(&prior.rule, dark));
            for k in &prior.criteria {
                page = page
                    .child(row().pt(8.).child(status(k.result, dark, None)))
                    .child(prose(&k.text, dark));
                if let Some(text) = &k.detail {
                    page = page.child(prose(text, dark));
                }
            }
        }
    }
    page
}
fn date(at: &str) -> &str {
    at.split('T').next().unwrap_or(at)
}
impl Quality {
    pub fn view(&self, mut page: El, a: &Answer, s: &State, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        page = page.child(heading("Quality · blind preference", dark));
        if a.question.compare.by == "model" {
            let result = self
                .winner
                .as_deref()
                .map_or("No clear winner", |k| arm(a, k));
            page = page.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(6.)
                    .child(status(a.status, dark, None))
                    .child(
                        label(result, 14., 600., c.text_strong)
                            .grow(1.)
                            .shrink()
                            .wrap(),
                    ),
            );
        }
        for g in &self.groups {
            let names = [arm(a, &g.arm_key), arm(a, &g.against_key)];
            let model_prefix = g
                .model
                .as_deref()
                .filter(|_| a.question.compare.by == "skill")
                .map(|id| format!("{} · ", compact(&model(a, id))))
                .unwrap_or_default();
            let result = match g.winner.as_deref() {
                _ if g.rating.result == Status::Unknown => "Unknown result".into(),
                Some(k) => format!(
                    "{} {}",
                    if !matches!(g.rating.result, Status::Met | Status::NotMet) {
                        "Favors"
                    } else {
                        "Winner:"
                    },
                    compact(arm(a, k))
                ),
                None if g.rating.result == Status::Insufficient => "Pending".into(),
                None => "No clear winner".into(),
            };
            page = page.child(
                row()
                    .w_full()
                    .gap(4.)
                    .center_y()
                    .pt(12.)
                    .child(
                        label(format!("{model_prefix}{result}"), 15., 600., c.text_strong)
                            .grow(1.)
                            .shrink()
                            .wrap(),
                    )
                    .child(label(
                        format!("{:.0}/100", g.rating.confidence.value),
                        13.,
                        500.,
                        c.text_base,
                    )),
            );
            page = page.child(g.table(s, w, names, dark));
            let open = s.disclosure.matchup.as_ref() == Some(&g.id);
            if g.pairs.is_empty() {
                page = page.child(prose("No pairs yet", dark));
                continue;
            }
            let key = g.id.clone();
            let text = format!(
                "{} pairs · {} votes · {} no preference",
                g.pairs.len(),
                g.total,
                g.none
            );
            page = page.child(toggle(&text, open, dark).on_press(move |s: &mut State| {
                s.disclosure.matchup = (!open).then(|| key.clone());
                s.disclosure.pair = None;
            }));
            if open {
                for (i, p) in g.pairs.iter().enumerate() {
                    let key = format!("{}:{}", p.left, p.right);
                    let show = s.disclosure.pair.as_ref() == Some(&key);
                    let text = format!(
                        "{} · {} · {}",
                        i + 1,
                        crate::evals::case_name(&p.case_id),
                        if p.complete {
                            format!("{} votes", p.votes.len())
                        } else {
                            "Incomplete".into()
                        }
                    );
                    page = page
                        .child(rule(dark))
                        .child(toggle(&text, show, dark).on_press(move |s: &mut State| {
                            s.disclosure.pair = (!show).then(|| key.clone())
                        }));
                    if show {
                        page = p.evidence(page, a, names, dark);
                    }
                }
            }
            page = page.child(rule(dark));
        }
        page
    }
}

impl Pair {
    fn evidence(&self, mut page: El, a: &Answer, names: [&str; 2], dark: bool) -> El {
        let c = &oc::kit(dark).c;
        if self.votes.is_empty() {
            return page.child(prose("No votes yet", dark));
        }
        for v in &self.votes {
            let preferred = match v.preferred {
                Preferred::Arm => names[0],
                Preferred::Against => names[1],
                Preferred::None => "No preference",
                Preferred::Unknown => "Unknown",
            };
            let unblind = |id: &str| {
                if id == self.left {
                    names[0]
                } else if id == self.right {
                    names[1]
                } else {
                    "Unknown"
                }
            };
            page = page
                .child(
                    label(
                        format!("{} → {}", model(a, &v.judge.model), preferred),
                        15.,
                        600.,
                        c.text_strong,
                    )
                    .w_full()
                    .wrap_anywhere()
                    .pt(14.),
                )
                .child(prose(
                    &format!(
                        "A: {} · B: {}",
                        unblind(&v.unblind.a),
                        unblind(&v.unblind.b)
                    ),
                    dark,
                ))
                .child(label("What’s different", 14., 600., c.text_strong).pt(8.))
                .child(prose(&v.whats_different, dark));
            if v.reasons != v.whats_different {
                page = page
                    .child(label("Why", 14., 600., c.text_strong).pt(8.))
                    .child(prose(&v.reasons, dark));
            }
        }
        page
    }
}

impl Matchup {
    fn table(&self, s: &State, w: f32, names: [&str; 2], dark: bool) -> El {
        let mut table = Table::new(
            s,
            w,
            111.,
            "",
            names.map(|name| Header::new(compact(name), name)).into(),
            dark,
        );
        let sides = [&self.arm, &self.against];
        table.line(
            "Preference",
            sides
                .map(|v| v.share.map_or("—".into(), |x| format!("{:.0}%", 100. * x)))
                .into(),
            true,
        );
        table.line(
            "95% range",
            sides
                .map(|v| {
                    v.interval95.map_or("—".into(), |[l, h]| {
                        format!("{:.0}–{:.0}%", 100. * l, 100. * h)
                    })
                })
                .into(),
            false,
        );
        table.line(
            "Meaningful",
            sides.map(|v| v.differences.meaningful.to_string()).into(),
            false,
        );
        table.line(
            "Critical",
            sides.map(|v| v.differences.critical.to_string()).into(),
            false,
        );
        table.named(
            "False alarms",
            "Meaningful or critical false alarms".into(),
            sides.map(|v| v.serious_false_alarms.to_string()).into(),
        );
        table.view(&format!("quality-{}", self.id))
    }
}
