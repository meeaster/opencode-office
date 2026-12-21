use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Explanation {
    min_share: f64,
    groups: Vec<Reasons>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reasons {
    id: String,
    complete_pairs: usize,
    distinct_cases: usize,
    completed_cases: usize,
    missing_pairs: usize,
    missing_cases: usize,
    missing_votes: usize,
    splits: Vec<usize>,
    arm: Candidate,
    against: Candidate,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    share_met: Option<bool>,
    tied: bool,
    flags: Vec<Flag>,
    without_flags: Option<Replay>,
}

#[derive(Deserialize)]
struct Flag {
    pair: usize,
    vote: usize,
    difference: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Replay {
    wins_matchup: bool,
    leads_overall: Option<bool>,
    wins_overall: Option<bool>,
}

impl Replay {
    fn effect(&self) -> &'static str {
        match (self.wins_matchup, self.leads_overall, self.wins_overall) {
            (false, _, _) => "still falls short here",
            (true, Some(false), _) => "wins here but still falls short against another rival",
            (true, Some(true), Some(false)) => "leads against every rival but still needs coverage",
            (true, Some(true), Some(true)) => "wins overall",
            _ => "wins this matchup",
        }
    }
}

fn prompt(best: bool, result: &str) -> &'static str {
    match (best, result) {
        (_, "insufficient") => "Why too early?",
        (true, "not_met") => "Why no winner?",
        (true, "met") => "Why this winner?",
        _ => "Why this result?",
    }
}

impl Explanation {
    pub(super) fn intro(
        &self,
        mut page: El,
        best: bool,
        result: &str,
        s: &State,
        dark: bool,
    ) -> El {
        page = page.child(
            toggle(prompt(best, result), s.disclosure.why, dark)
                .on_press(|s: &mut State| s.disclosure.why = !s.disclosure.why),
        );
        if s.disclosure.why {
            let target = if best {
                "Against each rival"
            } else {
                "Challenger"
            };
            let percent = format!("{:.8}", self.min_share * 100.);
            let bar = percent.trim_end_matches('0').trim_end_matches('.');
            page = page.child(prose(
                &format!("{target}: at least {bar}% of votes and no meaningful or critical false alarms reported."),
                dark,
            ));
        }
        page
    }

    pub(super) fn details(
        &self,
        mut page: El,
        g: &Matchup,
        a: &Answer,
        s: &State,
        dark: bool,
    ) -> El {
        let Some(r) = self.groups.iter().find(|r| r.id == g.id) else {
            return page.child(prose("Explanation unavailable", dark));
        };
        let p = &g.progress;
        if g.total == 0 {
            page = page.child(prose("No votes to compare", dark));
        }
        for (key, side, candidate) in [("arm", &g.arm, &r.arm), ("against", &g.against, &r.against)]
        {
            if g.total == 0 {
                break;
            }
            let status = candidate.summary(side.wins, g.total);
            page = page.child(
                line()
                    .gap(6.)
                    .child(g.side_label(key, dark))
                    .child(note(status, dark)),
            );
            for flag in &candidate.flags {
                let Some(pair) = g.pairs.get(flag.pair) else {
                    continue;
                };
                let Some(v) = pair.votes.get(flag.vote) else {
                    continue;
                };
                let Some(diff) = v.differences.get(flag.difference) else {
                    continue;
                };
                let Some(judge) = g.by_judge.iter().find(|j| j.vote_ids.contains(&v.vote_id))
                else {
                    continue;
                };
                let name = format!(
                    "{} false alarm reported · {}",
                    title(&diff.importance),
                    crate::evals::case_name(&pair.case_id)
                );
                let id = (v.vote_id.clone(), flag.difference);
                let open = s.disclosure.flag.as_ref() == Some(&id);
                page = page.child(
                    line()
                        .role("button")
                        .focusable(true)
                        .expanded(open)
                        .min_h(44.)
                        .gap(6.)
                        .child(
                            label(&name, 14., 560., oc::kit(dark).c.text_strong)
                                .shrink()
                                .wrap_anywhere()
                                .py(6.),
                        )
                        .child(crate::questions::chevron(open, dark))
                        .label(format!(
                            "{name} · {} · {} · {}",
                            side.label,
                            g.title,
                            judge.identity.tag().full()
                        ))
                        .on_press(move |s: &mut State| {
                            s.disclosure.assessment = None;
                            s.disclosure.pair = None;
                            s.disclosure.vote = None;
                            s.disclosure.reason = None;
                            s.disclosure.flag = (!open).then(|| id.clone())
                        }),
                );
                if open {
                    page = page
                        .child(judge.identity.tag().button(dark))
                        .child(prose(&diff.text, dark));
                    page = review_links(page, g, pair, dark);
                    page = vote(page, g, pair, v, judge, "Vote", s, dark);
                }
            }
            if let Some(replay) = &candidate.without_flags {
                page = page.child(prose(
                    &format!(
                        "Without its flags in this matchup, {} {}.",
                        side.label,
                        replay.effect()
                    ),
                    dark,
                ));
            }
        }
        let pairs = if r.complete_pairs == 1 {
            "pair"
        } else {
            "pairs"
        };
        let cases = if r.distinct_cases == 1 {
            "case"
        } else {
            "cases"
        };
        let mut sample = format!(
            "{} complete {pairs} · {} {cases}",
            r.complete_pairs, r.distinct_cases
        );
        if p.min_reps > 1 {
            sample.push_str(&format!(
                "\nCases with {}+ reps: {} (min {})",
                p.min_reps, r.completed_cases, p.min_cases
            ));
        } else if r.distinct_cases != p.min_cases {
            sample.push_str(&format!(" (min {})", p.min_cases));
        }
        page = page.child(note(sample, dark).w_full().wrap().py(6.));
        if r.missing_pairs > 0 {
            let mut gap = format!(
                "{}/{} pairs count · Still needed: {}",
                p.completed, p.required, r.missing_pairs
            );
            if r.missing_cases > 0 {
                gap.push_str(&format!(" · New cases needed: {}", r.missing_cases));
            }
            page = page.child(prose(&gap, dark));
        }
        if r.missing_votes > 0 {
            page = page.child(prose(
                &format!("Missing votes on existing pairs: {}", r.missing_votes),
                dark,
            ));
        }
        for &index in &r.splits {
            if let Some(pair) = g.pairs.get(index) {
                page = pair_row(page, a, g, pair, "Split votes · ", s, dark);
            }
        }
        page
    }
}

impl Candidate {
    fn summary(&self, wins: usize, total: usize) -> String {
        let status = match self.share_met {
            None => return "No votes".into(),
            Some(true) => "share met",
            Some(false) if self.tied => "tied · below bar",
            Some(false) => "below bar",
        };
        format!("{wins}/{total} · {status}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tied_total_is_different_from_no_votes() {
        let no_votes: Candidate =
            serde_json::from_str(r#"{"shareMet":null,"tied":false,"flags":[]}"#).unwrap();
        assert_eq!(no_votes.summary(0, 0), "No votes");
        let tied = Candidate {
            share_met: Some(false),
            tied: true,
            ..no_votes
        };
        assert_eq!(tied.summary(4, 8), "4/8 · tied · below bar");
        assert_eq!(prompt(true, "not_met"), "Why no winner?");
        assert_eq!(prompt(true, "insufficient"), "Why too early?");
        assert_eq!(prompt(true, "met"), "Why this winner?");
    }

    #[test]
    fn clearing_one_sides_flags_preserves_matchup_and_overall_scope() {
        let c: Candidate = serde_json::from_str(
            r#"{"shareMet":true,"tied":false,
            "flags":[{"pair":0,"vote":1,"difference":0,"importance":"meaningful"}],
            "withoutFlags":{"winsMatchup":true,"leadsOverall":false,"winsOverall":false}}"#,
        )
        .unwrap();
        assert_eq!(c.summary(7, 8), "7/8 · share met");
        let mut result = c.without_flags.unwrap();
        assert_eq!(
            result.effect(),
            "wins here but still falls short against another rival"
        );
        result.leads_overall = Some(true);
        assert_eq!(
            result.effect(),
            "leads against every rival but still needs coverage"
        );
        result.wins_overall = Some(true);
        assert_eq!(result.effect(), "wins overall");
        assert_eq!(
            Replay {
                wins_matchup: true,
                leads_overall: None,
                wins_overall: None
            }
            .effect(),
            "wins this matchup"
        );
    }
}
