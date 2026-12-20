use crate::{
    State, button, label, link, navigate,
    questions::{heading, money},
    rule, run_date,
    table::{Header, Table, compact},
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
    setup_count: usize,
    question_count: usize,
}
#[derive(Deserialize, Default)]
pub struct Spend {
    usd: Option<f64>,
    partial: bool,
    billing: String,
}
impl Spend {
    fn text(&self) -> String {
        let approx = if matches!(self.billing.as_str(), "subscription" | "mixed") {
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
    kind: Option<String>,
    prompt: String,
    refs: Vec<String>,
    expect: Option<Key>,
    checks: Vec<String>,
    rubric: Option<Rubric>,
    #[serde(skip)]
    version: String,
}
#[derive(Deserialize)]
struct Rubric {
    criteria: Vec<String>,
    notes: Option<String>,
}
#[derive(Deserialize, serde::Serialize)]
struct Key {
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    defects: Option<Vec<Finding>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    acceptable: Option<Vec<Finding>>,
    #[serde(skip_serializing)]
    provisional: Option<bool>,
}
#[derive(Deserialize, serde::Serialize)]
struct Finding {
    id: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    why: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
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
#[derive(Deserialize)]
struct Prices {
    costs: Total,
}
#[derive(Deserialize)]
struct Total {
    total: Spend,
}
#[wasm_bindgen::prelude::wasm_bindgen]
extern "C" {
    #[wasm_bindgen::prelude::wasm_bindgen(js_name=evalKeyVersion)]
    fn key_version(text: &str) -> js_sys::Promise;
}
pub fn case_name(id: &str) -> String {
    match id {
        "github-zizmor-offline" => "Zizmor offline".into(),
        "tool-skill-concurrent-refresh" => "Concurrent refresh".into(),
        "pipeline-equivalence-control" => "Pipeline parity".into(),
        "secrets-server-boundary" => "Secrets boundary".into(),
        "upstream-clone-lock" => "Clone lock".into(),
        _ => crate::title(&id.trim_end_matches("-control").replace('-', " ")),
    }
}
pub async fn load(id: &str, history: bool, keys: bool) -> Result<Definition, String> {
    let mut d: Definition =
        crate::api::get(&format!("./api/evals/{}", js_sys::encode_uri_component(id))).await?;
    if keys {
        for case in &mut d.cases {
            // Match the grading key projection, excluding provenance and provisional status.
            if let Some(key) = &mut case.expect {
                if key.acceptable.as_ref().is_some_and(Vec::is_empty) {
                    key.acceptable = None;
                }
                let json = serde_json::to_string(key).map_err(|_| "Invalid case key")?;
                case.version = js_sys::futures::JsFuture::from(key_version(&json))
                    .await
                    .ok()
                    .and_then(|v| v.as_string())
                    .unwrap_or_default();
            }
        }
    }
    if history {
        for run in &mut d.runs {
            let path = format!("./api/runs/{}", js_sys::encode_uri_component(&run.run_id));
            run.cost = crate::api::get::<Prices>(&path)
                .await
                .map(|p| p.costs.total)
                .unwrap_or_else(|_| Spend {
                    partial: true,
                    ..Default::default()
                });
        }
    }
    Ok(d)
}
pub async fn index() -> Result<Vec<Definition>, String> {
    let mut items = vec![];
    for s in crate::api::get::<Vec<Summary>>("./api/evals").await? {
        items.push(load(&s.id, true, false).await?);
    }
    Ok(items)
}
fn arrow(dark: bool) -> El {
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
fn coverage(d: &Definition, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let eligible = d.cases.len() * d.setups.len();
    let ratio = d.covered() as f32 / eligible.max(1) as f32;
    let pct = if eligible == 0 {
        "—".to_owned()
    } else {
        format!("{:.0}%", 100. * ratio)
    };
    col()
        .w_full()
        .gap(6.)
        .child(line("Coverage", &pct, dark))
        .child(
            row().w_full().h(5.).radius(3.).fill(c.border_weak).child(
                el().h(5.)
                    .radius(3.)
                    .w(w * ratio.min(1.))
                    .fill(c.success.fg),
            ),
        )
}
pub fn list(mut page: El, items: &[Definition], w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if items.is_empty() {
        return page.child(label("No evals yet", 16., 500., c.text_base).pt(22.));
    }
    for d in items {
        let s = &d.summary;
        let defects = d
            .cases
            .iter()
            .filter(|k| k.kind.as_deref() == Some("defects"))
            .count();
        let clean = d
            .cases
            .iter()
            .filter(|k| k.kind.as_deref() == Some("clean"))
            .count();
        let date = d
            .runs
            .first()
            .and_then(|r| run_date(&r.run_id))
            .unwrap_or_else(|| "—".into());
        let mut spend = Spend::default();
        for r in &d.runs {
            if let Some(v) = r.cost.usd {
                *spend.usd.get_or_insert(0.) += v;
            }
            spend.partial |= r.cost.partial;
            if matches!(r.cost.billing.as_str(), "mixed" | "subscription") {
                spend.billing = r.cost.billing.clone();
            }
        }
        page = page.child(
            col().w_full().pt(14.).child(
                link(&s.title, format!("eval/{}", s.id))
                    .border(1., c.border_weak)
                    .radius(12.)
                    .px(14.)
                    .py(14.)
                    .gap(11.)
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .child(
                                label(&s.title, 18., 620., c.text_strong)
                                    .grow(1.)
                                    .shrink()
                                    .wrap(),
                            )
                            .child(arrow(dark)),
                    )
                    .child(line(
                        &format!(
                            "{} cases · {} defect · {} clean",
                            s.case_count, defects, clean
                        ),
                        &format!("{} setups", s.setup_count),
                        dark,
                    ))
                    .child(coverage(d, w - 30., dark))
                    .child(line(
                        &format!("{} questions", s.question_count),
                        &format!("Spend  {}", spend.text()),
                        dark,
                    ))
                    .child(rule(dark))
                    .child(line("Last run", &date, dark)),
            ),
        );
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
    let c = &oc::kit(dark).c;
    let open = s.group == Some(idx);
    let mut box_ = col().w_full().child(
        button(name)
            .w_full()
            .on_press(move |s: &mut State| s.group = if open { None } else { Some(idx) })
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(6.)
                    .child(line(name, hint, dark).grow(1.).shrink())
                    .child(label(if open { "−" } else { "+" }, 16., 500., c.text_base)),
            ),
    );
    if open {
        box_ = box_.child(
            label(text, 14., 450., c.text_base)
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
        let clean = self.kind.as_deref() == Some("clean");
        let tone = if clean { c.success.fg } else { c.warning.fg };
        el().px(7.)
            .h(24.)
            .radius(5.)
            .center()
            .fill(c.bg_base.mix(tone, 0.12))
            .child(label(
                if self.kind.is_none() {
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
        self.version.chars().take(7).collect()
    }
}
impl Definition {
    fn covered(&self) -> usize {
        self.coverage.iter().filter(|x| x.completed > 0).count()
    }
    pub fn setup(&self, id: &str) -> String {
        self.setups.iter().find(|v| v.id == id).map_or_else(
            || id.into(),
            |v| format!("{} · {}", v.display_name, v.skill()),
        )
    }
    fn history(&self, mut page: El, case: Option<&Case>, s: &State, dark: bool) -> El {
        let runs: Vec<_> = self
            .runs
            .iter()
            .filter(|r| case.is_none_or(|k| r.cases.contains(&k.id)))
            .collect();
        page = page.child(heading(
            &format!(
                "{} run{}",
                runs.len(),
                if runs.len() == 1 { "" } else { "s" }
            ),
            dark,
        ));
        for r in runs {
            let caption = if case.is_some() {
                match r.variants.as_slice() {
                    [id] => self.setup(id),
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
            let sub = format!(
                "{caption} · {}/{} trial{}",
                r.completed_trials,
                r.total_trials,
                if r.total_trials == 1 { "" } else { "s" }
            );
            page = page.child(entry(
                &run_date(&r.run_id).unwrap_or_else(|| r.run_id.clone()),
                s.with_panel(format!("run/{}", r.run_id)),
                &sub,
                &r.cost.text(),
                dark,
            ));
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
            .child(col().w_full().pt(15.).child(coverage(self, w, dark)))
            .child(
                label(
                    format!(
                        "{} / {} combinations · Reps per setup",
                        self.covered(),
                        self.cases.len() * self.setups.len()
                    ),
                    13.,
                    480.,
                    c.text_base,
                )
                .pt(9.),
            );
        if self.setups.is_empty() {
            return page;
        }
        let headers = self
            .setups
            .iter()
            .map(|v| {
                Header::new(
                    format!("{} · {}", compact(&v.display_name), v.skill()),
                    format!("{} · {}", v.display_name, v.skill()),
                )
            })
            .collect();
        let mut table = Table::new(w, 121., "Case", headers, dark);
        for case in &self.cases {
            let path = s.with_panel(format!("case/{}/{}", summary.id, case.id));
            let target = path.clone();
            let left = button(&case_name(&case.id))
                .w_full()
                .on_press(move |_: &mut State| navigate(&target, false))
                .child(
                    label(&case_name(&case.id), 13., 540., c.text_strong)
                        .w(114.)
                        .truncate_fade(),
                );
            table.custom(left, 44., |i, width| {
                let Some(cell) = self.coverage.iter().find(|x| {
                    x.case_id == case.id && x.variant_id == self.setups[i].id && x.completed > 0
                }) else {
                    return el()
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
                    [id] => s.with_panel(format!("run/{id}")),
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
                                .mix(c.success.fg, if cell.completed > 1 { 0.23 } else { 0.12 }),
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
                if key.kind == "clean" {
                    lines.push("Clean".to_owned());
                }
                for f in key.defects.iter().flatten() {
                    lines.push(f.description.clone());
                }
                for f in key.acceptable.iter().flatten() {
                    lines.push(format!("Acceptable: {}", f.description));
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
            if k.expect
                .as_ref()
                .is_some_and(|key| key.provisional == Some(true))
            {
                page = page.child(label("Provisional key", 13., 500., c.warning.fg).pt(8.));
            }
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
                label(
                    format!(
                        "{} cases · {} setups · {reps} reviews",
                        self.cases.len(),
                        self.setups.len()
                    ),
                    13.,
                    450.,
                    c.text_base,
                )
                .pt(5.)
                .pb(8.),
            );
        let mut tabs = row().w_full();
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
                        button(name)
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
