use crate::{
    State,
    identity::Model,
    label,
    questions::prose,
    rule,
    table::{Header, Table},
};
use rune::{Color, El, Icon, col, el, icon, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Index {
    warning: String,
    #[serde(rename = "rosterError")]
    roster_error: Option<String>,
    audits: Vec<Summary>,
    roster: Vec<Member>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    display_date: String,
    cost: String,
    applied: usize,
    scheduled: usize,
    rejected: usize,
    impact: Option<Impact>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Impact {
    votes_kept: usize,
    questions_needing_evidence: usize,
}
#[derive(Deserialize)]
struct Member {
    role: String,
    #[serde(flatten)]
    model: Model,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    #[serde(flatten)]
    summary: Summary,
    roster: Vec<Member>,
    roster_title: String,
    groups: Vec<Group>,
    outcome: String,
}
#[derive(Deserialize)]
struct Group {
    title: String,
    status: String,
    rows: Vec<Proposal>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proposal {
    title: String,
    kind: String,
    area: String,
    trigger: Option<String>,
    summary: String,
    why: String,
    challenge: String,
    check: String,
    citations: Vec<String>,
    raised_by: Vec<Member>,
    auditor_count: usize,
    retirement: Retirement,
}
#[derive(Deserialize)]
struct Retirement {
    votes: usize,
    reviews: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Day {
    display_date: String,
    awaiting: usize,
    votes: usize,
    reviews: usize,
    usd: f64,
    rows: Vec<Change>,
}
#[derive(Deserialize)]
struct Change {
    title: String,
    claim: String,
    result: String,
    label: String,
    retirement: Cost,
}
#[derive(Deserialize)]
struct Cost {
    votes: usize,
    reviews: usize,
    usd: f64,
}

pub(crate) static CLOCK: Icon = Icon {
    name: "schedule-clock",
    view: 16.,
    body: r#"<g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><path d="M8 3.5V8L11 10"/></g>"#,
};
static CONFIRMED: Icon = Icon {
    name: "confirmed",
    view: 16.,
    body: r#"<g fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6.2"/><path d="M5 8.2L7.2 10.4L11 6"/></g>"#,
};
static WAIT: Icon = Icon {
    name: "recheck-wait",
    view: 16.,
    body: r#"<path d="M2 2H14M2 14H14M4 2V4L12 12V14M12 2V4L4 12V14" stroke="currentColor" stroke-width="1.3" fill="none"/>"#,
};
pub(crate) static UP: Icon = Icon {
    name: "collapse-row",
    view: 16.,
    body: r#"<path d="M4 10L8 6L12 10" stroke="currentColor" fill="none"/>"#,
};
static RING: Icon = Icon {
    name: "prose-only",
    view: 16.,
    body: r#"<circle cx="8" cy="8" r="5" stroke="currentColor" stroke-width="2" fill="none"/>"#,
};

pub(crate) fn tone(key: &str, dark: bool) -> Color {
    let c = &oc::kit(dark).c;
    match key {
        "verified" | "held" | "applied" => c.success.fg,
        "scheduled" => c.info.fg,
        "wrong" | "rejected" | "didn't hold" | "confirmed" => c.danger.fg,
        "overstated" | "awaiting" | "pending" => c
            .warning
            .fg
            .mix(c.text_strong, if dark { 0. } else { 0.58 }),
        _ => c.text_base,
    }
    .mix(c.text_strong, 0.22)
}
pub(crate) fn mark(key: &str, dark: bool) -> El {
    let glyph = match key {
        "verified" | "held" | "applied" => &oc::icons::CHECK,
        "scheduled" => &CLOCK,
        "wrong" | "rejected" | "didn't hold" => &oc::icons::CLOSE,
        "confirmed" => &CONFIRMED,
        "overstated" => &oc::icons::WARNING,
        "awaiting" | "pending" => &WAIT,
        "reverted" => &oc::icons::ARROW_LEFT,
        _ => &RING,
    };
    icon(
        glyph,
        if matches!(key, "scheduled" | "awaiting" | "confirmed") {
            16.
        } else {
            21.
        },
    )
    .color(tone(key, dark))
}
fn line() -> El {
    row().w_full().center_y().justify_between()
}
fn title(name: &str, dark: bool) -> El {
    label(name, 23., 690., oc::kit(dark).c.text_strong)
}
pub(crate) fn chip(text: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row()
        .radius(5.)
        .fill(
            c.bg_base
                .mix(c.text_strong, if dark { 0.08 } else { 0.055 }),
        )
        .px(6.)
        .py(3.)
        .child(
            label(text, 13., 550., c.text_strong)
                .shrink()
                .wrap_anywhere(),
        )
}
pub(crate) fn badge(key: &str, text: &str, dark: bool) -> El {
    let ink = tone(key, dark);
    row()
        .center_y()
        .gap(3.)
        .radius(5.)
        .px(5.)
        .py(2.)
        .fill(oc::kit(dark).c.bg_base.mix(ink, 0.09))
        .child(mark(key, dark))
        .child(label(text, 12., 550., ink).shrink().wrap_anywhere())
}
fn members<'a>(people: impl Iterator<Item = &'a Member>, dark: bool) -> El {
    people.fold(row().gap(6.).flex_wrap(), |r, m| {
        r.child(m.model.tag().button(dark))
    })
}
pub(crate) fn legend<'a>(models: impl Iterator<Item = &'a Model>, dark: bool) -> El {
    let levels = models.map(|m| m.effort.as_str()).collect::<Vec<_>>();
    let keys = [
        ("high", "H high"),
        ("xhigh", "XH extra high"),
        ("max", "Max maximum"),
        ("medium", "M medium"),
        ("low", "L low"),
        ("unspecified", "? unspecified"),
    ]
    .into_iter()
    .filter_map(|(k, v)| levels.contains(&k).then_some(v))
    .collect::<Vec<_>>();
    if keys.is_empty() {
        return el();
    }
    label(
        format!("Effort: {}", keys.join(" · ")),
        12.,
        480.,
        oc::kit(dark).c.text_base,
    )
    .w_full()
    .wrap()
}
fn roster(mut page: El, name: &str, team: &[Member], dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(
        label(name, 16., 620., c.text_strong)
            .pt(15.)
            .pb(9.)
            .w_full()
            .wrap_anywhere(),
    );
    if team.is_empty() {
        return page.child(prose("No auditors configured", dark));
    }
    page = page.child(
        members(team.iter().filter(|m| m.role == "auditor"), dark)
            .w_full()
            .pb(4.),
    );
    for m in team.iter().filter(|m| m.role != "auditor") {
        page = page.child(
            row()
                .w_full()
                .center_y()
                .pt(6.)
                .child(
                    label(
                        if m.role == "checker" {
                            "Citation check"
                        } else {
                            "Challenger"
                        },
                        13.,
                        460.,
                        c.text_base,
                    )
                    .w(105.),
                )
                .child(m.model.tag().button(dark).shrink()),
        )
    }
    page.child(legend(team.iter().map(|m| &m.model), dark).pt(10.).pb(14.))
        .child(rule(dark))
}
fn summary(a: &Summary, linked: bool, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut top = row()
        .w_full()
        .center_y()
        .gap(6.)
        .child(if linked {
            label(&a.display_date, 18., 650., c.text_strong)
        } else {
            title(&a.display_date, dark)
        })
        .child(el().grow(1.))
        .child(label(&a.cost, 15., 600., c.text_strong));
    if linked {
        top = top.child(crate::evals::arrow(dark))
    }
    let mut block = col().w_full().pt(18.).pb(16.).child(top);
    let mut strip = row().w_full().gap(3.).pt(13.);
    let mut keys = line().pt(9.).flex_wrap();
    for (key, n, name) in [
        ("applied", a.applied, "Applied"),
        ("scheduled", a.scheduled, "Scheduled"),
        ("rejected", a.rejected, "Rejected"),
    ] {
        let ink = tone(key, dark);
        if n > 0 {
            strip = strip.child(el().grow(n as f32).h(8.).radius(2.).fill(ink))
        }
        keys = keys.child(row().center_y().gap(2.).child(mark(key, dark)).child(label(
            format!("{n} {name}"),
            13.,
            560.,
            ink,
        )))
    }
    block = block.child(strip).child(keys);
    if let Some(i) = &a.impact {
        let metric = |n: usize, t: &str| {
            row()
                .center_y()
                .gap(4.)
                .child(label(n.to_string(), 13., 660., c.text_strong))
                .child(label(t, 13., 450., c.text_base))
        };
        block = block.child(
            line()
                .pt(12.)
                .flex_wrap()
                .child(metric(i.votes_kept, "votes kept"))
                .child(metric(
                    i.questions_needing_evidence,
                    if i.questions_needing_evidence == 1 {
                        "question needs evidence"
                    } else {
                        "questions need evidence"
                    },
                )),
        );
    } else {
        block = block.child(prose("Audit in progress", dark))
    }
    block
}
pub fn list(mut page: El, index: &Index, dark: bool) -> El {
    let link = crate::button("Changes")
        .on_press(|_: &mut State| crate::navigate("changes", false))
        .child(label("Changes", 14., 560., tone("scheduled", dark)))
        .child(crate::evals::arrow(dark));
    page = page.child(line().pt(9.).child(title("Audits", dark)).child(link));
    if !index.warning.is_empty() {
        page = page.child(prose(&index.warning, dark))
    }
    if index.audits.is_empty() {
        page = page.child(prose("No audits yet", dark))
    }
    for a in &index.audits {
        let mut description = format!(
            "{}, {}, {} applied, {} scheduled, {} rejected",
            a.display_date, a.cost, a.applied, a.scheduled, a.rejected
        );
        if let Some(i) = &a.impact {
            description.push_str(&format!(
                ", {} votes kept, {} questions need evidence",
                i.votes_kept, i.questions_needing_evidence
            ));
        }
        page = page
            .child(
                crate::link(&description, format!("audit-report/{}", a.id))
                    .child(summary(a, true, dark)),
            )
            .child(rule(dark))
    }
    if let Some(error) = &index.roster_error {
        return page.child(prose(error, dark));
    }
    roster(page, "Current auditors", &index.roster, dark)
}
fn toggle(key: usize, name: &str, status: &str, open: bool, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let text = label(name, 14.5, 580., c.text_strong).grow(1.);
    row()
        .w_full()
        .center_y()
        .gap(6.)
        .min_h(46.)
        .py(9.)
        .role("button")
        .focusable(true)
        .label(format!("{status}: {name}"))
        .expanded(open)
        .on_press(move |s: &mut State| s.group = if open { None } else { Some(key) })
        .child(row().center().w(20.).child(mark(status, dark)))
        .child(if open {
            text.wrap_anywhere()
        } else {
            text.truncate_fade()
        })
        .child(icon(if open { &UP } else { &oc::icons::CHEVRON_DOWN }, 18.).color(c.text_base))
}
fn details(mut page: El, p: &Proposal, status: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(
        row()
            .w_full()
            .gap(6.)
            .pl(26.)
            .flex_wrap()
            .child(chip(&p.kind, dark))
            .child(chip(&p.area, dark)),
    );
    if let Some(trigger) = &p.trigger {
        page = page.child(
            row()
                .w_full()
                .pt(6.)
                .child(badge("scheduled", trigger, dark).shrink()),
        )
    }
    for (name, value) in [
        (
            if status == "applied" {
                "What changed"
            } else {
                "Proposal"
            },
            &p.summary,
        ),
        ("Why", &p.why),
        ("Challenge", &p.challenge),
    ] {
        page = page
            .child(label(name, 14., 620., c.text_strong).pt(12.))
            .child(prose(value, dark))
    }
    if p.retirement.votes + p.retirement.reviews > 0 {
        page = page.child(prose(
            &format!(
                "Would retire {} votes · {} reviews",
                p.retirement.votes, p.retirement.reviews
            ),
            dark,
        ))
    }
    page = page.child(
        line()
            .pt(10.)
            .child(label("Evidence", 14., 620., c.text_strong))
            .child(badge(&p.check, &p.check, dark)),
    );
    for citation in &p.citations {
        page = page.child(prose(citation, dark))
    }
    let count = p.raised_by.len();
    let mut dots = row().gap(4.).center_y();
    for i in 0..p.auditor_count {
        dots = dots.child(if i < count {
            el().w(7.).h(7.).radius(4.).fill(c.text_strong)
        } else {
            icon(&RING, 9.).color(c.text_base)
        })
    }
    page.child(
        line()
            .pt(10.)
            .pb(7.)
            .flex_wrap()
            .child(label("Raised by", 14., 620., c.text_strong))
            .child(dots.child(label(
                format!("{count} of {}", p.auditor_count),
                12.,
                500.,
                c.text_base,
            ))),
    )
    .child(members(p.raised_by.iter(), dark).w_full().pb(16.))
}
pub fn report(page: El, report: &Report, s: &State, dark: bool) -> El {
    let mut page = roster(
        page.child(summary(&report.summary, false, dark))
            .child(rule(dark)),
        &report.roster_title,
        &report.roster,
        dark,
    );
    if report.groups.is_empty() {
        return page.child(prose(&report.outcome, dark));
    }
    let mut key = 0;
    for g in &report.groups {
        page = page.child(
            label(&g.title, 13., 600., tone(&g.status, dark))
                .pt(13.)
                .pb(2.),
        );
        for p in &g.rows {
            let open = s.group == Some(key);
            page = page.child(toggle(key, &p.title, &g.status, open, dark));
            if open {
                page = details(page, p, &g.status, dark)
            }
            page = page.child(rule(dark));
            key += 1;
        }
    }
    page
}
pub fn changes(mut page: El, days: &[Day], s: &State, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(title("Changes", dark).pt(18.));
    if days.is_empty() {
        return page.child(prose("No changes yet", dark));
    }
    let mut key = 0;
    for day in days {
        let mut head =
            line()
                .pt(15.)
                .flex_wrap()
                .child(label(&day.display_date, 16., 620., c.text_strong));
        if day.awaiting > 0 {
            head = head.child(badge(
                "awaiting",
                &format!(
                    "{} awaiting {}",
                    day.awaiting,
                    if day.awaiting == 1 { "check" } else { "checks" }
                ),
                dark,
            ))
        }
        let mut totals = line().pt(14.).pb(15.).flex_wrap();
        for (name, n) in [
            ("Votes retired", day.votes.to_string()),
            ("Reviews retired", day.reviews.to_string()),
            ("Regrade cost", format!("${:.2}", day.usd)),
        ] {
            totals = totals.child(
                col()
                    .gap(3.)
                    .child(label(n, 19., 640., c.text_strong))
                    .child(label(name, 12., 480., c.text_base)),
            )
        }
        page = page.child(head).child(totals).child(rule(dark));
        for change in &day.rows {
            let open = s.group == Some(key);
            page = page.child(toggle(key, &change.title, &change.result, open, dark));
            if open {
                let r = &change.retirement;
                page = page.child(
                    col()
                        .w_full()
                        .pl(26.)
                        .pb(14.)
                        .child(
                            line()
                                .flex_wrap()
                                .child(label("Claim to check", 14., 620., c.text_strong))
                                .child(badge(&change.result, &change.label, dark)),
                        )
                        .child(prose(&change.claim, dark))
                        .child(
                            line()
                                .pt(6.)
                                .flex_wrap()
                                .child(label(
                                    format!("Retired: {} votes · {} reviews", r.votes, r.reviews),
                                    12.,
                                    500.,
                                    c.text_base,
                                ))
                                .child(label(format!("${:.2}", r.usd), 13., 550., c.text_base)),
                        ),
                )
            }
            page = page.child(rule(dark));
            key += 1;
        }
    }
    page
}
#[derive(Deserialize)]
pub struct Baseline {
    title: String,
    draws: String,
    judges: Vec<Judge>,
    controls: Vec<Control>,
    pending: bool,
}
#[derive(Deserialize)]
struct Judge {
    #[serde(flatten)]
    model: Model,
    cost: String,
    invalid: Invalid,
}
#[derive(Deserialize)]
struct Invalid {
    errors: usize,
    n: usize,
}
#[derive(Deserialize)]
struct Control {
    label: String,
    observations: Vec<Observation>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Observation {
    passes: usize,
    misses: usize,
    prose_only: usize,
    pending: usize,
    n: usize,
}
fn symbol(kind: &str, dark: bool) -> El {
    match kind {
        "Pass" => el().w(10.).h(10.).radius(5.).fill(tone("applied", dark)),
        "Miss" => mark("wrong", dark),
        "In prose only" => icon(&RING, 15.).color(tone("overstated", dark)),
        _ => mark("pending", dark),
    }
}
fn marks(o: &Observation, width: f32, dark: bool, control: &str, judge: &str) -> El {
    let c = &oc::kit(dark).c;
    let mut cell = row().center().w(width).role("cell").label(format!(
        "{control}, {judge}: {} pass, {} miss, {} in prose only, {} pending",
        o.passes, o.misses, o.prose_only, o.pending
    ));
    if o.n == 0 {
        return cell.child(label("—", 14., 450., c.text_base));
    }
    for (name, n) in [
        ("Pass", o.passes),
        ("Miss", o.misses),
        ("In prose only", o.prose_only),
        ("Pending", o.pending),
    ] {
        if n == 0 {
            continue;
        }
        if o.n > 5 {
            cell = cell
                .child(symbol(name, dark))
                .child(label(n.to_string(), 13., 560., c.text_strong).pr(4.))
        } else {
            for _ in 0..n {
                cell = cell.child(row().w(17.).center().child(symbol(name, dark)))
            }
        }
    }
    cell
}
pub fn baseline(mut page: El, data: &Option<Baseline>, s: &State, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    page = page.child(title("Reference checks", dark).pt(18.));
    let Some(data) = data else {
        return page.child(prose("No reference checks yet", dark));
    };
    page = page.child(
        line()
            .pt(13.)
            .flex_wrap()
            .child(label(&data.title, 15., 600., c.text_strong))
            .child(label(&data.draws, 12., 480., c.text_base)),
    );
    let mut key = line().py(15.).flex_wrap();
    for name in ["Pass", "Miss", "In prose only", "Pending"] {
        if name == "Pending" && !data.pending {
            continue;
        }
        key = key.child(
            row()
                .gap(4.)
                .center_y()
                .child(symbol(name, dark))
                .child(label(name, 12., 540., c.text_strong)),
        )
    }
    let max_n = data
        .controls
        .iter()
        .flat_map(|r| r.observations.iter().map(|o| o.n))
        .max()
        .unwrap_or(0);
    let min = if max_n > 5 {
        230.
    } else {
        (max_n as f32 * 17. + 6.).max(52.)
    };
    let headers = data
        .judges
        .iter()
        .map(|j| {
            let m = &j.model;
            Header::model(m.tag(), "", min)
        })
        .collect();
    let mut grid = Table::new(s, w, 123., "Control", headers, dark);
    let left = |name: &str| {
        row()
            .h(47.)
            .center_y()
            .child(label(name, 13., 470., c.text_strong))
    };
    for control in &data.controls {
        grid.custom(left(&control.label), 47., |i, width, judge| {
            marks(&control.observations[i], width, dark, &control.label, judge)
        })
    }
    grid.custom(left("Invalid answers"), 47., |i, width, _| {
        let r = &data.judges[i].invalid;
        row().center().w(width).child(label(
            format!("{}/{}", r.errors, r.n),
            13.,
            560.,
            if r.errors > 0 {
                tone("wrong", dark)
            } else {
                c.text_base
            },
        ))
    });
    page = page
        .child(key)
        .child(grid.view("reference-grid"))
        .child(prose("Draws can repeat an example. Too few to rank judges.", dark).mt(12.))
        .child(
            line()
                .pt(17.)
                .pb(9.)
                .child(label("Judges", 16., 640., c.text_strong))
                .child(label("Cost", 12., 500., c.text_base)),
        )
        .child(rule(dark));
    for j in &data.judges {
        page = page
            .child(
                line()
                    .py(10.)
                    .child(j.model.tag().button(dark).shrink())
                    .child(label(&j.cost, 14., 540., c.text_strong)),
            )
            .child(rule(dark))
    }
    page.child(legend(data.judges.iter().map(|j| &j.model), dark).pt(10.))
}

#[derive(Deserialize)]
pub struct Development {
    draws: Option<usize>,
    limitation: String,
    checks: Vec<Check>,
}
#[derive(Deserialize)]
struct Check {
    label: String,
    #[serde(flatten)]
    counts: Observation,
}
#[derive(Deserialize)]
pub struct Tendencies {
    agreement: Vec<Agreement>,
}
#[derive(Deserialize)]
struct Agreement {
    model: String,
    yes: usize,
    n: usize,
}

impl Observation {
    fn outcomes(&self) -> String {
        [
            (self.passes, "passed"),
            (self.misses, "missed"),
            (self.prose_only, "in prose only"),
            (self.pending, "pending"),
        ]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, text)| format!("{n} {text}"))
        .collect::<Vec<_>>()
        .join(" · ")
    }
}

fn responses(j: &crate::api::Calibration) -> String {
    if j.requests == 0 {
        return "No responses".into();
    }
    format!(
        "{} valid · {} invalid of {}",
        j.valid, j.invalid, j.requests
    )
}

pub fn reliability(mut page: El, audit: &crate::api::Audit, s: &State, dark: bool) -> El {
    use crate::{
        Tag,
        questions::{chevron, heading, note},
    };
    let c = &oc::kit(dark).c;
    page = page.child(heading("Judge responses", dark));
    for (key, j) in audit.judges.iter().enumerate() {
        let tag = Tag::display(&j.display_name, &j.model);
        let d = &j.development;
        let sample = match d.draws {
            None => "Checks unavailable".into(),
            Some(1) => "1 check draw".into(),
            Some(n) => format!("{n} check draws"),
        };
        let counts = responses(j);
        let open = s.group == Some(key);
        page = page
            .child(
                line()
                    .gap(8.)
                    .child(tag.button(dark))
                    .child(note(sample.clone(), dark)),
            )
            .child(
                crate::button(&format!("Judge checks: {}, {counts}, {sample}", tag.full()))
                    .expanded(open)
                    .w_full()
                    .on_press(move |s: &mut State| s.group = (!open).then_some(key))
                    .child(
                        line()
                            .child(label(counts, 14., 560., c.text_strong))
                            .child(chevron(open, dark)),
                    ),
            );
        if open {
            let limitation = if d.draws.is_some() {
                "Draws can repeat the same example. The number of distinct examples is unknown."
            } else {
                &d.limitation
            };
            page = page
                .child(label("Development checks", 15., 620., c.text_strong))
                .child(prose(limitation, dark));
            for check in &d.checks {
                let o = &check.counts;
                let unit = if o.n == 1 { "draw" } else { "draws" };
                page = page
                    .child(
                        line()
                            .pt(7.)
                            .child(label(&check.label, 14., 560., c.text_strong))
                            .child(note(format!("{} {unit}", o.n), dark)),
                    )
                    .child(note(o.outcomes(), dark).w_full().wrap());
            }
            if d.checks
                .iter()
                .any(|r| r.counts.prose_only != 0 || r.counts.pending != 0)
            {
                page = page.child(prose(
                    "Prose only: confirmed in the reasoning. Pending: awaiting review.",
                    dark,
                ));
            }
            page = page.child(label("Pair vote agreement", 15., 620., c.text_strong).pt(14.));
            let mut measured = false;
            for peer in &j.tendencies.agreement {
                if peer.n > 0 {
                    measured = true;
                    page = page.child(
                        line()
                            .gap(8.)
                            .child(Tag::raw(&peer.model).button(dark))
                            .child(note(format!("{} / {}", peer.yes, peer.n), dark)),
                    );
                }
            }
            page = page.child(prose(
                if measured {
                    "Matching votes include ties. Agreement alone cannot establish correctness."
                } else {
                    "Unavailable · no matched votes"
                },
                dark,
            ));
        }
        page = page.child(rule(dark).mb(7.));
    }
    page
}

#[test]
fn audit_distinguishes_unavailable_checks_from_unresolved_draws() {
    let audit: crate::api::Audit = serde_json::from_str(r#"{"judges":[
        {"model":"demo/a#high","displayName":"A · high","requests":3,"valid":2,"invalid":1,
         "development":{"draws":2,"distinctControls":null,"limitation":"Repeat draws",
           "checks":[{"label":"False claim","passes":0,"misses":0,"proseOnly":1,"pending":1,"n":2}]},
         "tendencies":{"agreement":[{"model":"demo/b#high","yes":0,"n":2}]}},
        {"model":"demo/b#high","displayName":"B · high","requests":0,"valid":0,"invalid":0,
         "development":{"draws":null,"distinctControls":null,"limitation":"Unavailable","checks":[]},
         "tendencies":{"agreement":[]}}
    ]}"#).unwrap();
    let a = &audit.judges[0];
    assert_eq!(responses(a), "2 valid · 1 invalid of 3");
    assert_eq!(
        a.development.checks[0].counts.outcomes(),
        "1 in prose only · 1 pending"
    );
    assert_eq!(responses(&audit.judges[1]), "No responses");
    assert_eq!(audit.judges[1].development.draws, None);
}
