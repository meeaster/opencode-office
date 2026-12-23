//! What judges said about passing builds, one lens at a time. Never a total.
use super::*;
use crate::profile::{self, Opinion, Score};
use data::{Cite, Lens, LensScores, Problem, Review};

/// The gap at which two judges read the same build differently.
const WIDE: f64 = 2.;

fn most(lens: Option<&Lens>) -> f64 {
    lens.map(|l| l.anchors.items.len())
        .filter(|n| *n > 0)
        .unwrap_or(5) as f64
}
fn name(b: &[Lens], id: Option<&str>) -> String {
    let found = b.iter().find(|l| id.is_some() && l.id.as_deref() == id);
    match found.and_then(|l| l.name.as_deref()) {
        Some(name) => name.into(),
        None => id.map_or_else(|| "Unknown lens".into(), crate::id_name),
    }
}
fn judge_tag(j: &data::Judge) -> Tag {
    Tag::display(
        text(&j.display_name, "Unknown judge"),
        j.model.as_deref().unwrap_or_default(),
    )
}
/// Why a judge has no score, in the fewest words that tell the cases apart.
fn no_score(j: &data::Judge) -> Option<&'static str> {
    Some(match j.no_score.as_deref()? {
        "waiting" => "Not judged yet",
        "timed_out" => "Ran out of time",
        "invalid" => "Unusable reply",
        "wrong_model" => "Wrong model",
        "mixed_models" => "Mixed models",
        "interrupted" => "Interrupted",
        "quota_exhausted" => "Usage limit",
        _ => "Review failed",
    })
}
/// A Claude alias keeps its bare name when nothing recorded which version answered.
fn versionless(j: &data::Judge) -> bool {
    crate::identity::unversioned(j.model.as_deref().unwrap_or_default())
        && !text(&j.display_name, "").contains(|c: char| c.is_ascii_digit())
}
fn average(judges: &[data::Judge], own: Option<&LensScores>) -> Vec<Opinion> {
    judges
        .iter()
        .map(|judge| {
            let found = own.and_then(|l| {
                let mut all = l.judges.items.iter();
                all.find(|j| j.judge.is_some() && *j.judge == *judge.id)
            });
            Opinion {
                score: match found {
                    Some(j) if j.mean.is_some() => Score::Given(j.mean.unwrap_or_default()),
                    Some(j) if j.unproven.is_some_and(|n| n > 0) => Score::Unproven(j.only()),
                    Some(j) if j.cant_tell.is_some_and(|n| n > 0) => Score::CantTell,
                    _ => Score::Missing,
                },
                same_family: found.is_some_and(|j| j.same_family.unwrap_or_default()),
                unproven: found.is_some_and(|j| j.unproven.is_some_and(|n| n > 0)),
            }
        })
        .collect()
}
impl data::JudgeScores {
    /// The one value of the scores that don't count, if they agree.
    fn only(&self) -> Option<f64> {
        let mut all = self
            .scores
            .items
            .iter()
            .filter(|s| s.support.as_deref() == Some("unproven"))
            .map(|s| *s.score);
        let first = all.next()??;
        all.all(|s| s == Some(first)).then_some(first)
    }
}
type Said<'a> = (&'a Review, &'a data::LensScore);
/// A panel can keep a name and change the model behind it.
fn same(a: &data::Judge, b: &data::Judge) -> bool {
    a.id.is_some() && *a.id == *b.id && *a.model == *b.model
}
/// A judge can review one build twice when a lens was added later.
fn said<'a>(reviews: &'a [Review], judge: &data::Judge, lens: &str) -> Option<Said<'a>> {
    reviews
        .iter()
        .filter(|r| r.judge.as_ref().is_some_and(|j| same(j, judge)))
        .find_map(|r| {
            let mut scores = r.scores.items.iter();
            Some((r, scores.find(|s| s.lens.as_deref() == Some(lens))?))
        })
}
fn opinion(said: Option<Said>) -> Opinion {
    let unproven = said.is_some_and(|(_, s)| s.support.as_deref() == Some("unproven"));
    Opinion {
        score: match said.map(|(_, s)| *s.score) {
            Some(Some(v)) if unproven => Score::Unproven(Some(v)),
            Some(Some(v)) => Score::Given(v),
            Some(None) => Score::CantTell,
            None => Score::Missing,
        },
        same_family: said.is_some_and(|(r, _)| r.same_family.unwrap_or_default()),
        unproven,
    }
}
fn wide(opinions: &[Opinion]) -> bool {
    let given = |o: &Opinion| match o.score {
        Score::Given(v) => Some(v),
        _ => None,
    };
    let low = opinions.iter().filter_map(given).fold(f64::MAX, f64::min);
    let high = opinions.iter().filter_map(given).fold(f64::MIN, f64::max);
    high - low >= WIDE
}

impl Builds {
    fn reviewed(&self) -> bool {
        self.entries
            .items
            .iter()
            .any(|e| !e.reviews.items.is_empty())
    }
    fn failed(&self) -> u64 {
        let failed =
            |x: &&data::Session| matches!(x.status.as_deref(), Some("failed" | "excluded"));
        self.sessions.items.iter().filter(failed).count() as u64
    }
    /// The sessions a judge is working on now, by position.
    fn judging(&self, s: &State) -> std::collections::BTreeSet<usize> {
        let (Some(jobs), Some(question)) = (&s.jobs, s.question()) else {
            return Default::default();
        };
        let open = |x: &data::Session| x.merge.is_none() && x.status.as_deref() != Some("excluded");
        let sessions: Vec<_> = self
            .sessions
            .items
            .iter()
            .map(|x| match open(x) {
                true => [x.id.as_deref(), x.judge.as_deref(), x.case_id.as_deref()],
                false => [None; 3],
            })
            .collect();
        jobs.sessions(question, &sessions)
    }
    /// Why there is nothing to show yet.
    fn unreviewed(&self, s: &State) -> String {
        if self.judging(s).is_empty() {
            self.unjudged()
        } else {
            "Judging now".into()
        }
    }
    /// A failed session isn't one that never ran.
    fn unjudged(&self) -> String {
        match self.failed() {
            0 => "Not judged yet".into(),
            n => format!("{} failed", plural(n, "review")),
        }
    }
    /// Models down the columns, in the order of the rows above.
    pub(super) fn profile(&self, a: &Answer, s: &State, w: f32, dark: bool) -> El {
        let judges = &self.judges.items;
        let tags: Vec<_> = self
            .models
            .items
            .iter()
            .map(|m| self.model_tag(&m.display_name, m.key.as_deref()))
            .collect();
        if !self.reviewed() {
            let why = self.unreviewed(s);
            let mark = if self.judging(s).is_empty() {
                "wrong"
            } else {
                "awaiting"
            };
            return if self.failed() == 0 {
                note(why, dark).py(10.)
            } else {
                // The reason and what was written before it are one tap away.
                link(&why, format!("picks/{}", a.question.id)).child(
                    line()
                        .min_h(46.)
                        .child(badge(mark, &why, dark))
                        .child(arrow(dark)),
                )
            };
        }
        let related: Vec<Vec<bool>> = self
            .models
            .items
            .iter()
            .map(|m| {
                let own = |judge: &data::Judge| {
                    let mut all = m.lenses.items.iter().flat_map(|l| &l.judges.items);
                    all.any(|j| {
                        j.judge.is_some()
                            && *j.judge == *judge.id
                            && j.same_family.unwrap_or_default()
                    })
                };
                judges.iter().map(own).collect()
            })
            .collect();
        let mut shown = vec![];
        let mut differ = false;
        let mut lines = vec![];
        for lens in &self.lenses.items {
            let Some(id) = lens.id.as_deref() else {
                continue;
            };
            let name = name(&self.lenses.items, Some(id));
            let mut cells = vec![];
            let mut spoken = vec![name.clone()];
            for (m, tag) in self.models.items.iter().zip(&tags) {
                let own = m
                    .lenses
                    .items
                    .iter()
                    .find(|l| l.lens.as_deref() == Some(id));
                let opinions = average(judges, own);
                let apart = own.is_some_and(|l| l.disagreements.is_some_and(|n| n > 0));
                differ |= apart;
                let said: Vec<_> = judges
                    .iter()
                    .zip(&opinions)
                    .map(|(j, o)| format!("{} {}", judge_tag(j).short(), o.spoken()))
                    .collect();
                spoken.push(format!(
                    "{}: {}{}",
                    tag.short(),
                    said.join("; "),
                    if apart { "; judges differ" } else { "" }
                ));
                cells.push(profile::scores(&opinions, most(Some(lens)), apart, dark));
                shown.extend(opinions);
            }
            lines.push(profile::Line {
                name,
                cells,
                spoken: spoken.join(". "),
                route: format!("lens/{}/{}", a.question.id, encode(id)),
            });
        }
        let mut extra = |name: &str, route: &str, values: Vec<(El, String)>| {
            let (cells, said): (Vec<_>, Vec<_>) = values.into_iter().unzip();
            let spoken = tags
                .iter()
                .zip(&said)
                .map(|(tag, v)| format!("{}: {v}", tag.short()))
                .collect::<Vec<_>>()
                .join(". ");
            lines.push(profile::Line {
                name: name.into(),
                cells,
                spoken: format!("{name}. {spoken}"),
                route: format!("{route}/{}", a.question.id),
            });
        };
        let models = &self.models.items;
        let mut absent = shown.iter().any(|o| o.score == Score::Missing);
        // A model nobody reviewed has no clean record to show.
        let judged = |m: &Model| {
            let mut own = self.of(m.key.as_deref());
            own.any(|e| !e.reviews.items.is_empty())
        };
        if models.iter().any(|m| m.problems.is_some()) {
            let proven = |m: &Model| {
                let text = match m.problems.as_ref() {
                    Some(p) if judged(m) => count(&p.proven),
                    _ => "–".into(),
                };
                let ink = oc::kit(dark).c.text_strong;
                (label(text.clone(), 13., 560., ink), text)
            };
            extra(
                "Proven problems",
                "problems",
                models.iter().map(proven).collect(),
            );
        }
        if models.iter().any(|m| !m.merge_picks.items.is_empty()) {
            let picks = |m: &Model| {
                let of = |j: &data::Judge| {
                    let mut picks = m.merge_picks.items.iter();
                    let own = picks.find(|p| p.judge.is_some() && *p.judge == *j.id)?;
                    let asked = own.sessions.filter(|n| *n > 0)?;
                    Some((own.picked.unwrap_or_default(), asked))
                };
                let picks: Vec<_> = judges.iter().map(of).collect();
                let said: Vec<_> = judges
                    .iter()
                    .zip(&picks)
                    .map(|(j, p)| {
                        let tag = judge_tag(j);
                        let who = tag.short();
                        match p {
                            None => format!("{who} no review"),
                            Some((n, of)) => format!("{who} {n} of {of}"),
                        }
                    })
                    .collect();
                absent |= picks.iter().any(Option::is_none);
                (profile::picks(&picks, dark), said.join("; "))
            };
            extra("Would merge", "picks", models.iter().map(picks).collect());
        }
        let judges: Vec<_> = judges.iter().map(judge_tag).collect();
        col()
            .w_full()
            .child(profile::key(&judges, &shown, differ, absent, dark))
            .child(profile::grid(&tags, &related, lines, w, dark))
    }
}

fn unavailable(page: El, dark: bool) -> El {
    page.child(heading("Reviews unavailable", dark))
}
fn title_row(page: El, name: &str, dark: bool) -> El {
    page.child(
        label(name, 22., 650., oc::kit(dark).c.text_strong)
            .w_full()
            .wrap()
            .pt(16.),
    )
}

/// One lens across every reviewed build.
pub fn lens(mut page: El, a: &Answer, id: &str, s: &State, dark: bool) -> El {
    let Some(b) = a.builds.as_ref().and_then(|b| b.as_ref()) else {
        return unavailable(page, dark);
    };
    let lens = b.lenses.items.iter().find(|l| l.id.as_deref() == Some(id));
    page = title_row(page, &name(&b.lenses.items, Some(id)), dark);
    if let Some(l) = lens {
        page = page.child(prose(text(&l.asks, ""), dark));
        let open = s.build.section.as_deref() == Some("scale");
        if !l.anchors.items.is_empty() {
            page = page.child(section("scale", "Scale", "", open, row(), dark));
            if open {
                for (i, anchor) in l.anchors.items.iter().enumerate() {
                    page = page.child(
                        row()
                            .w_full()
                            .gap(9.)
                            .child(strong((i + 1).to_string(), dark).py(4.))
                            .child(prose(text(anchor, "—"), dark).w(0.).grow(1.)),
                    );
                }
            }
        }
    }
    let judges = &b.judges.items;
    let mut any = false;
    for m in &b.models.items {
        let mut entries: Vec<_> = b
            .of(m.key.as_deref())
            .filter(|e| m.key.is_some() && !e.reviews.items.is_empty())
            .collect();
        if entries.is_empty() {
            continue;
        }
        any = true;
        entries.sort_by_key(|e| (e.case(), *e.rep));
        let tag = b.model_tag(&m.display_name, m.key.as_deref());
        page = page
            .child(row().pt(18.).pb(5.).child(tag.button(dark)))
            .child(rule(dark));
        for e in entries {
            let title = format!("{} · rep {}", e.case(), count(&e.rep));
            let key = text(&e.id, "").to_owned();
            let route = |path: &str, quote: &str| e.file(path, quote, s);
            page = opinions(
                page,
                &key,
                &title,
                &e.reviews.items,
                judges,
                id,
                lens,
                &route,
                s,
                dark,
            );
        }
    }
    if !any {
        page = page.child(note(b.unreviewed(s), dark).py(10.));
    }
    page
}
/// The scores as a closed row, then each judge's reason.
#[allow(clippy::too_many_arguments)]
fn opinions(
    mut page: El,
    key: &str,
    title: &str,
    reviews: &[Review],
    judges: &[data::Judge],
    id: &str,
    lens: Option<&Lens>,
    file: &dyn Fn(&str, &str) -> Option<String>,
    s: &State,
    dark: bool,
) -> El {
    let said: Vec<_> = judges.iter().map(|j| said(reviews, j, id)).collect();
    let views: Vec<_> = said.iter().map(|s| opinion(*s)).collect();
    let apart = wide(&views);
    let spoken: Vec<_> = judges
        .iter()
        .zip(&views)
        .map(|(j, o)| format!("{} {}", judge_tag(j).short(), o.spoken()))
        .collect();
    let open = s.build.section.as_deref() == Some(key);
    let tiles = profile::scores(&views, most(lens), apart, dark);
    page = page.child(section(key, title, &spoken.join("; "), open, tiles, dark));
    if open {
        for ((judge, view), said) in judges.iter().zip(&views).zip(&said) {
            let mut flags = vec![];
            if view.same_family {
                flags.push("Same family");
            }
            if view.unproven {
                flags.push("Unproven concern, not counted");
            }
            if said.is_some_and(|(r, _)| r.model_unknown.unwrap_or_default()) {
                flags.push("Model unknown");
            } else if said.is_some() && versionless(judge) {
                flags.push("Version not recorded");
            }
            page = page.child(
                line()
                    .gap(8.)
                    .pt(6.)
                    .child(judge_tag(judge).button(dark))
                    .child(strong(
                        match view.score {
                            Score::Given(_) | Score::Unproven(_) => view.text(),
                            Score::CantTell => "Can’t tell".into(),
                            Score::Missing => no_score(judge).unwrap_or("No score").into(),
                        },
                        dark,
                    )),
            );
            if !flags.is_empty() {
                page = page.child(note(flags.join(" · "), dark).w_full().wrap());
            }
            let Some((_, score)) = said else {
                continue;
            };
            page = page.child(prose(text(&score.reason, "No reason recorded."), dark));
            for cite in &score.cites.items {
                page = page.child(quoted(cite, file, dark));
            }
        }
        page = page.child(row().h(12.));
    }
    page.child(rule(dark))
}
fn quoted(cite: &Cite, file: &dyn Fn(&str, &str) -> Option<String>, dark: bool) -> El {
    let found = cite.verified.unwrap_or_default();
    let own = cite.at.as_deref() == Some("build");
    excerpt(&cite.path, &cite.quote, found, own, file, dark)
}
fn excerpt(
    path: &Soft<String>,
    quote: &Soft<String>,
    found: bool,
    own: bool,
    file: &dyn Fn(&str, &str) -> Option<String>,
    dark: bool,
) -> El {
    let full = text(path, "Unknown file");
    let (folder, name) = patch::split(full);
    let mut words = col()
        .w(0.)
        .grow(1.)
        .child(strong(name, dark).w_full().wrap_anywhere());
    if !folder.is_empty() {
        words = words.child(note(folder, dark).w_full().wrap_anywhere());
    }
    if !own {
        words = words.child(note("Existing code", dark));
    }
    let head = row().w_full().center_y().gap(6.).min_h(44.).child(words);
    let route = path
        .as_deref()
        .filter(|_| own)
        .and_then(|p| file(p, quote.as_deref().filter(|_| found).unwrap_or_default()));
    let mut out = col().w_full().child(match route {
        Some(route) => link(&format!("Open {full}"), route).child(head.child(arrow(dark))),
        None => head,
    });
    if let Some(text) = quote.as_deref() {
        out = out.child(code(text, dark));
    }
    if !found {
        out = out.child(row().child(badge("overstated", "Quote not found", dark)));
    }
    out
}

/// Which build each judge would merge, by request.
pub fn picks(mut page: El, a: &Answer, s: &State, dark: bool) -> El {
    let Some(b) = a.builds.as_ref().and_then(|b| b.as_ref()) else {
        return unavailable(page, dark);
    };
    page = title_row(page, "Would merge", dark);
    let mut sessions: Vec<_> = b.sessions.items.iter().enumerate().collect();
    let group = |x: &data::Session| {
        let case = case_name(text(&x.case_id, "unknown request"));
        format!("{case} · rep {}", text(&x.round, "—"))
    };
    sessions.sort_by_key(|(i, x)| (group(x), *i));
    if sessions.is_empty() {
        return page.child(note("Not judged yet", dark).py(10.));
    }
    let mut last = String::new();
    let judging = b.judging(s);
    for (i, x) in sessions {
        if last != group(x) {
            last = group(x);
            page = page.child(heading(&last, dark)).child(rule(dark));
        }
        let mut judges = b.judges.items.iter();
        let judge = judges.find(|j| x.judge.is_some() && *j.id == *x.judge);
        let who = judge.map_or_else(
            || Tag::display(text(&x.judge, "Unknown judge"), ""),
            judge_tag,
        );
        let build = |id: &Soft<String>| {
            b.entries
                .items
                .iter()
                .find(|e| id.is_some() && *e.id == **id)
        };
        let tag = |id: &Soft<String>, name: &Soft<String>| {
            let model = build(id).and_then(|e| requested(&e.model));
            super::tag(name, model)
        };
        let merge = x.merge.as_ref();
        let picked = merge.and_then(|m| {
            let mut all = x.builds.items.iter();
            all.find(|c| m.build.is_some() && *c.build == *m.build)
        });
        let (outcome, spoken) = match (picked, merge, x.status.as_deref()) {
            (Some(p), _, _) => {
                let tag = tag(&p.build, &p.display_name);
                (tag.mark(dark), tag.full())
            }
            (None, Some(m), _) if m.build.is_none() => (strong("None", dark), "None".into()),
            _ if judging.contains(&i) => {
                (badge("awaiting", "Judging now", dark), "Judging now".into())
            }
            (_, _, Some("waiting")) => (badge("awaiting", "Waiting", dark), "Waiting".into()),
            (_, _, Some("failed")) if x.unused.is_none() => {
                (badge("wrong", "No review", dark), "No review".into())
            }
            (_, _, Some("failed" | "excluded")) => (
                badge("overstated", "Not counted", dark),
                "Not counted".into(),
            ),
            (_, _, Some("refused")) => {
                (badge("overstated", "Not judged", dark), "Not judged".into())
            }
            _ => (badge("mixed", "Unknown", dark), "Unknown".into()),
        };
        let key = format!("session-{i}");
        let open = s.build.section.as_deref() == Some(&key);
        let press = key.clone();
        page = page.child(
            col()
                .role("button")
                .focusable(true)
                .label(format!("{}: {spoken}", who.full()))
                .expanded(open)
                .w_full()
                .on_press(move |s: &mut State| s.build.section = (!open).then(|| press.clone()))
                .child(
                    line()
                        .gap(6.)
                        .min_h(48.)
                        .child(
                            row()
                                .min_w(who.width().min(140.))
                                .child(who.mark(dark).max_w(150.)),
                        )
                        .child(
                            row()
                                .center_y()
                                .gap(5.)
                                .shrink()
                                .child(row().shrink().child(outcome))
                                .child(chevron(open, dark)),
                        ),
                ),
        );
        if open {
            // A judge only knew the builds by letter, so its words need the key.
            let letters = || {
                let mut all = row().w_full().flex_wrap().center_y().gap(10.);
                for c in &x.builds.items {
                    if let Some(letter) = c.label.as_deref() {
                        all = all.child(
                            row()
                                .center_y()
                                .gap(5.)
                                .shrink()
                                .child(strong(letter, dark))
                                .child(tag(&c.build, &c.display_name).button(dark)),
                        );
                    }
                }
                all
            };
            if let Some(m) = merge {
                page = page
                    .child(letters())
                    .child(prose(text(&m.reason, "No reason recorded."), dark));
                if x.model_unknown.unwrap_or_default() {
                    page = page.child(note("Model unknown", dark));
                }
            } else {
                let refused = x.refused.as_ref().and_then(|r| r.detail.as_deref());
                let why = refused.or(x.last_failure.as_deref());
                page = page.child(prose(
                    why.unwrap_or(if judging.contains(&i) {
                        "No answer yet."
                    } else {
                        "Not judged yet."
                    }),
                    dark,
                ));
                if let Some(cost) = x.cost.as_ref().filter(|_| x.last_failure.is_some()) {
                    let price = match *cost.usd {
                        None => "unknown".into(),
                        usd => dollars(usd, cost.partial.unwrap_or_default()),
                    };
                    page = page.child(note(format!("Cost {price}"), dark));
                    for text in cost_notes(&[cost]) {
                        page = page.child(note(text, dark).w_full().wrap().pt(3.));
                    }
                }
                if let Some(reply) = x.unused.as_ref() {
                    page = page.child(strong("Reply before it ended · not counted", dark).pt(12.));
                    page = match reply.merge.as_ref() {
                        Some(m) => {
                            let mut all = x.builds.items.iter();
                            let pick = all.find(|c| m.build.is_some() && *c.build == *m.build);
                            let pick = pick.map_or_else(
                                || strong("None", dark),
                                |c| tag(&c.build, &c.display_name).button(dark),
                            );
                            page.child(
                                line()
                                    .gap(8.)
                                    .pt(6.)
                                    .child(note("Would merge", dark))
                                    .child(pick),
                            )
                            .child(letters().pt(8.))
                            .child(prose(text(&m.reason, "No reason recorded."), dark))
                        }
                        None => page.child(code(text(&reply.text, "Unreadable"), dark)),
                    };
                }
            }
            page = page.child(row().h(10.));
        }
        page = page.child(rule(dark));
    }
    let judging = b.judging.as_ref();
    if let Some(cost) = judging.and_then(|j| j.cost.as_ref()) {
        let price = dollars(*cost.usd, cost.partial.unwrap_or_default());
        let text = format!("Judging {price} · {}", basis([cost].into_iter()));
        page = priced(page, "cost", &text, &[cost], s, dark);
    }
    page
}

fn proof(p: &Problem, dark: bool) -> El {
    let (key, word) = status_of(p);
    badge(key, word, dark)
}
fn status_of(p: &Problem) -> (&'static str, &'static str) {
    match p.status.as_deref() {
        Some("proven") => ("confirmed", "Proven"),
        Some("not_reproduced") => ("mixed", "Not reproduced"),
        Some("not_proven") => ("overstated", "Unproven"),
        _ => ("mixed", "Unknown"),
    }
}
fn problem_row(p: &Problem, who: &Tag, at: &str, route: Option<String>, dark: bool) -> El {
    let name = text(&p.title, "Unreadable problem");
    let mut body = line().gap(6.).py(9.).child(
        col()
            .w(0.)
            .grow(1.)
            .gap(5.)
            .child(strong(name, dark).w_full().wrap())
            .child(
                row()
                    .w_full()
                    .center_y()
                    .flex_wrap()
                    .gap(6.)
                    .child(proof(p, dark))
                    .child(who.mark(dark))
                    .child(note(at, dark)),
            ),
    );
    let spoken = format!("{}: {name} · {} · {at}", status_of(p).1, who.full());
    match route {
        Some(route) => {
            body = body.child(arrow(dark));
            link(&spoken, route).child(body)
        }
        None => body,
    }
}
fn reviewer(r: &Review) -> Tag {
    r.judge
        .as_ref()
        .map_or_else(|| Tag::display("Unknown judge", ""), judge_tag)
}
fn problem_route(
    run: &Soft<String>,
    trial: &Soft<String>,
    r: &Review,
    p: &Problem,
    s: &State,
) -> Option<String> {
    Some(s.with_question(format!(
        "problem/{}/{}/{}/{}",
        run.as_ref()?,
        trial.as_ref()?,
        encode(r.session.as_deref()?),
        encode(p.id.as_deref()?)
    )))
}
/// Every reported problem, proven ones first.
pub fn problems(mut page: El, a: &Answer, s: &State, dark: bool) -> El {
    let Some(b) = a.builds.as_ref().and_then(|b| b.as_ref()) else {
        return unavailable(page, dark);
    };
    page = title_row(page, "Problems", dark);
    let mut any = false;
    for m in &b.models.items {
        let mut rows: Vec<_> = b
            .of(m.key.as_deref())
            .filter(|_| m.key.is_some())
            .flat_map(|e| {
                let reviews = e.reviews.items.iter();
                reviews.flat_map(move |r| r.problems.items.iter().map(move |p| (e, r, p)))
            })
            .collect();
        if rows.is_empty() {
            continue;
        }
        any = true;
        rows.sort_by_key(|(_, _, p)| match status_of(p).0 {
            "confirmed" => 0,
            "overstated" => 1,
            _ => 2,
        });
        let tag = b.model_tag(&m.display_name, m.key.as_deref());
        page = page
            .child(row().pt(18.).pb(5.).child(tag.button(dark)))
            .child(rule(dark));
        for (e, r, p) in rows {
            let at = format!("{} · rep {}", e.case(), count(&e.rep));
            let route = problem_route(&e.run_id, &e.trial_key, r, p, s);
            page = page
                .child(problem_row(p, &reviewer(r), &at, route, dark))
                .child(rule(dark));
        }
    }
    if !any {
        // Nobody looked, which isn't the same as finding nothing.
        let none = if b.reviewed() {
            "None reported".into()
        } else {
            b.unreviewed(s)
        };
        page = page.child(note(none, dark).py(10.));
    }
    page
}

impl Entry {
    fn file(&self, path: &str, quote: &str, s: &State) -> Option<String> {
        file(&self.run_id, &self.trial_key, path, quote, s)
    }
}
fn file(
    run: &Soft<String>,
    trial: &Soft<String>,
    path: &str,
    quote: &str,
    s: &State,
) -> Option<String> {
    Some(s.with_question(format!(
        "patch/{}/{}/{}/{}",
        run.as_ref()?,
        trial.as_ref()?,
        encode(path),
        encode(&quote.chars().take(400).collect::<String>())
    )))
}
/// The judges' view of one build, for its own page.
pub(super) fn of_build(mut page: El, b: &Build, s: &State, dark: bool) -> El {
    let explained = b.judges.items.iter().any(|j| no_score(j).is_some());
    if b.reviews.items.is_empty() && !explained {
        if b.outcome.as_deref() != Some("passed") {
            return page;
        }
        // Several questions can score one build, each with its own judges.
        let why = match s.question() {
            Some(_) => "No reviews for this question.",
            None if b.judges.items.is_empty() => {
                "Judges score a build separately for each question. Open it from one to see its reviews."
            }
            None => "No reviews.",
        };
        return page.child(heading("Reviews", dark)).child(prose(why, dark));
    }
    let (now, former): (Vec<_>, Vec<_>) = b
        .judges
        .items
        .iter()
        .cloned()
        .partition(|j| j.current.unwrap_or(true));
    page = page.child(heading("Reviews", dark).pb(0.));
    page = by_judges(page, b, &now, "", s, dark);
    if !former.is_empty() {
        let open = s.build.former;
        page = page.child(row().h(14.)).child(rule(dark)).child(
            toggle("Former judges · not counted", open, dark)
                .on_press(|s: &mut State| s.build.former = !s.build.former),
        );
        if open {
            page = by_judges(page, b, &former, "former-", s, dark);
        }
    }
    page
}
fn by_judges(
    mut page: El,
    b: &Build,
    judges: &[data::Judge],
    prefix: &str,
    s: &State,
    dark: bool,
) -> El {
    let reviews = &b.reviews.items;
    let tags: Vec<_> = judges.iter().map(judge_tag).collect();
    let mut shown = vec![];
    for lens in b.lenses.items.iter().filter_map(|l| l.id.as_deref()) {
        shown.extend(judges.iter().map(|j| opinion(said(reviews, j, lens))));
    }
    // The family shows under each score that is opened.
    shown.iter_mut().for_each(|o| o.same_family = false);
    page = page
        .child(profile::key(&tags, &shown, false, false, dark))
        .child(rule(dark));
    for judge in judges {
        if let Some(why) = no_score(judge) {
            page = page.child(
                line()
                    .gap(8.)
                    .py(6.)
                    .child(judge_tag(judge).button(dark))
                    .child(note(why, dark)),
            );
        }
    }
    if reviews.is_empty() {
        return page;
    }
    let route = |path: &str, quote: &str| file(&b.run_id, &b.trial_key, path, quote, s);
    for lens in &b.lenses.items {
        let Some(id) = lens.id.as_deref() else {
            continue;
        };
        let title = name(&b.lenses.items, Some(id));
        let key = format!("{prefix}lens-{id}");
        page = opinions(
            page,
            &key,
            &title,
            reviews,
            judges,
            id,
            Some(lens),
            &route,
            s,
            dark,
        );
    }
    let found: Vec<_> = reviews
        .iter()
        .filter(|r| {
            let own = r.judge.as_ref();
            own.is_some_and(|j| judges.iter().any(|k| same(j, k)))
        })
        .flat_map(|r| r.problems.items.iter().map(move |p| (r, p)))
        .collect();
    if !found.is_empty() {
        page = page.child(heading("Problems", dark)).child(rule(dark));
        for (r, p) in found {
            let route = problem_route(&b.run_id, &b.trial_key, r, p, s);
            page = page
                .child(problem_row(p, &reviewer(r), "", route, dark))
                .child(rule(dark));
        }
    }
    page
}

/// One problem: who it hurts, how often, and what happened when it was rerun.
pub fn problem(mut page: El, b: &Build, session: &str, id: &str, s: &State, dark: bool) -> El {
    let found = b.reviews.items.iter().find_map(|r| {
        if r.session.as_deref() != Some(session) {
            return None;
        }
        let mut all = r.problems.items.iter();
        Some((r, all.find(|p| p.id.as_deref() == Some(id))?))
    });
    let Some((r, p)) = found else {
        return page.child(heading("Problem unavailable", dark));
    };
    page = title_row(page, text(&p.title, "Unreadable problem"), dark)
        .child(row().py(8.).child(proof(p, dark)));
    let fact = |name: &str, value: &str| {
        row()
            .w_full()
            .gap(10.)
            .py(5.)
            .child(note(name, dark).w(62.).pt(1.))
            .child(strong(value, dark).w(0.).grow(1.).wrap())
    };
    let likely = p.likelihood.as_deref().map_or_else(|| "—".into(), title);
    page = page
        .child(fact("Who", text(&p.who, "—")))
        .child(fact("How often", &likely))
        .child(fact("Cost", text(&p.cost, "—")))
        .child(fact("Lens", &name(&b.lenses.items, p.lens.as_deref())));
    page = page
        .child(
            line()
                .py(6.)
                .child(tag(&b.display_name, requested(&b.model)).button(dark))
                .child(note("Found by", dark))
                .child(reviewer(r).button(dark)),
        )
        .child(rule(dark));
    let route = |path: &str, quote: &str| file(&b.run_id, &b.trial_key, path, quote, s);
    let quote_found = p.quote_found.unwrap_or_default();
    page = page.child(excerpt(&p.path, &p.quote, quote_found, true, &route, dark));
    page = page
        .child(heading("Rerun", dark))
        .child(prose(text(&p.detail, "Result not recorded."), dark));
    let Some(x) = p.reproduction.as_ref() else {
        return page;
    };
    for run in &x.runs.items {
        let place = match run.on.as_deref() {
            Some("build") => "This build",
            Some("start") => "Before the change",
            Some("emptied") => "Without the cited file",
            _ => "Unknown code",
        };
        let result = match (*run.showed, run.timed_out.unwrap_or_default()) {
            (_, true) => "Ran out of time",
            (Some(true), _) => "Problem shown",
            (Some(false), _) => "Not shown",
            (None, _) => "Unknown",
        };
        let key = format!("run-{}", text(&run.on, ""));
        let open = s.build.section.as_deref() == Some(&key);
        page = page.child(rule(dark)).child(section(
            &key,
            place,
            result,
            open,
            note(result, dark),
            dark,
        ));
        if open {
            page = page.child(code(text(&run.output, "No output"), dark));
        }
    }
    let open = s.build.section.as_deref() == Some("steps");
    page = page
        .child(rule(dark))
        .child(section("steps", "Steps", "", open, row(), dark));
    if open {
        page = page.child(code(text(&x.command, "Command not recorded"), dark));
        for f in &x.files.items {
            page = page
                .child(note(text(&f.path, "Unknown file"), dark).pt(6.))
                .child(code(text(&f.text, ""), dark));
        }
        if let Some(shows) = x.shows.as_ref() {
            let expect = match (shows.output.as_deref(), *shows.slower_than_ms) {
                (Some(output), _) => format!("Expects: {output}"),
                (None, Some(ms)) => format!(
                    "Expects over {} at {}",
                    duration(Some(ms)),
                    text(&shows.size, "an unknown size")
                ),
                _ => "Expected result not recorded".into(),
            };
            page = page.child(note(expect, dark).w_full().wrap_anywhere().py(6.));
        }
    }
    page.child(rule(dark))
}

/// A disclosure whose closed row already gives the outcome.
fn section(key: &str, name: &str, outcome: &str, open: bool, mark: El, dark: bool) -> El {
    let spoken = if outcome.is_empty() {
        name.to_owned()
    } else {
        format!("{name}: {outcome}")
    };
    let key = key.to_owned();
    col()
        .role("button")
        .focusable(true)
        .label(spoken)
        .expanded(open)
        .w_full()
        .on_press(move |s: &mut State| s.build.section = (!open).then(|| key.clone()))
        .child(
            line()
                .min_h(46.)
                .gap(8.)
                .child(strong(name, dark).grow(1.).shrink().wrap())
                .child(mark)
                .child(chevron(open, dark)),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    fn scored(judge: &str, score: serde_json::Value) -> serde_json::Value {
        json!({"session": judge, "judge": {"id": judge}, "scores": [{"lens": "tests", "score": score}]})
    }
    #[test]
    fn cant_tell_and_no_review_are_told_apart() {
        let reviews: Rows<Review> =
            from_value(json!([scored("a", json!(null)), scored("b", json!(4))])).unwrap();
        let view = |id: &str| {
            let judge = from_value(json!({ "id": id })).unwrap();
            opinion(said(&reviews.items, &judge, "tests")).score
        };
        assert_eq!(view("a"), Score::CantTell);
        assert_eq!(view("b"), Score::Given(4.));
        assert_eq!(view("c"), Score::Missing);
    }
    #[test]
    fn a_failed_review_never_reads_as_one_that_has_yet_to_run() {
        let why = |statuses: &[&str]| {
            let sessions: Vec<_> = statuses.iter().map(|s| json!({ "status": s })).collect();
            let b: Builds = from_value(json!({ "sessions": sessions })).unwrap();
            b.unjudged()
        };
        assert_eq!(why(&["waiting", "waiting"]), "Not judged yet");
        assert_eq!(why(&["failed", "waiting"]), "1 review failed");
        assert_eq!(why(&["failed", "excluded"]), "2 reviews failed");
    }
    #[test]
    fn a_missing_score_says_why() {
        let why = |v: serde_json::Value| no_score(&from_value(v).unwrap());
        assert_eq!(
            why(json!({"noScore": "timed_out"})),
            Some("Ran out of time")
        );
        assert_eq!(why(json!({"noScore": "wrong_model"})), Some("Wrong model"));
        assert_eq!(
            why(json!({"noScore": "something new"})),
            Some("Review failed")
        );
        assert_eq!(why(json!({"noScore": null})), None);
        assert_eq!(why(json!({})), None);
    }
    #[test]
    fn only_a_gap_between_given_scores_counts_as_disagreement() {
        let view = |scores: &[Score]| {
            let all: Vec<_> = scores
                .iter()
                .map(|score| Opinion {
                    score: *score,
                    same_family: false,
                    unproven: false,
                })
                .collect();
            wide(&all)
        };
        assert!(view(&[Score::Given(5.), Score::Given(3.)]));
        assert!(!view(&[Score::Given(4.), Score::Given(3.)]));
        assert!(!view(&[Score::Given(5.), Score::CantTell]));
        assert!(!view(&[Score::Missing, Score::Missing]));
    }
    #[test]
    fn a_later_review_can_hold_a_lens_added_since() {
        let reviews: Rows<Review> = from_value(json!([
            {"judge": {"id": "a"}, "scores": [{"lens": "tests", "score": 2}]},
            {"judge": {"id": "a"}, "scores": [{"lens": "naming", "score": 5}]}]))
        .unwrap();
        let judge = from_value(json!({"id": "a"})).unwrap();
        assert!(said(&reviews.items, &judge, "naming").is_some());
    }
}
