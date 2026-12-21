use super::*;
mod diagnostic;
pub use diagnostic::Diagnostic;
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub struct Assessments {
    #[serde(flatten)]
    counts: Counts,
    judges: Vec<Judge>,
    scores: Vec<Score>,
    rankings: Vec<Ranking>,
}

#[derive(Deserialize)]
struct Counts {
    total: usize,
    score: Summary,
    listwise: Option<Summary>,
}

#[derive(Deserialize)]
struct Summary {
    matched: usize,
    agreed: usize,
    ties: usize,
    unavailable: BTreeMap<String, usize>,
}

#[derive(Deserialize)]
struct Judge {
    identity: Model,
    #[serde(flatten)]
    counts: Counts,
    relations: Vec<Relation>,
}

#[derive(Deserialize)]
struct Relation {
    group: usize,
    pair: usize,
    vote: usize,
    draw: usize,
    score: Comparison,
    listwise: Option<Comparison>,
}

#[derive(Deserialize)]
struct Comparison {
    status: String,
    choice: Option<String>,
    agrees: Option<bool>,
    arm: Option<usize>,
    against: Option<usize>,
    ranking: Option<usize>,
}

#[derive(Deserialize)]
struct Score {
    value: f64,
    reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ranking {
    tiers: Vec<Vec<Member>>,
    reason: String,
    wall_ms: Option<f64>,
    cost_usd: Option<f64>,
    partial: bool,
}

#[derive(Deserialize)]
struct Member {
    label: String,
    group: usize,
    pair: usize,
    side: String,
}

fn reason(status: &str) -> String {
    match status {
        "incomplete" => "Incomplete trio".into(),
        "corrupt" => "Unreadable record".into(),
        "missing" => "Missing".into(),
        "process_mismatch" => "Not comparable".into(),
        _ => crate::id_name(status),
    }
}

impl Summary {
    fn values(&self, total: usize) -> [String; 3] {
        let matched = self.matched;
        if matched == 0 {
            return [format!("0/{total}"), "—".into(), "—".into()];
        }
        [
            format!("{matched}/{total}"),
            format!("{}/{matched}", self.agreed),
            self.ties.to_string(),
        ]
    }
}

impl Counts {
    fn view(&self, mut page: El, dark: bool) -> El {
        let values = |name: &str, items: [String; 3]| {
            let mut r = line().py(4.).child(note(name, dark).grow(1.));
            for (item, width) in items.into_iter().zip([82., 74., 44.]) {
                r = r.child(row().w(width).center().child(note(item, dark)));
            }
            r
        };
        page = page.child(values(
            "Method",
            ["Matched".into(), "Agree".into(), "Ties".into()],
        ));
        for (name, counts) in [
            ("Scores", Some(&self.score)),
            ("Ranking", self.listwise.as_ref()),
        ] {
            let Some(c) = counts else {
                continue;
            };
            page = page.child(values(name, c.values(self.total)));
            if !c.unavailable.is_empty() {
                let gaps = c
                    .unavailable
                    .iter()
                    .map(|(key, n)| {
                        let unit = if *n == 1 {
                            "pair comparison"
                        } else {
                            "pair comparisons"
                        };
                        format!("{}: {n} {unit}", reason(key))
                    })
                    .collect::<Vec<_>>()
                    .join(" · ");
                page = page.child(note(gaps, dark).w_full().wrap().pb(5.));
            }
        }
        page
    }
}

impl Comparison {
    fn ranking_detail(
        &self,
        page: El,
        q: &Quality,
        rankings: &[Ranking],
        reference: &str,
        dark: bool,
    ) -> El {
        let page = page.child(section_row("Ranking", &self.detail(reference), dark));
        match self.ranking.and_then(|i| rankings.get(i)) {
            Some(ranking) => ranking.view(page, q, dark),
            None => page,
        }
    }

    fn result(&self) -> &str {
        match self.choice.as_deref() {
            Some(key @ ("arm" | "against" | "none")) if self.status == "completed" => key,
            _ => "unavailable",
        }
    }
    fn detail(&self, reference: &str) -> String {
        match self.agrees {
            Some(true) => format!("Agrees with {reference}"),
            Some(false) => format!("Differs from {reference}"),
            None => reason(&self.status),
        }
    }
}

impl Assessments {
    pub fn support(mut page: El, q: &Quality, a: &Answer, s: &State, dark: bool) -> El {
        if a.assessments.is_none() && a.diagnostic.is_none() {
            return page;
        }
        let open = s.disclosure.support;
        page = page.child(
            toggle("Supporting assessments", open, dark)
                .on_press(move |s: &mut State| s.disclosure.support = !open),
        );
        if !open {
            return page;
        }
        if let Some(snapshot) = &a.diagnostic {
            page = snapshot.view(page, q, s, dark);
        }
        let Some(support) = &a.assessments else {
            return page;
        };
        if a.diagnostic.is_some() {
            page = page
                .child(heading("Official pair votes", dark))
                .child(prose(
                    "Only pair votes count. Scores and rankings are for comparison.",
                    dark,
                ));
        } else {
            page = page.child(prose(
                "The pairwise rule decides. Same reviews, judge and draw.",
                dark,
            ));
        }
        support.view(page, q, &a.question.id, s, dark)
    }
    fn view(&self, mut page: El, q: &Quality, question: &str, s: &State, dark: bool) -> El {
        page = self.counts.view(page, dark);
        if !self.rankings.is_empty() {
            let n = self.rankings.len();
            let msg = if n == 1 {
                "1 ranking".into()
            } else {
                format!("{n} rankings")
            };
            page = page.child(
                note(
                    format!("{msg} · Three pair comparisons per ranking, no extra cases."),
                    dark,
                )
                .w_full()
                .wrap()
                .py(6.),
            );
        }
        for judge in &self.judges {
            page = page.child(
                line()
                    .pt(9.)
                    .child(judge.identity.tag().button(dark))
                    .child(note(format!("Pair votes: {}", judge.counts.total), dark)),
            );
            if self.judges.len() > 1 {
                page = judge.counts.view(page, dark);
            }
            for r in &judge.relations {
                let Some(g) = q.groups.get(r.group) else {
                    continue;
                };
                let Some(p) = g.pairs.get(r.pair) else {
                    continue;
                };
                let Some(v) = p.votes.get(r.vote) else {
                    continue;
                };
                let selected = s.disclosure.assessment.as_ref() == Some(&v.vote_id);
                page = page.child(r.button(g, p, v, &judge.identity, selected, dark));
                if selected {
                    if let Some(j) = g.by_judge.iter().find(|j| j.vote_ids.contains(&v.vote_id)) {
                        page = vote(page, g, p, v, j, "Pair vote", s, dark);
                    }
                    page = page.child(section_row("Scores", &r.score.detail("vote"), dark));
                    if r.score.status == "process_mismatch" {
                        page = page.child(prose(
                            "The scores and pair vote used different process references.",
                            dark,
                        ));
                    }
                    for (side, index, key) in [
                        (&g.arm, r.score.arm, &p.left),
                        (&g.against, r.score.against, &p.right),
                    ] {
                        let score = index.and_then(|i| self.scores.get(i));
                        let text =
                            score.map_or_else(|| "No score".into(), |x| format!("{}/10", x.value));
                        page = page.child(review(side, key, &p.case_id, &text, dark));
                        if let Some(score) = score {
                            page = page.child(prose(&score.reason, dark));
                        }
                    }
                    if let Some(c) = &r.listwise {
                        page = c.ranking_detail(page, q, &self.rankings, "vote", dark);
                    }
                    page = page.child(crate::evals::entry(
                        "Case and source runs",
                        format!("evidence/{}/{}", question, p.case_id),
                        "",
                        "",
                        dark,
                    ));
                }
                page = page.child(rule(dark));
            }
        }
        page
    }
}

impl Relation {
    fn button(&self, g: &Matchup, p: &Pair, v: &Vote, judge: &Model, open: bool, dark: bool) -> El {
        let id = v.vote_id.clone();
        comparison_button(
            g,
            p,
            judge,
            self.draw,
            &[
                ("Vote", Some(v.preferred.as_str())),
                ("Scores", Some(self.score.result())),
                ("Ranking", self.listwise.as_ref().map(Comparison::result)),
            ],
            open,
            dark,
        )
        .on_press(move |s: &mut State| {
            s.disclosure.flag = None;
            s.disclosure.pair = None;
            s.disclosure.assessment = (!open).then(|| id.clone());
            s.disclosure.vote = None;
            s.disclosure.reason = None;
        })
    }
}

fn comparison_button(
    g: &Matchup,
    p: &Pair,
    judge: &Model,
    draw: usize,
    choices: &[(&str, Option<&str>)],
    open: bool,
    dark: bool,
) -> El {
    let mut names = row().center_y().gap(6.).w_full();
    for (key, side) in [("arm", &g.arm), ("against", &g.against)] {
        names = names.child(choice(key, dark)).child(
            if g.side_tag(key).is_some() || side.label == side.identity.effort {
                side.identity.tag().mark(dark)
            } else {
                note(&side.label, dark).shrink().wrap_anywhere()
            },
        );
    }
    let mut caption = format!(
        "Compare {} · {} · draw {} · {}",
        g.title,
        crate::evals::case_name(&p.case_id),
        draw,
        judge.tag().full()
    );
    let mut methods = row().center_y().gap(6.).flex_wrap();
    for &(method, key) in choices {
        let Some(key) = key else {
            continue;
        };
        let text = if key == "unavailable" {
            "Unavailable".into()
        } else {
            g.name(key)
        };
        caption.push_str(&format!(" · {method}: {text}"));
        let mark = match key {
            "unavailable" => note("—", dark),
            "none" => note("Tie", dark),
            _ => choice(key, dark),
        };
        methods = methods.child(
            row()
                .gap(4.)
                .center_y()
                .child(note(method, dark))
                .child(mark)
                .pr(6.),
        );
    }
    col()
        .role("button")
        .focusable(true)
        .expanded(open)
        .label(caption)
        .w_full()
        .gap(6.)
        .py(10.)
        .child(
            line()
                .gap(6.)
                .child(
                    note(
                        format!("{} · Draw {}", crate::evals::case_name(&p.case_id), draw),
                        dark,
                    )
                    .shrink()
                    .wrap_anywhere(),
                )
                .child(crate::questions::chevron(open, dark)),
        )
        .child(names)
        .child(methods)
}

fn review(side: &Side, key: &str, case: &str, detail: &str, dark: bool) -> El {
    let name = format!(
        "Read review · {} · {} · {detail}",
        side.label,
        crate::evals::case_name(case)
    );
    let m = &side.identity;
    let mut identity = m.tag().mark(dark);
    if side.label != format!("{} · {}", m.display_name, m.effort) && side.label != m.effort {
        identity = col()
            .shrink()
            .gap(3.)
            .child(identity)
            .child(note(&side.label, dark).wrap_anywhere());
    }
    link(&name, format!("review/{key}")).child(
        line()
            .min_h(44.)
            .gap(6.)
            .child(identity)
            .child(note(detail, dark))
            .child(arrow(dark)),
    )
}

impl Ranking {
    fn view(&self, mut page: El, q: &Quality, dark: bool) -> El {
        for (i, tier) in self.tiers.iter().enumerate() {
            for member in tier {
                let Some(g) = q.groups.get(member.group) else {
                    continue;
                };
                let Some(p) = g.pairs.get(member.pair) else {
                    continue;
                };
                let (side, key) = match member.side.as_str() {
                    "arm" => (&g.arm, &p.left),
                    "against" => (&g.against, &p.right),
                    _ => continue,
                };
                let label = format!("Tier {} · {}", i + 1, member.label);
                page = page.child(review(side, key, &p.case_id, &label, dark));
            }
        }
        let time = self.wall_ms.map_or_else(
            || "Time unknown".into(),
            |ms| {
                if ms < 1000. {
                    format!("{ms} ms")
                } else {
                    format!("{:.1} s", ms / 1000.)
                }
            },
        );
        let price = match self.cost_usd {
            Some(value) => format!(
                "Est. {}{}",
                crate::questions::price(Some(value), false),
                if self.partial { " partial" } else { "" }
            ),
            None => "Price unknown".into(),
        };
        page.child(prose(&self.reason, dark)).child(
            note(format!("Ranking · {time} · {price}"), dark)
                .w_full()
                .wrap()
                .py(6.),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn matched_votes_are_the_agreement_denominator_and_missing_is_not_a_tie() {
        let counts: Counts = from_value(json!({
            "total":6,
            "score":{"matched":3,"agreed":0,"ties":1,"unavailable":{"missing":3}},
            "listwise":{"matched":0,"agreed":0,"ties":0,"unavailable":{"invalid":6}}
        }))
        .unwrap();
        assert_eq!(counts.score.values(counts.total), ["3/6", "0/3", "1"]);
        assert_eq!(
            counts.listwise.unwrap().values(counts.total),
            ["0/6", "—", "—"]
        );
    }

    #[test]
    fn a_single_score_is_inspectable_without_a_comparison() {
        let r: Relation = from_value(json!({"group":0,"pair":2,"vote":1,"draw":2,
            "score":{"arm":0,"status":"stale"}
        }))
        .unwrap();
        assert_eq!(r.score.arm, Some(0));
        assert_eq!(r.score.result(), "unavailable");
        assert_eq!(r.score.detail("vote"), "Stale");
        assert!(r.listwise.is_none());
    }

    #[test]
    fn a_shared_place_can_differ_from_a_pair_vote() {
        let c: Comparison = from_value(json!({
            "ranking":0,"status":"completed","choice":"none","agrees":false
        }))
        .unwrap();
        assert_eq!(c.result(), "none");
        assert_eq!(c.detail("vote"), "Differs from vote");
        assert_eq!(c.detail("pick"), "Differs from pick");
    }
}
