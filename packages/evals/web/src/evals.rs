use crate::{
    State, button, label, link, navigate,
    questions::{heading, money},
    rule, run_date,
    table::{Header, Table},
};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub default_judge_panel: Option<String>,
    case_count: usize,
    clean_count: usize,
    defect_count: usize,
    covered_cells: usize,
    total_cells: usize,
    latest_run_id: Option<String>,
    cost: Spend,
    setup_count: usize,
    question_count: usize,
}
#[derive(Deserialize)]
pub struct Spend {
    usd: Option<f64>,
    partial: bool,
    billing: crate::api::Billing,
}
impl Spend {
    fn text(&self) -> String {
        let approx = if matches!(
            self.billing,
            crate::api::Billing::Subscription | crate::api::Billing::Mixed
        ) {
            "≈ "
        } else {
            ""
        };
        format!(
            "{approx}{}{}",
            money(self.usd),
            if self.partial { "*" } else { "" }
        )
    }
}
#[derive(Deserialize)]
pub struct Definition {
    #[serde(flatten)]
    summary: Summary,
    process: Vec<String>,
    cases: Vec<Case>,
    setups: Vec<Setup>,
    coverage: Vec<Cell>,
    questions: Vec<Question>,
    runs: Vec<crate::api::Run>,
}
#[derive(Deserialize)]
struct Case {
    id: String,
    kind: Option<CaseKind>,
    prompt: String,
    refs: Vec<String>,
    checks: Vec<String>,
    rubric: Option<Rubric>,
    #[serde(rename = "answerKeyVersion")]
    answer_key_version: Option<String>,
    expect: Option<Key>,
}
#[derive(Deserialize)]
struct Key {
    kind: CaseKind,
    provisional: bool,
    defects: Vec<Finding>,
    acceptable: Vec<Finding>,
}
#[derive(Deserialize)]
struct Finding {
    description: String,
}
#[derive(Deserialize)]
struct Rubric {
    criteria: Vec<String>,
    notes: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    #[serde(default)]
    model: String,
    id: String,
    display_name: String,
    axes: Axes,
}
#[derive(Deserialize)]
struct Axes {
    skill: Option<String>,
}
impl Setup {
    fn skill(&self) -> &str {
        self.axes.skill.as_deref().unwrap_or("—")
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cell {
    case_id: String,
    variant_id: String,
    completed: usize,
}
#[derive(Deserialize)]
struct Question {
    id: String,
    title: String,
}
pub fn case_name(id: &str) -> String {
    crate::id_name(id)
}
pub(super) fn arrow(dark: bool) -> El {
    rune::icon(&oc::icons::CHEVRON_RIGHT, 18.).color(oc::kit(dark).c.text_base)
}
fn line(a: &str, b: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row()
        .w_full()
        .gap(5.)
        .center_y()
        .child(label(a, 13.5, 500., c.text_strong).grow(1.).shrink().wrap())
        .child(label(b, 13.5, 500., c.text_base))
}
pub fn clock(text: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row()
        .gap(5.)
        .center_y()
        .shrink()
        .child(rune::icon(&crate::audits::CLOCK, 15.).color(c.text_base))
        .child(label(text, 13., 500., c.text_base).shrink().wrap_anywhere())
}
fn coverage(d: &Summary, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let fraction = if d.total_cells == 0 {
        "—".into()
    } else {
        format!("{}/{}", d.covered_cells, d.total_cells)
    };
    let ratio = d.covered_cells as f32 / d.total_cells.max(1) as f32;
    col()
        .w_full()
        .gap(5.)
        .child(line("Coverage", &format!("{fraction} combinations"), dark))
        .child(
            row()
                .w(w)
                .h(5.)
                .radius(3.)
                .fill(c.border_weak)
                .child(el().h(5.).radius(3.).w(w * ratio.min(1.)).fill(c.info.fg)),
        )
}
pub fn counts(items: &[String], dark: bool) -> El {
    let c = &oc::kit(dark).c;
    items
        .iter()
        .fold(crate::questions::line().gap(5.).flex_wrap(), |r, t| {
            r.child(label(t, 13., 520., c.text_base))
        })
}
fn trial_progress(completed: usize, planned: usize) -> String {
    format!("{completed}/{}", count(planned, "trial"))
}

#[test]
fn trial_progress_keeps_the_planned_denominator() {
    assert_eq!(trial_progress(0, 1), "0/1 trial");
    assert_eq!(trial_progress(2, 12), "2/12 trials");
    assert_eq!(trial_progress(12, 12), "12/12 trials");
}

pub fn run_counts(r: &crate::api::Run, dark: bool) -> El {
    counts(
        &[
            count(r.variants.len(), "setup"),
            trial_progress(r.completed_trials, r.total_trials),
        ],
        dark,
    )
}
fn count(n: usize, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}
pub fn list(mut page: El, items: &[Summary], w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if items.is_empty() {
        return page.child(label("No experiments yet", 16., 500., c.text_base).pt(22.));
    }
    for s in items {
        let date = s
            .latest_run_id
            .as_deref()
            .and_then(run_date)
            .unwrap_or_else(|| "—".into());
        let cases = count(s.case_count, "case");
        let setups = count(s.setup_count, "setup");
        let questions = count(s.question_count, "question");
        // Only reviews have cases with a planted defect, or without one.
        let kinds = if s.defect_count + s.clean_count == 0 {
            vec![]
        } else {
            vec![
                format!("{} bugged", s.defect_count),
                format!("{} clean", s.clean_count),
            ]
        };
        let first: Vec<_> = std::iter::once(cases).chain(kinds).collect();
        let description = format!(
            "{}, {}, {setups}, {questions}, coverage {} of {} combinations, last run {date}, spend {}",
            s.title,
            first.join(", "),
            s.covered_cells,
            s.total_cells,
            s.cost.text()
        );
        page = page
            .child(
                link(&description, format!("eval/{}", s.id))
                    .py(15.)
                    .gap(9.)
                    .child(
                        crate::questions::line()
                            .child(label(&s.title, 19., 620., c.text_strong).shrink().wrap())
                            .child(arrow(dark)),
                    )
                    .child(counts(&first, dark))
                    .child(counts(&[setups, questions], dark))
                    .child(coverage(s, w, dark))
                    .child(
                        crate::questions::line()
                            .pt(4.)
                            .child(clock(&format!("Last run {date}"), dark))
                            .child(label(s.cost.text(), 13., 550., c.text_strong)),
                    ),
            )
            .child(rule(dark));
    }
    page.child(label("≈ API-equivalent · * Partial", 12.5, 450., c.text_base).pt(12.))
}
pub fn entry(name: &str, route: String, sub: &str, side: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut main = col()
        .grow(1.)
        .shrink()
        .gap(3.)
        .child(label(name, 15., 550., c.text_strong).w_full().wrap());
    if !sub.is_empty() {
        main = main.child(label(sub, 13., 450., c.text_base).w_full().wrap());
    }
    link(name, route)
        .py(12.)
        .child(
            row()
                .w_full()
                .gap(6.)
                .center_y()
                .child(main)
                .child(label(side, 13., 480., c.text_base))
                .child(arrow(dark)),
        )
        .child(rule(dark))
}
fn fold(name: &str, hint: &str, text: &str, idx: usize, s: &State, dark: bool) -> El {
    let open = s.group == Some(idx);
    let mut box_ = col().w_full().child(
        button(name)
            .expanded(open)
            .w_full()
            .on_press(move |s: &mut State| s.group = if open { None } else { Some(idx) })
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(6.)
                    .child(line(name, hint, dark).grow(1.).shrink())
                    .child(crate::questions::chevron(open, dark)),
            ),
    );
    if open {
        box_ = box_.child(
            label(text, 14., 450., oc::kit(dark).c.text_base)
                .w_full()
                .wrap_anywhere()
                .pb(12.),
        );
    }
    box_.child(rule(dark))
}
impl Case {
    fn badge(&self, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let clean = self.kind == Some(CaseKind::Clean);
        let tone = if clean { c.success.fg } else { c.warning.fg };
        el().px(7.)
            .h(24.)
            .radius(5.)
            .center()
            .fill(c.bg_base.mix(tone, 0.12))
            .child(label(
                if matches!(self.kind, None | Some(CaseKind::Unknown)) {
                    "—"
                } else if clean {
                    "Clean"
                } else {
                    "Defect"
                },
                12.,
                580.,
                tone.mix(c.text_strong, 0.4),
            ))
    }
    fn version(&self) -> String {
        self.answer_key_version
            .as_deref()
            .unwrap_or_default()
            .chars()
            .take(7)
            .collect()
    }
}
impl Definition {
    fn run_path(&self, s: &State, id: &str) -> String {
        let path = format!("run/{id}");
        if s.panel.is_empty()
            && let Some(panel) = &self.summary.default_judge_panel
        {
            return format!("{path}?panel={panel}");
        }
        s.with_panel(path)
    }
    pub fn setup(&self, id: &str) -> Option<(crate::Tag, &str)> {
        self.setups
            .iter()
            .find(|v| v.id == id)
            .map(|v| (crate::Tag::display(&v.display_name, &v.model), v.skill()))
    }
    fn history(&self, mut page: El, case: Option<&Case>, s: &State, dark: bool) -> El {
        let runs: Vec<_> = self
            .runs
            .iter()
            .filter(|r| case.is_none_or(|k| r.cases.contains(&k.id)))
            .collect();
        page = page.child(heading(&count(runs.len(), "run"), dark));
        for r in runs {
            let caption = if case.is_some() {
                match r.variants.as_slice() {
                    [id] => crate::api::short(&r.eval, id).to_owned(),
                    variants => format!("{} setups", variants.len()),
                }
            } else if r.cases.len() == 1 {
                self.cases
                    .iter()
                    .find(|k| k.id == r.cases[0])
                    .map_or_else(|| r.cases[0].clone(), |k| case_name(&k.id))
            } else {
                format!("{} cases", r.cases.len())
            };
            let date = run_date(&r.run_id).unwrap_or_else(|| r.run_id.clone());
            let cells = format!("{}/{}", r.covered_cells, count(r.total_cells, "cell"));
            let trials = trial_progress(r.completed_trials, r.total_trials);
            let cost = r.cost.text();
            let mut item = link(
                &format!("{date}, {caption}, {cells}, {trials}, {cost}"),
                self.run_path(s, &r.run_id),
            )
            .gap(4.)
            .py(10.)
            .child(
                crate::questions::line()
                    .gap(6.)
                    .child(clock(&date, dark).grow(1.))
                    .child(label(cost, 13., 550., oc::kit(dark).c.text_strong))
                    .child(arrow(dark)),
            );
            if let [id] = r.variants.as_slice()
                && case.is_some()
            {
                if let Some(tag) = r.setup_tag(id) {
                    item = item.child(tag.mark(dark));
                }
            }
            page = page
                .child(
                    item.child(
                        label(caption, 14., 570., oc::kit(dark).c.text_strong)
                            .w_full()
                            .wrap_anywhere(),
                    )
                    .child(counts(
                        &[count(r.variants.len(), "setup"), cells, trials],
                        dark,
                    )),
                )
                .child(rule(dark));
        }
        page.child(
            label(
                "≈ API-equivalent · * Partial",
                12.5,
                450.,
                oc::kit(dark).c.text_base,
            )
            .pt(10.),
        )
    }
    fn grid(&self, mut page: El, s: &State, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let summary = &self.summary;
        page = page
            .child(col().w_full().pt(15.).child(coverage(summary, w, dark)))
            .child(label("Reps per setup", 13., 480., c.text_base).pt(9.));
        if self.setups.is_empty() {
            return page;
        }
        let headers = self
            .setups
            .iter()
            .map(|v| {
                Header::model(
                    crate::Tag::display(&v.display_name, &v.model),
                    v.skill(),
                    94.,
                )
            })
            .collect();
        let mut table = Table::new(s, w, 169., "Case", headers, dark);
        for case in &self.cases {
            let path = s.with_panel(format!("case/{}/{}", summary.id, case.id));
            let target = path.clone();
            let left = button(&case_name(&case.id))
                .w_full()
                .on_press(move |_: &mut State| navigate(&target, false))
                .child(
                    label(&case_name(&case.id), 12., 540., c.text_strong)
                        .w(166.)
                        .truncate_fade(),
                );
            table.custom(left, 44., |i, width, column| {
                let Some(cell) = self.coverage.iter().find(|x| {
                    x.case_id == case.id && x.variant_id == self.setups[i].id && x.completed > 0
                }) else {
                    return el()
                        .role("cell")
                        .label(format!("{}, {column}: no data", case_name(&case.id)))
                        .w(width)
                        .h(44.)
                        .center()
                        .child(label("—", 14., 450., c.text_base));
                };
                let ids: Vec<_> = self
                    .runs
                    .iter()
                    .filter(|r| {
                        r.cases.contains(&case.id) && r.variants.contains(&self.setups[i].id)
                    })
                    .map(|r| &r.run_id)
                    .collect();
                let target = match ids.as_slice() {
                    [id] => self.run_path(s, id),
                    _ => path.clone(),
                };
                button(&format!(
                    "{} · {} · {} · {} reps",
                    case_name(&case.id),
                    self.setups[i].display_name,
                    self.setups[i].skill(),
                    cell.completed
                ))
                .w(width)
                .on_press(move |_: &mut State| navigate(&target, false))
                .child(
                    el().w(40.)
                        .h(29.)
                        .radius(6.)
                        .center()
                        .fill(
                            c.bg_base
                                .mix(c.info.fg, if cell.completed > 1 { 0.23 } else { 0.12 }),
                        )
                        .child(label(cell.completed.to_string(), 14., 600., c.text_strong)),
                )
            });
        }
        page.child(table.view("case-coverage"))
    }
    pub fn view(&self, mut page: El, s: &State, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let a = &self.summary;
        let route = s.route.split('?').next().unwrap_or_default();
        let part = route.split('/').nth(2).unwrap_or("cases");
        if route.starts_with("case/") {
            let Some(k) = self.cases.iter().find(|x| x.id == part) else {
                return page.child(label("Case unavailable", 15., 500., c.text_base).pt(18.));
            };
            page = page
                .child(
                    row()
                        .w_full()
                        .pt(20.)
                        .center_y()
                        .child(
                            label(&case_name(&k.id), 23., 650., c.text_strong)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(k.badge(dark)),
                )
                .child(
                    label(&k.id, 13., 450., c.text_base)
                        .w_full()
                        .wrap_anywhere()
                        .pt(5.)
                        .pb(14.),
                )
                .child(fold(
                    "Task",
                    &k.refs
                        .first()
                        .map(|r| r.chars().take(8).collect::<String>())
                        .unwrap_or_default(),
                    &k.prompt,
                    0,
                    s,
                    dark,
                ));
            if let Some(key) = &k.expect {
                let mut lines = vec![];
                if key.kind == CaseKind::Clean {
                    lines.push(
                        if key.provisional {
                            "Clean · provisional"
                        } else {
                            "Clean"
                        }
                        .to_owned(),
                    );
                }
                for (i, d) in key.defects.iter().enumerate() {
                    lines.push(format!("{}. {}", i + 1, d.description));
                }
                for d in &key.acceptable {
                    lines.push(format!("Acceptable: {}", d.description));
                }
                page = page.child(fold(
                    "Answer key",
                    &k.version(),
                    &lines.join("\n\n"),
                    1,
                    s,
                    dark,
                ));
            }
            let mut checks = k.checks.clone();
            if let Some(r) = &k.rubric {
                checks.extend(r.criteria.clone());
                checks.extend(r.notes.clone());
            }
            page = page.child(fold(
                "Checks & rubric",
                "",
                &checks.join("\n\n"),
                2,
                s,
                dark,
            ));
            return self.history(page, Some(k), s, dark);
        }
        let reps: usize = self.coverage.iter().map(|v| v.completed).sum();
        page = page
            .child(
                label(&a.title, 24., 650., c.text_strong)
                    .pt(18.)
                    .w_full()
                    .wrap(),
            )
            .child(
                counts(
                    &[
                        count(self.cases.len(), "case"),
                        count(self.setups.len(), "setup"),
                        count(reps, "trial"),
                    ],
                    dark,
                )
                .pt(7.)
                .pb(6.),
            );
        let mut tabs = row().role("tablist").label("Experiment sections").w_full();
        for (section, name, portion) in [
            ("cases", "Cases", 0.20),
            ("coverage", "Coverage", 0.28),
            ("questions", "Questions", 0.29),
            ("history", "History", 0.23),
        ] {
            let path = format!("eval/{}/{section}", a.id);
            let path = if section == "history" {
                path
            } else {
                s.with_panel(path)
            };
            let on = part == section;
            tabs = tabs.child(
                col()
                    .w(w * portion)
                    .child(
                        crate::tab(name, on)
                            .w_full()
                            .on_press(move |_: &mut State| navigate(&path, false))
                            .child(label(
                                name,
                                13.5,
                                if on { 650. } else { 480. },
                                if on { c.text_strong } else { c.text_base },
                            )),
                    )
                    .child(el().h(2.).w_full().fill(if on {
                        oc::brand(dark)
                    } else {
                        c.border_weak
                    })),
            );
        }
        page = page.child(tabs);
        match part {
            "coverage" => self.grid(page, s, w, dark),
            "questions" => {
                page = page.child(heading(
                    &format!("{} questions", self.questions.len()),
                    dark,
                ));
                for item in &self.questions {
                    page = page.child(entry(
                        &item.title,
                        format!("question/{}", item.id),
                        "",
                        "",
                        dark,
                    ));
                }
                page
            }
            "history" => self.history(page, None, s, dark),
            _ => {
                page = page.child(heading("Process", dark));
                for (i, step) in self.process.iter().enumerate() {
                    page = page.child(fold(
                        &format!(
                            "{}   {}",
                            i + 1,
                            [
                                "Task",
                                "OpenCode session",
                                "Checks",
                                "Judges & rubric",
                                "Comparison"
                            ]
                            .get(i)
                            .unwrap_or(&"Step")
                        ),
                        "",
                        step,
                        i,
                        s,
                        dark,
                    ));
                }
                page = page.child(heading("Cases", dark));
                for k in &self.cases {
                    page = page
                        .child(
                            link(
                                &case_name(&k.id),
                                s.with_panel(format!("case/{}/{}", a.id, k.id)),
                            )
                            .child(
                                row()
                                    .w_full()
                                    .h(49.)
                                    .center_y()
                                    .gap(6.)
                                    .child(
                                        label(&case_name(&k.id), 13.5, 550., c.text_strong)
                                            .grow(1.)
                                            .shrink()
                                            .truncate_fade(),
                                    )
                                    .child(k.badge(dark))
                                    .child(label(k.version(), 12., 450., c.text_base))
                                    .child(arrow(dark)),
                            ),
                        )
                        .child(rule(dark));
                }
                page
            }
        }
    }
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum CaseKind {
    Defects,
    Clean,
    #[serde(other)]
    Unknown,
}
