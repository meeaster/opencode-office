mod api;
mod jobs;
mod models;
mod table;
use table::{Header, Table, short_model};
mod questions;
use api::{Page, Results, Run};
use rune::{App, AppHandle, AppSpec, Color, Cx, El, ScrollSpec, TextStyle, col, el, row, text};
use rune_theme_opencode as oc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = watchEvalBuild)]
    fn watch_build(notify: JsValue, refresh: JsValue, jobs: JsValue);
    #[wasm_bindgen(js_name = evalNavigate)]
    fn navigate(route: &str, back: bool);
}

struct State {
    handle: AppHandle<State>,
    data: Option<Page>,
    busy: bool,
    error: Option<String>,
    route: String,
    sequence: u64,
    panel: String,
    update_available: bool,
    pending_refresh: bool,
    detail: Option<String>,
    info: bool,
    gaps: bool,
    criteria: bool,
    group: Option<usize>,
    metric: [usize; 2],
    jobs: Option<jobs::Jobs>,
    jobs_error: Option<String>,
    jobs_busy: bool,
    jobs_pending: bool,
    recent: bool,
    clock: u64,
}

impl State {
    fn show_detail(&mut self, value: &str) {
        self.detail = if self.detail.as_deref() == Some(value) {
            None
        } else {
            Some(value.to_owned())
        };
    }
    fn refresh_jobs(&mut self) {
        if !matches!(self.route.as_str(), "" | "questions" | "runs")
            && !self.route.starts_with("job/")
        {
            return;
        }
        if self.jobs_busy {
            self.jobs_pending = true;
            return;
        }
        self.jobs_busy = true;
        let handle = self.handle.clone();
        js_sys::futures::spawn_local(async move {
            let result = api::get("./api/jobs").await;
            handle.update(move |s, tx| {
                tx.instant();
                s.jobs_busy = false;
                match result {
                    Ok(jobs) => {
                        s.jobs = Some(jobs);
                        s.jobs_error = None;
                    }
                    Err(message) => s.jobs_error = Some(message),
                }
                if std::mem::take(&mut s.jobs_pending) {
                    s.refresh_jobs();
                }
            });
        });
    }
    fn refresh(&mut self) {
        let hash = web_sys::window()
            .and_then(|w| w.location().hash().ok())
            .unwrap_or_default();
        let route = hash.trim_start_matches('#').to_owned();
        if route != self.route {
            self.route = route.clone();
            self.data = None;
            self.detail = None;
            self.info = false;
            self.gaps = false;
            self.criteria = false;
            self.group = None;
            self.recent = false;
            self.panel = route
                .split_once("?panel=")
                .map(|(_, panel)| panel.to_owned())
                .unwrap_or_default();
            self.pending_refresh = false;
        } else if self.busy {
            self.pending_refresh = true;
            return;
        }
        self.error = None;
        self.sequence += 1;
        self.refresh_jobs();
        self.busy = !route.starts_with("job/");
        if !self.busy {
            return;
        }
        let sequence = self.sequence;
        let handle = self.handle.clone();
        js_sys::futures::spawn_local(async move {
            let result = api::load(route.split('?').next().unwrap_or_default()).await;
            handle.update_if(move |s, tx| {
                if sequence != s.sequence {
                    return false;
                }
                tx.instant();
                s.busy = false;
                match result {
                    Ok(data) => s.data = Some(data),
                    Err(message) => s.error = Some(message),
                }
                if std::mem::take(&mut s.pending_refresh) {
                    s.refresh();
                }
                true
            });
        });
    }
}

fn rule(dark: bool) -> El {
    el().w_full().h(1.).fill(oc::kit(dark).c.border_weak)
}
fn link(name: &str, route: String) -> El {
    col()
        .w_full()
        .min_h(44.)
        .role("button")
        .focusable(true)
        .label(name.to_owned())
        .on_press(move |_: &mut State| navigate(&route, false))
}
fn run_date(id: &str) -> Option<String> {
    let stamp = id.split_once('-')?.0.parse::<u64>().ok()?;
    let date = js_sys::Date::new(&JsValue::from_f64(stamp as f64));
    let month = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .get(date.get_month() as usize)?;
    Some(format!(
        "{month} {} · {:02}:{:02}",
        date.get_date(),
        date.get_hours(),
        date.get_minutes()
    ))
}
fn run_link(id: &str, run: Option<&Run>, panel: Option<&str>, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let caption = run.map_or_else(
        || run_date(id).unwrap_or_else(|| "View run".into()),
        |r| {
            format!(
                "{} · {}/{} trials",
                title(&r.suite.replace('-', " ")),
                r.completed_trials,
                r.total_trials
            )
        },
    );
    let path = panel.map_or_else(
        || format!("run/{id}"),
        |panel| format!("run/{id}?panel={panel}"),
    );
    link(&format!("View run {caption} {id}"), path)
        .py(12.)
        .child(
            row()
                .w_full()
                .center_y()
                .child(
                    col()
                        .grow(1.)
                        .shrink()
                        .gap(3.)
                        .child(label(caption, 16., 550., c.text_strong).w_full().wrap())
                        .child(if run.is_some() {
                            label(
                                run_date(id).unwrap_or_else(|| id.into()),
                                13.,
                                450.,
                                c.text_base,
                            )
                        } else {
                            el()
                        }),
                )
                .child(rune::icon(&oc::icons::CHEVRON_RIGHT, 20.).color(c.text_base)),
        )
}

fn label(s: impl Into<String>, size: f32, weight: f32, color: Color) -> El {
    text(s.into())
        .font(TextStyle::new(size, weight).lh((size * 1.35).round()))
        .color(color)
}
fn decimal(value: Option<f64>) -> String {
    value.map_or_else(
        || "—".into(),
        |v| format!("{:.2}", (v * 100.).round() / 100.),
    )
}
fn button(name: &str) -> El {
    el().role("button")
        .label(name.to_owned())
        .focusable(true)
        .h(44.)
        .center()
}
fn title(name: &str) -> String {
    if name == "deepseek" {
        return "DeepSeek".into();
    }
    let mut chars = name.chars();
    match chars.next() {
        Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}
fn panel_name(name: &str) -> String {
    match name {
        "deepseek-max-calibration" => "DeepSeek · Max".into(),
        "go-calibration" => "Go Cal".into(),
        "judge-effort" => "Judge effort".into(),
        "3family" => "3 families".into(),
        "4family" => "4 families".into(),
        "google-calibration" => "Google Cal".into(),
        "astra-opus-v2" => "Astra + Opus v2".into(),
        "astra-opus" => "Astra + Opus".into(),
        _ => name.split(" + ").map(title).collect::<Vec<_>>().join(" + "),
    }
}
fn scores(mut page: El, run: &Run, results: &Results, selected: &str, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let ink = c.text_strong;

    let panel = results
        .panels
        .iter()
        .find(|p| p.id == selected)
        .or_else(|| results.panels.first());
    if let Some(active) = panel {
        if !selected.is_empty() && selected != active.id {
            page = page.child(
                label(
                    "Requested panel unavailable for this run.",
                    14.,
                    500.,
                    c.text_base,
                )
                .w_full()
                .wrap()
                .py(6.),
            );
        }
        for group in results
            .panels
            .chunks(if results.panels.len() == 4 { 2 } else { 3 })
        {
            let names: Vec<_> = group.iter().map(|p| panel_name(&p.title)).collect();
            let weight = |n: &String| n.chars().count().max(10) as f32;
            let total = names.iter().map(weight).sum::<f32>();
            let mut tabs = row().w_full();
            for (tab, name) in group.iter().zip(&names) {
                let key = tab.id.clone();
                let width = 44. + (w - 44. * group.len() as f32) * weight(name) / total;
                let on = active.id == key;
                tabs = tabs.child(
                    col()
                        .key(key.clone())
                        .w(width)
                        .child(
                            button(name)
                                .w_full()
                                .on_press(move |s: &mut State| s.panel = key.clone())
                                .child(
                                    label(
                                        name,
                                        if w < 340. {
                                            12.
                                        } else if group.len() == 3 {
                                            13.
                                        } else {
                                            14.
                                        },
                                        550.,
                                        if on { ink } else { c.text_base },
                                    )
                                    .w(width - 3.)
                                    .align(rune::Align::Center)
                                    .truncate_fade(),
                                ),
                        )
                        .child(el().h(2.).w_full().fill(if on {
                            oc::brand(dark)
                        } else {
                            c.border_weak
                        })),
                );
            }
            page = page.child(tabs);
        }
    } else {
        page = page.child(label("No panel scores yet", 14., 450., c.text_base).py(12.));
    }

    let headers = results
        .columns
        .iter()
        .map(|v| {
            let name = v
                .model
                .as_ref()
                .and_then(|model| {
                    v.name
                        .strip_prefix(&format!("{}-", short_model(model).to_lowercase()))
                })
                .unwrap_or(&v.name);
            let name = name
                .strip_prefix("high-")
                .filter(|_| v.model.as_ref().is_some_and(|m| m.ends_with(" · high")))
                .unwrap_or(name);
            let skill = if name == "no-skill" { "—" } else { name };
            let short = match &v.model {
                Some(model) => format!("{} · {skill}", table::compact(model)),
                None => v.name.replace("no-skill", "—"),
            };
            let full = match &v.model {
                Some(model) => format!("{model} · {}", name.replace('-', " ")),
                None => v.name.replace('-', " "),
            };
            Header::new(short, full)
        })
        .collect();
    let mut grid = Table::new(w, 108., "Variant", headers, dark);
    let columns = &results.columns;
    if let Some(p) = panel {
        grid.scores("Score", None, &p.means);
    }
    grid.line(
        "Checks",
        columns.iter().map(|v| v.checks.clone()).collect(),
        false,
    );
    grid.line(
        "Avg time",
        columns.iter().map(|v| v.time.clone()).collect(),
        false,
    );
    let prices: Vec<_> = columns.iter().map(|v| v.prices(panel)).collect();
    for (i, name) in ["Subject", "Judges", "Total"].iter().enumerate() {
        grid.line(name, prices.iter().map(|p| p[i].clone()).collect(), i == 2);
    }
    if let Some(p) = panel {
        for (case, values) in run.cases.iter().zip(&p.cells) {
            grid.scores(case, Some(case.clone()), values);
        }
    }
    let mode = questions::cost_label(columns.iter().map(|v| v.billing()));
    let note = if prices.iter().flatten().any(|s| s.contains('*')) {
        " · * Partial"
    } else {
        ""
    };
    page.child(grid.view("run-table"))
        .child(label(format!("{mode}{note}"), 12.5, 450., c.text_base).pt(9.))
}

fn judges(page: El, audit: &api::Audit, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if audit.judges.is_empty() {
        return page.child(label("No votes yet", 14., 450., c.text_base));
    }
    let mut grid = Table::new(
        w,
        126.,
        "Judge",
        vec![
            Header::new("Mean", "Mean score across runs"),
            Header::new("Δ", "Leniency compared with peers"),
            Header::new("MAE", "Mean absolute error versus peers"),
        ],
        dark,
    );
    for judge in &audit.judges {
        grid.named(
            &table::compact(&judge.display_name),
            judge.display_name.clone(),
            vec![
                decimal(judge.mean_score),
                judge
                    .leniency_delta
                    .map_or_else(|| "—".into(), |v| format!("{v:+.2}")),
                decimal(judge.mean_peer_mae),
            ],
        );
    }
    page.child(grid.view("judge-table"))
}
fn view(s: &State, cx: &mut Cx<State>) -> El {
    let dark = cx.system_dark();
    let c = &oc::kit(dark).c;
    let [top, right, bottom, left] = cx.safe_area();
    let width = (cx.window_size().0 - left - right).min(540.);
    let w = width - if width < 370. { 20. } else { 36. };
    let mut bar = row().w_full().center_y();
    let section = s.route.split('/').next().unwrap_or("");
    if matches!(section, "question" | "run" | "job" | "model") {
        let target = if section == "model" {
            if s.route.starts_with("model/judge/") {
                "models/judge"
            } else {
                "models"
            }
        } else if section == "run" {
            "runs"
        } else {
            "questions"
        };
        bar = bar.child(
            button("Back")
                .w(80.)
                .on_press(move |_: &mut State| navigate(target, true))
                .child(
                    row()
                        .center_y()
                        .gap(4.)
                        .child(rune::icon(&oc::icons::ARROW_LEFT, 19.).color(c.text_strong))
                        .child(label("Back", 15., 550., c.text_strong)),
                ),
        );
    } else {
        for (name, path, width) in [
            ("Questions", "questions", 93.),
            ("Models", "models", 76.),
            ("Runs", "runs", 60.),
        ] {
            let active = section == path
                || (section == "judges" && path == "models")
                || (section.is_empty() && path == "questions");
            bar = bar.child(
                col()
                    .w(width)
                    .child(
                        button(name)
                            .w_full()
                            .on_press(move |_: &mut State| navigate(path, false))
                            .child(label(
                                name,
                                15.,
                                if active { 650. } else { 480. },
                                if active { c.text_strong } else { c.text_base },
                            )),
                    )
                    .child(el().w_full().h(2.).fill(if active {
                        oc::brand(dark)
                    } else {
                        c.bg_base
                    })),
            );
        }
    }
    bar = bar.child(el().grow(1.)).child(
        button("Refresh")
            .w(44.)
            .disabled(s.busy)
            .child(rune::icon(&oc::icons::REFRESH, 20.).color(if s.busy {
                c.text_weak
            } else {
                c.text_strong
            }))
            .on_press(State::refresh),
    );
    let mut header = col().w(w).child(bar).child(rule(dark));
    if s.update_available {
        header = header.child(
            row()
                .w_full()
                .center_y()
                .fill(c.layer_01)
                .radius(7.)
                .child(
                    label("Update available", 14., 500., c.text_strong)
                        .pl(12.)
                        .grow(1.),
                )
                .child(
                    button("Reload")
                        .w(76.)
                        .child(label("Reload", 14., 600., c.text_strong))
                        .on_press(|_: &mut State| {
                            if let Some(window) = web_sys::window() {
                                let _ = window.location().reload();
                            }
                        }),
                ),
        );
    }
    if let Some(detail) = &s.detail {
        header = header
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(
                        label(detail, 14., 550., c.text_strong)
                            .grow(1.)
                            .shrink()
                            .wrap_anywhere(),
                    )
                    .child(
                        button("Close details")
                            .w(44.)
                            .child(label("×", 21., 500., c.text_base))
                            .on_press(|s: &mut State| s.detail = None),
                    ),
            )
            .child(rule(dark));
    }
    let mut page = col().w_full().pb(24.);
    if let Some(err) = &s.error {
        page = page.child(
            label(
                format!("{err} Tap Refresh to retry."),
                14.,
                500.,
                c.danger.fg,
            )
            .w_full()
            .wrap()
            .py(12.),
        );
    }
    if let Some(id) = s.route.strip_prefix("job/") {
        if let Some(message) = &s.jobs_error {
            page = page.child(label(message, 14., 450., c.warning.fg).pt(10.));
        }
        if let Some(jobs) = &s.jobs {
            page = jobs.detail(page, id, w, dark);
        } else if s.jobs_busy {
            page = page.child(label("Loading…", 15., 500., c.text_base).pt(22.));
        }
    } else {
        if let Some(jobs) = &s.jobs {
            match s.route.as_str() {
                "" | "questions" => page = jobs.home(page, dark),
                "runs" => page = jobs.recent(page, s.recent, dark),
                _ => {}
            }
        }
        page = match &s.data {
            Some(Page::Home(questions)) => questions::home(page, questions, dark),
            Some(Page::Question(answer)) => questions::detail(page, answer, w, dark, s),
            Some(Page::Models(index, audit)) => {
                models::grid(page, index, audit.as_ref(), s, w, dark)
            }
            Some(Page::Profile(p)) => models::profile(page, p, w, dark),
            Some(Page::Runs(runs)) => {
                if runs.is_empty() {
                    page = page.child(label("No runs yet", 16., 500., c.text_base).pt(24.));
                }
                for run in runs {
                    page = page
                        .child(run_link(&run.run_id, Some(run), None, dark))
                        .child(rule(dark));
                }
                page
            }
            Some(Page::Run(run, results)) => {
                page = page
                    .child(
                        label(
                            title(&run.suite.replace('-', " ")),
                            22.,
                            650.,
                            c.text_strong,
                        )
                        .pt(15.),
                    )
                    .child(
                        label(
                            format!(
                                "{} · {}/{} trials",
                                run_date(&run.run_id).unwrap_or_else(|| run.run_id.clone()),
                                run.completed_trials,
                                run.total_trials
                            ),
                            14.,
                            450.,
                            c.text_base,
                        )
                        .pt(4.)
                        .pb(8.),
                    );
                scores(page, run, results, &s.panel, w, dark)
            }
            None if s.busy => page.child(label("Loading…", 15., 500., c.text_base).pt(22.)),
            None => page,
        };
    }
    col()
        .w_full()
        .h_full()
        .fill(c.bg_base)
        .pt(top + 10.)
        .pb(bottom)
        .pl(left)
        .pr(right)
        .center()
        .child(header)
        .child(
            col()
                .key(format!("page/{}", s.route))
                .w(w)
                .grow(1.)
                .shrink()
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(page),
        )
}

#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn start() {
    let app = App::new(AppSpec {
        poll: Some(|s: &mut State, _, tx| {
            if !s.jobs.as_ref().is_some_and(|j| j.ticking(&s.route)) {
                return false;
            }
            let now = js_sys::Date::now() as u64;
            tx.wake_after(std::time::Duration::from_millis(1000 - now % 1000));
            let second = now / 1000;
            std::mem::replace(&mut s.clock, second) != second
        }),
        fonts: oc::FONTS,
        families: oc::FAMILIES,
        ..AppSpec::new("Office evaluations", (390., 800.), || unreachable!(), view)
    });
    let handle = app.handle();
    let initial = handle.clone();
    app.init(move || State {
        handle: initial,
        busy: false,
        data: None,
        error: None,
        route: String::new(),
        sequence: 0,
        panel: String::new(),
        update_available: false,
        pending_refresh: false,
        detail: None,
        info: false,
        gaps: false,
        criteria: false,
        group: None,
        metric: [0, 0],
        jobs: None,
        jobs_error: None,
        jobs_busy: false,
        jobs_pending: false,
        recent: false,
        clock: 0,
    })
    .on_ready(move |_| {
        let updates = handle.clone();
        let runs = handle.clone();
        let jobs = handle.clone();
        let refresh = Closure::<dyn FnMut()>::new(move || {
            runs.update(|s, tx| {
                tx.instant();
                s.refresh();
            });
        });
        watch_build(
            Closure::once_into_js(move || {
                updates.update(|s, tx| {
                    tx.instant();
                    s.update_available = true;
                });
            }),
            refresh.into_js_value(),
            Closure::<dyn FnMut()>::new(move || jobs.update(|s, _| s.refresh_jobs()))
                .into_js_value(),
        );
        handle.update(|s, tx| {
            tx.instant();
            s.refresh();
        })
    })
    .run();
}
