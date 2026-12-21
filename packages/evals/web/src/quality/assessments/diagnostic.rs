use super::*;

#[derive(Deserialize)]
pub struct Diagnostic(Snapshot);

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Snapshot {
    Unavailable,
    Ready {
        #[serde(rename = "asOf")]
        as_of: u64,
        #[serde(flatten)]
        counts: PairCounts,
        judges: Vec<SnapshotJudge>,
        rankings: Vec<Ranking>,
    },
}

#[derive(Deserialize)]
struct PairCounts {
    extra: usize,
    reused: usize,
    matched: usize,
    agreed: usize,
}

#[derive(Deserialize)]
struct SnapshotJudge {
    identity: Model,
    #[serde(flatten)]
    counts: PairCounts,
    relations: Vec<Preference>,
}

#[derive(Deserialize)]
struct Preference {
    group: usize,
    pair: usize,
    draw: usize,
    preferred: String,
    a: String,
    #[serde(flatten)]
    source: Source,
    listwise: Option<Comparison>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Source {
    Official {
        #[serde(rename = "officialVote")]
        vote: usize,
    },
    Extra {
        reason: String,
    },
}

impl PairCounts {
    fn agreement(&self) -> String {
        if self.matched == 0 {
            "No matched rankings".into()
        } else {
            format!("{}/{} pairs agree", self.agreed, self.matched)
        }
    }
    fn preferences(&self) -> String {
        let mut text = format!(
            "{} extra {}",
            self.extra,
            if self.extra == 1 {
                "preference"
            } else {
                "preferences"
            }
        );
        if self.reused > 0 {
            text.push_str(&format!(" · {} reused", self.reused));
        }
        text
    }
}

impl Diagnostic {
    pub fn view(&self, mut page: El, q: &Quality, s: &State, dark: bool) -> El {
        let Snapshot::Ready {
            as_of,
            counts,
            judges,
            rankings,
        } = &self.0
        else {
            return page
                .child(prose("Same-family judgments · Snapshot unavailable", dark))
                .child(rule(dark));
        };
        let open = s.disclosure.snapshot;
        page = page
            .child(
                toggle("Same-family judgments", open, dark)
                    .on_press(move |s: &mut State| s.disclosure.snapshot = !open),
            )
            .child(note("Snapshot · Excluded from the result", dark).pb(6.));
        if open {
            let date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(*as_of as f64));
            let n = rankings.len();
            let stamp = format!(
                "Latest judgment · {}-{:02}-{:02} {:02}:{:02}",
                date.get_full_year(),
                date.get_month() + 1,
                date.get_date(),
                date.get_hours(),
                date.get_minutes()
            );
            let unit = if n == 1 { "ranking" } else { "rankings" };
            let summary = format!("{n} {unit} · {}", counts.agreement());
            let meaning =
                "Agreement compares a judge’s preference with their ranking of the same reviews.";
            page = page
                .child(note(stamp, dark).w_full().wrap())
                .child(prose(&counts.preferences(), dark))
                .child(prose(&summary, dark))
                .child(note(meaning, dark).w_full().wrap().py(5.));
            if counts.reused > 0 {
                let context =
                    "Reused votes already count in the result. Extra picks and rankings don’t.";
                page = page.child(note(context, dark).w_full().wrap().pb(6.));
            }
            for (i, judge) in judges.iter().enumerate() {
                let selected = s.disclosure.snapshot_judge == Some(i);
                let tag = judge.identity.tag();
                let summary = judge.summary();
                let agreement = judge.counts.agreement();
                page = page
                    .child(rule(dark))
                    .child(
                        line().gap(6.).child(tag.button(dark)).child(
                            crate::button(&format!(
                                "Matchups · {} · {summary} · {agreement}",
                                tag.full()
                            ))
                            .expanded(selected)
                            .child(
                                row()
                                    .center_y()
                                    .gap(6.)
                                    .child(note(agreement, dark))
                                    .child(crate::questions::chevron(selected, dark)),
                            )
                            .on_press(move |s: &mut State| {
                                s.disclosure.snapshot_judge = (!selected).then_some(i);
                                s.disclosure.preference = None;
                            }),
                        ),
                    )
                    .child(note(summary, dark).w_full().wrap().pb(8.));
                if !selected {
                    continue;
                }
                page = judge.matchups(page, q, rankings, s, dark);
            }
        }
        page.child(rule(dark))
    }
}

impl SnapshotJudge {
    fn matchups(
        &self,
        mut page: El,
        q: &Quality,
        rankings: &[Ranking],
        s: &State,
        dark: bool,
    ) -> El {
        for (index, r) in self.relations.iter().enumerate() {
            let Some(g) = q.groups.get(r.group) else {
                continue;
            };
            let Some(p) = g.pairs.get(r.pair) else {
                continue;
            };
            let (method, title, reference, reason) = match &r.source {
                Source::Extra { reason } => ("Extra pick", "Extra preference", "pick", reason),
                Source::Official { vote } => {
                    let Some(v) = p.votes.get(*vote) else {
                        continue;
                    };
                    ("Reused vote", "Reused official vote", "vote", &v.reasons)
                }
            };
            let expanded = s.disclosure.preference == Some(index);
            page = page.child(rule(dark)).child(
                comparison_button(
                    g,
                    p,
                    &self.identity,
                    r.draw,
                    &[
                        (method, Some(r.preferred.as_str())),
                        ("Ranking", r.listwise.as_ref().map(Comparison::result)),
                    ],
                    expanded,
                    dark,
                )
                .on_press(move |s: &mut State| {
                    s.disclosure.preference = (!expanded).then_some(index)
                }),
            );
            if expanded {
                let (a, b) = if r.a == "arm" { ("A", "B") } else { ("B", "A") };
                page = page
                    .child(section_row(title, "", dark))
                    .child(review(&g.arm, &p.left, &p.case_id, a, dark))
                    .child(review(&g.against, &p.right, &p.case_id, b, dark))
                    .child(prose(reason, dark));
                if let Some(c) = &r.listwise {
                    page = c.ranking_detail(page, q, rankings, reference, dark);
                }
            }
        }
        page
    }
    fn summary(&self) -> String {
        let ties = self
            .relations
            .iter()
            .filter(|r| r.preferred == "none")
            .count();
        format!(
            "{} · {ties} pair {}",
            self.counts.preferences(),
            if ties == 1 { "tie" } else { "ties" }
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn reused_tie_is_visible_but_not_an_extra_preference() {
        let judge: SnapshotJudge = from_value(json!({
            "identity":{"displayName":"Judge","effort":"high"},
            "extra":1,"reused":1,"matched":1,"agreed":0,
            "relations":[
                {"group":0,"pair":0,"draw":1,"a":"arm","preferred":"none","officialVote":0,
                 "listwise":{"status":"completed","choice":"arm","agrees":false,"ranking":0}},
                {"group":1,"pair":0,"draw":1,"a":"against","preferred":"arm","reason":"B found the boundary."}
            ]
        })).unwrap();
        assert_eq!(
            judge.summary(),
            "1 extra preference · 1 reused · 1 pair tie"
        );
        assert_eq!(judge.counts.agreement(), "0/1 pairs agree");
        assert!(matches!(
            judge.relations[0].source,
            Source::Official { vote: 0 }
        ));
        assert!(judge.relations[1].listwise.is_none());
    }

    #[test]
    fn unavailable_and_unmatched_are_distinct() {
        let diagnostic: Diagnostic = from_value(json!({"status":"unavailable"})).unwrap();
        assert!(matches!(diagnostic.0, Snapshot::Unavailable));
        let counts = PairCounts {
            extra: 1,
            reused: 0,
            matched: 0,
            agreed: 0,
        };
        assert_eq!(counts.agreement(), "No matched rankings");
    }
}
