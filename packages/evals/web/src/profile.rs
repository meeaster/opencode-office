//! Scores from several judges, compared across subjects without adding anything up.
//! Rows are measures, columns are subjects, and each judge keeps one place in a cell.
use crate::{State, identity::Tag, label, link, rule};
use rune::{Align, El, col, el, row};
use rune_theme_opencode as oc;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Score {
    Given(f64),
    /// The judge looked and couldn't say. Never drawn as a low score.
    CantTell,
    /// Lowered for a problem nobody proved. Shown, never averaged or compared.
    /// Empty when several such scores differ.
    Unproven(Option<f64>),
    Missing,
}
fn number(v: f64) -> String {
    let text = format!("{v:.1}");
    text.strip_suffix(".0").unwrap_or(&text).to_owned()
}
#[derive(Clone, Copy)]
pub struct Opinion {
    pub score: Score,
    pub same_family: bool,
    pub unproven: bool,
}
impl Opinion {
    pub fn text(&self) -> String {
        match self.score {
            Score::Given(v) | Score::Unproven(Some(v)) => number(v),
            Score::CantTell => "?".into(),
            Score::Unproven(None) => "–".into(),
            Score::Missing => "–".into(),
        }
    }
    pub fn spoken(&self) -> String {
        let mut text = match self.score {
            Score::Given(_) | Score::Unproven(Some(_)) => self.text(),
            Score::Unproven(None) => "scores differ".into(),
            Score::CantTell => "can’t tell".into(),
            Score::Missing => "no score".into(),
        };
        if self.same_family {
            text.push_str(", same family");
        }
        if self.unproven {
            text.push_str(", unproven concern not counted");
        }
        text
    }
}
const TILE: (f32, f32) = (17., 27.);

/// One judge's score out of `most`, filled to its height.
fn tile(o: &Opinion, most: f64, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let (w, h) = TILE;
    let mut tile = el().w(w).h(h).clip_rounded(3.);
    match o.score {
        Score::Given(v) => {
            let full = h * (v / most.max(1.)).clamp(0., 1.) as f32;
            tile = tile
                .fill(c.bg_base.mix(c.text_strong, if dark { 0.07 } else { 0.06 }))
                .child(
                    el().absolute(0., h - full)
                        .w(w)
                        .h(full)
                        .fill(c.bg_base.mix(c.info.fg, if dark { 0.3 } else { 0.5 })),
                );
        }
        Score::CantTell => tile = tile.border(1., c.text_base).radius(3.),
        Score::Unproven(_) => {
            tile = tile.fill(c.bg_base.mix(c.text_strong, if dark { 0.07 } else { 0.06 }))
        }
        Score::Missing => {}
    }
    let ink = match o.score {
        Score::Given(_) => c.text_strong,
        _ => c.text_base,
    };
    tile = tile.child(
        row().absolute(0., 0.).w(w).h(h).center().child(
            label(
                o.text(),
                if o.text().len() > 2 { 10.5 } else { 13. },
                620.,
                ink,
            )
            .align(Align::Center),
        ),
    );
    if o.unproven {
        tile = tile.child(
            el().absolute(w - 6., 1.)
                .w(5.)
                .h(5.)
                .radius(3.)
                .fill(c.warning.fg),
        );
    }
    tile
}

/// The judges side by side. An outline marks a large disagreement.
pub fn scores(opinions: &[Opinion], most: f64, differ: bool, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let tiles = opinions
        .iter()
        .fold(row().gap(1.), |r, o| r.child(tile(o, most, dark)));
    let cell = row().px(2.).py(2.).radius(5.);
    cell.border(
        2.,
        if differ {
            c.warning.fg.mix(c.text_strong, 0.2)
        } else {
            c.bg_base
        },
    )
    .child(tiles)
}

/// How often each judge would merge this one, in the same places as its scores. One session
/// is a check or an empty tile.
pub fn picks(judges: &[Option<(u64, u64)>], dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let (w, h) = TILE;
    judges.iter().fold(row().gap(1.), |r, pick| {
        let tile = row().w(w).h(h).center().radius(3.);
        r.child(match pick {
            None => tile.child(label("–", 13., 620., c.text_base)),
            Some((n, of)) => {
                let tile = tile.fill(c.bg_base.mix(c.text_strong, if dark { 0.07 } else { 0.06 }));
                match (n, of) {
                    (0, 1) => tile,
                    (_, 1) => tile.child(rune::icon(&oc::icons::CHECK, 14.).color(c.text_strong)),
                    _ => tile.child(label(n.to_string(), 13., 620., c.text_strong)),
                }
            }
        })
    })
}

pub struct Subject {
    pub tag: Tag,
    /// Told apart by this when another subject has the same models and efforts.
    pub twin: Option<String>,
    /// Which judges share the model's family.
    pub related: Vec<bool>,
}
impl Subject {
    fn title(&self) -> String {
        match &self.twin {
            Some(key) => format!("{} · {key}", self.tag.title()),
            None => self.tag.title(),
        }
    }
    fn head(&self, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let under = self.related.iter().fold(row().gap(1.), |r, same| {
            r.child(
                el().w(TILE.0)
                    .h(2.)
                    .fill(if *same { c.text_base } else { c.bg_base }),
            )
        });
        let mut head = self.tag.column(w - 2., dark);
        if let Some(key) = &self.twin {
            head = head.child(
                label(key, 11.5, 500., c.text_base)
                    .w_full()
                    .align(Align::Center)
                    .wrap_anywhere(),
            );
        }
        let mut full = self.tag.full();
        if let Some(key) = &self.twin {
            full = format!("{full} · {key}");
        }
        col()
            .w(w)
            .min_h(44.)
            .center()
            .justify_end()
            .gap(4.)
            .role("button")
            .focusable(true)
            .label(full.clone())
            .on_press(move |s: &mut State| s.show_detail(&full))
            .child(head)
            .child(under)
    }
}

pub struct Line {
    pub name: String,
    /// One per subject, in column order, with what it says aloud.
    pub cells: Vec<(El, String)>,
    pub route: String,
}

const SIDE: f32 = 80.;
/// A little wider, because scores slide right up to it.
const PINNED: f32 = 88.;
#[derive(Debug, PartialEq)]
enum Layout {
    /// Names beside the scores, or above them where that leaves too little room.
    Beside(f32),
    Above(f32),
    /// Names stay put and the scores swipe sideways.
    Swipe(f32),
}
/// `least` is the narrowest column that keeps its scores and heading whole.
fn layout(subjects: usize, least: f32, w: f32) -> Layout {
    let n = subjects.max(1) as f32;
    let room = w - SIDE;
    if room / n >= least {
        Layout::Beside(room / n)
    } else if w / n >= least {
        Layout::Above(w / n)
    } else {
        // Half a column at the edge shows that more follow.
        let room = w - PINNED;
        let whole = (room / least - 0.5).floor().max(1.);
        Layout::Swipe((room / (whole + 0.5)).max(least))
    }
}

/// Measures down the side, subjects across the top. Any number of either.
pub fn grid(subjects: &[Subject], lines: Vec<Line>, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let judges = subjects.first().map_or(0, |s| s.related.len());
    let least = subjects
        .iter()
        .map(|s| s.tag.least() + 2.)
        .fold(5. + judges as f32 * (TILE.0 + 1.), f32::max);
    let layout = layout(subjects.len(), least, w);
    let (Layout::Beside(each) | Layout::Above(each) | Layout::Swipe(each)) = layout;
    let heads = subjects
        .iter()
        .fold(row().items_end(), |r, s| r.child(s.head(each, dark)));
    let spoken = |line: &Line| {
        let said = subjects.iter().zip(&line.cells);
        let said = said.map(|(s, (_, said))| format!("{}: {said}", s.title()));
        std::iter::once(line.name.clone())
            .chain(said)
            .collect::<Vec<_>>()
            .join(". ")
    };
    let name = |line: &Line| label(&line.name, 13., 560., c.text_strong);
    if let Layout::Swipe(_) = layout {
        let all = each * subjects.len() as f32;
        let mut names = col().w(PINNED).child(rule(dark));
        let mut body = col().w(all).child(heads.pb(3.)).child(rule(dark));
        for line in lines {
            // Both halves of a row need one height, so allow for a name that wraps.
            let h = 44_f32.max(10. + 18. * (line.name.chars().count() as f32 / 9.).ceil());
            let left = link(&spoken(&line), line.route.clone()).h(h).child(
                row()
                    .h(h)
                    .center_y()
                    .child(name(&line).w(PINNED - 6.).wrap()),
            );
            let route = line.route;
            // The name beside it already says and opens the same thing.
            let mut cells = row()
                .w(all)
                .h(h)
                .a11y_hidden()
                .on_press(move |_: &mut State| crate::navigate(&route, false));
            for (cell, _) in line.cells {
                cells = cells.child(row().w(each).h(h).center().child(cell));
            }
            names = names.child(left).child(rule(dark));
            body = body.child(cells).child(rule(dark));
        }
        let hint = format!("{} setups · swipe for more", subjects.len());
        return col()
            .w_full()
            .child(
                row()
                    .w_full()
                    .center_y()
                    .justify_end()
                    .gap(4.)
                    .pb(6.)
                    .child(label(hint, 12., 500., c.text_base))
                    .child(rune::icon(&oc::icons::ARROW_RIGHT, 14.).color(c.text_base)),
            )
            .child(
                row().w_full().items_end().child(names).child(
                    col()
                        .key("score-profile")
                        .w(w - PINNED)
                        .scroll_x()
                        .scroll_edge_fade(18.)
                        .child(body),
                ),
            );
    }
    let above = matches!(layout, Layout::Above(_));
    let side = if above { 0. } else { SIDE };
    let mut out = col()
        .w_full()
        .child(row().pb(3.).pl(side).child(heads))
        .child(rule(dark));
    for line in lines {
        let (name, spoken) = (name(&line), spoken(&line));
        let cells = line.cells.into_iter().fold(row(), |r, (cell, _)| {
            r.child(row().w(each).center().child(cell))
        });
        let body = if above {
            col()
                .w_full()
                .py(7.)
                .gap(3.)
                .child(name.w_full().wrap())
                .child(cells)
        } else {
            row()
                .w_full()
                .min_h(44.)
                .py(4.)
                .center_y()
                .child(name.w(side).wrap())
                .child(cells)
        };
        out = out
            .child(link(&spoken, line.route).child(body))
            .child(rule(dark));
    }
    out
}
/// Which place in a cell is whose, then only the marks that appear.
pub fn key(judges: &[Tag], shown: &[Opinion], differ: bool, absent: bool, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut out = row().w_full().flex_wrap().center_y().gap(10.).py(8.);
    for (i, judge) in judges.iter().enumerate() {
        let places = (0..judges.len()).fold(row().gap(1.), |r, k| {
            r.child(el().w(6.).h(12.).radius(1.).fill(if i == k {
                c.text_strong
            } else {
                c.border_weak
            }))
        });
        out = out.child(
            row()
                .center_y()
                .gap(5.)
                .shrink()
                .child(places)
                .child(judge.button(dark)),
        );
    }
    let mut item = |mark: El, text: &str| {
        let entry = row()
            .center_y()
            .gap(4.)
            .child(mark)
            .child(label(text, 12., 500., c.text_base));
        out = std::mem::replace(&mut out, el()).child(entry);
    };
    if differ {
        item(
            el().w(12.)
                .h(12.)
                .radius(3.)
                .border(2., c.warning.fg.mix(c.text_strong, 0.2)),
            "Judges differ",
        );
    }
    if shown.iter().any(|o| o.same_family) {
        item(el().w(12.).h(2.).fill(c.text_base), "Same family");
    }
    if shown.iter().any(|o| o.unproven) {
        item(
            el().w(5.).h(5.).radius(3.).fill(c.warning.fg),
            "Unproven, not counted",
        );
    }
    if shown.iter().any(|o| o.score == Score::CantTell) {
        item(label("?", 13., 620., c.text_base), "Can’t tell");
    }
    if absent {
        item(label("–", 13., 620., c.text_base), "No review");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scores_read_exactly_and_gaps_never_read_as_low() {
        let text = |score| {
            let o = Opinion {
                score,
                same_family: false,
                unproven: false,
            };
            (o.text(), o.spoken())
        };
        assert_eq!(text(Score::Given(4.)).0, "4");
        assert_eq!(text(Score::Given(3.25)).0, "3.2");
        assert_eq!(text(Score::CantTell), ("?".into(), "can’t tell".into()));
        assert_eq!(text(Score::Unproven(Some(2.))).0, "2");
        assert_eq!(text(Score::Unproven(None)).0, "–");
        assert_eq!(text(Score::Missing), ("–".into(), "no score".into()));
    }
    #[test]
    fn a_grid_swipes_only_when_its_columns_would_overlap() {
        // Three judges need 59. Page widths are those at 320, 390 and 1280 px.
        for (n, w) in [(4, 300.), (5, 300.), (5, 354.), (8, 504.)] {
            assert_eq!(layout(n, 59., w), Layout::Above(w / n as f32));
        }
        assert_eq!(layout(7, 59., 504.), Layout::Beside(424. / 7.));
        for (n, least, w) in [
            (7, 59., 300.),
            (8, 59., 300.),
            (8, 59., 354.),
            (8, 77., 504.),
        ] {
            let Layout::Swipe(each) = layout(n, least, w) else {
                panic!("{n} columns can't fit in {w}")
            };
            assert!(each >= least);
            // Half a column shows at the edge, and there is more to reach.
            assert!((((w - PINNED) / each).fract() - 0.5).abs() < 0.01);
            assert!(each * n as f32 > w - PINNED);
        }
    }
}
