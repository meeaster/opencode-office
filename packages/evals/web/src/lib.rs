mod api;
mod audits;
mod builds;
#[cfg(test)]
mod contract_tests;
mod evals;
mod identity;
mod jobs;
use identity::Tag;
mod machine;
mod marks;
mod models;
mod place;
mod profile;
mod quality;
mod review;
mod room;
mod session;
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
    fn watch_build(
        notify: JsValue,
        refresh: JsValue,
        jobs: JsValue,
        preview: JsValue,
        place: JsValue,
    );
    #[wasm_bindgen(js_name = evalNavigate)]
    fn navigate(route: &str, back: bool);
    #[wasm_bindgen(js_name = evalPlace)]
    fn saved_place() -> String;
    #[wasm_bindgen(js_name = evalPlaceRead)]
    fn place_read(place: &str);
    #[wasm_bindgen(js_name = evalReload)]
    fn reload();
}

struct State {
    handle: AppHandle<State>,
    data: Option<Page>,
    busy: bool,
    error: Option<String>,
    route: String,
    sequence: u64,
    panel: String,
    choosing: bool,
    update_available: bool,
    preview: bool,
    pending_refresh: bool,
    detail: Option<String>,
    info: bool,
    gaps: bool,
    criteria: bool,
    coverage: bool,
    disclosure: quality::Disclosure,
    build: builds::Open,
    group: Option<usize>,
    saved_role: Option<usize>,
    metric: [usize; 2],
    jobs: Option<jobs::Jobs>,
    jobs_error: Option<String>,
    jobs_busy: bool,
    jobs_pending: bool,
    recent: bool,
    expanded_job: Option<String>,
    machine: bool,
    clock: u64,
    restore: Option<place::Place>,
}

impl State {
    fn with_panel(&self, path: String) -> String {
        if self.panel.is_empty() {
            path
        } else {
            format!("{path}?panel={}", self.panel)
        }
    }
    fn question(&self) -> Option<&str> {
        api::question(&self.route)
    }
    /// Keeps the question on the way to a build, which several questions can share.
    fn with_question(&self, path: String) -> String {
        match self.question() {
            Some(id) => format!("{path}?question={id}"),
            None => path,
        }
    }
    fn detail_button(&self, value: String) -> El {
        button(&value)
            .expanded(self.detail.as_deref() == Some(&value))
            .on_press(move |s: &mut State| s.show_detail(&value))
    }
    fn show_detail(&mut self, value: &str) {
        self.detail = if self.detail.as_deref() == Some(value) {
            None
        } else {
            Some(value.to_owned())
        };
    }
    fn refresh_jobs(&mut self) {
        if self.jobs_busy {
            self.jobs_pending = true;
            return;
        }
        self.jobs_busy = true;
        let handle = self.handle.clone();
        js_sys::futures::spawn_local(async move {
            let result = api::get::<jobs::Jobs>("./api/jobs").await;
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
                s.restore(tx);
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
            self.coverage = false;
            self.group = None;
            self.saved_role = None;
            self.disclosure = Default::default();
            self.build = Default::default();
            self.recent = false;
            self.machine = false;
            self.choosing = false;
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
        self.busy = true;
        let sequence = self.sequence;
        let machine_only = self.machine && route == "room";
        let panel = self.panel.clone();
        let handle = self.handle.clone();
        js_sys::futures::spawn_local(async move {
            let result = if machine_only {
                api::get("./api/machine").await.map(Page::Machine)
            } else {
                api::load(&route, &panel).await
            };
            handle.update_if(move |s, tx| {
                if sequence != s.sequence {
                    return false;
                }
                tx.instant();
                s.busy = false;
                match result {
                    Ok(Page::Machine(m)) if s.route == "room" => {
                        if let Some(Page::Room(room)) = &mut s.data {
                            room.machine = Some(m);
                        }
                    }
                    Ok(data) => {
                        if s.data.is_none()
                            && let Page::Patch(patch) = &data
                            && let Some(line) = patch.target()
                        {
                            tx.scroll_center(line);
                        }
                        s.data = Some(data);
                    }
                    Err(message) => s.error = Some(message),
                }
                s.restore(tx);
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
fn run_route(id: &str, panel: Option<&str>) -> String {
    panel.map_or_else(|| format!("run/{id}"), |p| format!("run/{id}?panel={p}"))
}
fn run_link(id: &str, panel: Option<&str>, dark: bool) -> El {
    let date = run_date(id).unwrap_or_else(|| id.into());
    evals::entry(&date, run_route(id, panel), "", "", dark)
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
fn tab(name: &str, selected: bool) -> El {
    button(name).role("tab").checked(selected)
}
fn title(name: &str) -> String {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}
fn id_name(id: &str) -> String {
    title(&id.replace(['-', '_'], " "))
}
fn scores(mut page: El, run: &Run, results: &Results, s: &State, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let ink = c.text_strong;

    let active = results.selected.as_deref();
    let caption = |id: Option<&str>| {
        id.map_or_else(
            || "All judges".to_owned(),
            |id| id_name(api::short(&run.eval, id)),
        )
    };
    let title = caption(active);
    // Builds have checks and patch votes, not scores by a panel.
    if !results.builds {
        page = page
            .child(
                button(&format!("Judges: {title}"))
                    .expanded(s.choosing)
                    .w_full()
                    .on_press(|s: &mut State| s.choosing = !s.choosing)
                    .child(
                        row()
                            .w_full()
                            .gap(9.)
                            .center_y()
                            .child(label("Judges", 14., 500., c.text_base))
                            .child(
                                label(title, 15., 600., ink)
                                    .grow(1.)
                                    .shrink()
                                    .truncate_fade(),
                            )
                            .child(questions::chevron(s.choosing, dark)),
                    ),
            )
            .child(rule(dark));
        if s.choosing {
            for id in
                std::iter::once(None).chain(results.available.iter().map(|p| Some(p.as_str())))
            {
                let name = caption(id);
                let key = id.unwrap_or("all").to_owned();
                let on = active == id;
                page = page
                    .child(
                        button(&name)
                            .checked(on)
                            .w_full()
                            .on_press(move |s: &mut State| {
                                s.choosing = false;
                                if !on || s.panel != key {
                                    let route = s.route.split('?').next().unwrap_or_default();
                                    navigate(&format!("{route}?panel={key}"), false);
                                }
                            })
                            .child(
                                row()
                                    .w_full()
                                    .center_y()
                                    .child(
                                        label(name, 14., if on { 620. } else { 460. }, ink)
                                            .grow(1.)
                                            .shrink()
                                            .truncate_fade(),
                                    )
                                    .child(label(
                                        if on { "✓" } else { "" },
                                        16.,
                                        600.,
                                        c.success.fg,
                                    )),
                            ),
                    )
                    .child(rule(dark));
            }
        }
        if results.unavailable {
            page = page.child(
                label(
                    "Requested judges unavailable · showing all",
                    13.,
                    450.,
                    c.text_base,
                )
                .pt(8.)
                .w_full()
                .wrap(),
            );
        }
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
            match &v.model {
                Some(model) => Header::model(Tag::display(model, &v.model_id), skill, 88.),
                None => Header::new(v.name.replace("no-skill", "—"), v.name.replace('-', " ")),
            }
        })
        .collect();
    let mut grid = Table::new(s, w, 108., "Setup", headers, dark);
    let columns = &results.columns;
    if !results.builds {
        grid.scores("Score", None, &results.means);
        grid.line(
            "Checks",
            columns.iter().map(|v| v.checks.clone()).collect(),
            false,
        );
    }
    grid.line(
        "Avg time",
        columns.iter().map(|v| v.time.clone()).collect(),
        false,
    );
    let prices: Vec<_> = columns.iter().map(|v| v.prices()).collect();
    for (i, name) in ["Subject", "Judges", "Total"].iter().enumerate() {
        grid.line(name, prices.iter().map(|p| p[i].clone()).collect(), i == 2);
    }
    for (case, values) in run
        .cases
        .iter()
        .zip(&results.cells)
        .filter(|_| !results.builds)
    {
        grid.scores(&evals::case_name(case), Some(case.clone()), values);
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

fn judges(s: &State, page: El, audit: &api::Audit, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if audit.judges.is_empty() {
        return page.child(label("No judge responses yet", 14., 450., c.text_base));
    }
    let mut grid = Table::new(
        s,
        w,
        166.,
        "Judge",
        vec![
            Header::new("Mean", "Mean score across runs"),
            Header::new("Δ", "Leniency compared with peers"),
            Header::new("MAE", "Mean absolute error versus peers"),
        ],
        dark,
    );
    let (measured, unmeasured): (Vec<_>, Vec<_>) = audit.judges.iter().partition(|j| {
        j.mean_score.is_some() || j.mean_peer_mae.is_some() || j.leniency_delta.is_some()
    });
    for judge in &measured {
        grid.model(
            Tag::display(&judge.display_name, &judge.model),
            vec![
                decimal(judge.mean_score),
                judge
                    .leniency_delta
                    .map_or_else(|| "—".into(), |v| format!("{v:+.2}")),
                decimal(judge.mean_peer_mae),
            ],
        );
    }
    let mut page = if measured.is_empty() {
        page
    } else {
        page.child(grid.view("judge-table"))
    };
    if !unmeasured.is_empty() {
        page = page
            .child(
                questions::toggle(
                    &format!("Unmeasured judges · {}", unmeasured.len()),
                    s.info,
                    dark,
                )
                .on_press(|s: &mut State| s.info = !s.info),
            )
            .child(rule(dark));
        if s.info {
            for judge in unmeasured {
                page = page.child(Tag::display(&judge.display_name, &judge.model).button(dark));
            }
        }
    }
    audits::reliability(page, audit, s, dark)
}
fn view(s: &State, cx: &mut Cx<State>) -> El {
    let dark = cx.system_dark();
    let c = &oc::kit(dark).c;
    let [top, right, bottom, left] = cx.safe_area();
    let width = (cx.window_size().0 - left - right).min(540.);
    let w = width - if width < 370. { 20. } else { 36. };
    let mut bar = row().w_full().center_y();
    let section = s.route.split('/').next().unwrap_or("");
    let detail_page = matches!(
        section,
        "audit"
            | "audit-report"
            | "changes"
            | "baseline"
            | "question"
            | "report"
            | "matchup"
            | "run"
            | "review"
            | "build"
            | "builds"
            | "patch"
            | "lens"
            | "picks"
            | "problems"
            | "problem"
            | "job"
            | "model"
            | "eval"
            | "case"
            | "evidence"
            | "session"
            | "room"
    );
    let show_preview = s.preview && (w >= 367. || detail_page);
    if detail_page {
        let asked;
        let target = if matches!(section, "audit-report" | "changes") {
            "audits"
        } else if matches!(section, "audit" | "baseline") {
            "models/judge"
        } else if section == "room" {
            "models"
        } else if section == "model" {
            if s.route.starts_with("model/judge/") {
                "models/judge"
            } else {
                "models"
            }
        } else if matches!(section, "eval" | "case" | "run" | "review") {
            "evals"
        } else if let ("build" | "patch" | "problem", Some(id)) = (section, s.question()) {
            asked = format!("question/{id}");
            &asked
        } else {
            "questions"
        }
        .to_owned();
        bar = bar.child(
            button("Back")
                .w(80.)
                .on_press(move |_: &mut State| navigate(&target, true))
                .child(
                    row()
                        .center_y()
                        .gap(4.)
                        .child(rune::icon(&oc::icons::ARROW_LEFT, 19.).color(c.text_strong))
                        .child(label("Back", 15., 550., c.text_strong)),
                ),
        );
    } else {
        let mut tabs = row().role("tablist").label("Sections");
        let compact = w < 339. + if show_preview { 58. } else { 0. };
        for (name, path, width, narrow) in [
            ("Questions", "questions", 82., 70.),
            ("Experiments", "evals", 100., 87.),
            ("Models", "models", 60., 52.),
            ("Audits", "audits", 53., 47.),
        ] {
            let active = section == path || (section.is_empty() && path == "questions");
            tabs = tabs.child(
                col()
                    .w(if compact { narrow } else { width })
                    .child(
                        tab(name, active)
                            .w_full()
                            .on_press(move |_: &mut State| navigate(path, false))
                            .child(label(
                                name,
                                if compact { 13. } else { 15. },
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
        bar = bar.child(tabs);
    }
    bar = bar.child(el().grow(1.));
    if show_preview {
        bar = bar.child(
            s.detail_button("Unadmitted local preview".into())
                .w(58.)
                .child(label("Preview", 12., 520., c.text_base)),
        );
    }
    bar = bar.child(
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
    if s.jobs.as_ref().is_some_and(|jobs| jobs.simulated) {
        header = header.child(
            label(
                "Simulated · excluded from live results",
                13.,
                580.,
                c.text_strong,
            )
            .pl(16.)
            .py(7.)
            .w_full()
            .fill(c.layer_01),
        );
    }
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
                        .on_press(|_: &mut State| reload()),
                ),
        );
    }
    if let Some(detail) = &s.detail {
        header = header
            .key("details-open")
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(
                        label(detail, 14., 550., c.text_strong)
                            .role("status")
                            .label(detail.clone())
                            .py(6.)
                            .grow(1.)
                            .shrink()
                            .wrap_anywhere(),
                    )
                    .child(
                        button("Close details")
                            .w(44.)
                            .child(rune::icon(&oc::icons::CLOSE, 20.).color(c.text_base))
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
            page = jobs.detail(
                page,
                id,
                match &s.data {
                    Some(Page::Machine(m)) => Some(m),
                    _ => None,
                },
                s.expanded_job.as_deref() == Some(id),
                s.info,
                w,
                dark,
            );
        } else if s.jobs_busy {
            page = page.child(label("Loading…", 15., 500., c.text_base).pt(22.));
        }
    } else {
        if let Some(jobs) = &s.jobs {
            page = jobs.home(page, s.question(), w, dark);
        }
        page = match &s.data {
            Some(Page::Machine(_)) => page,
            Some(Page::Audits(a)) => audits::list(page, a, dark),
            Some(Page::AuditReport(a)) => audits::report(page, a, s, dark),
            Some(Page::Changes(a)) => audits::changes(page, a, s, dark),
            Some(Page::Baseline(a)) => audits::baseline(page, a, s, w, dark),
            Some(Page::JudgeAudit(audit)) => judges(
                s,
                page.child(questions::heading("All-run audit", dark)),
                audit,
                w,
                dark,
            ),
            Some(Page::Room(room)) => room::view(page, room, s.machine, w, dark),
            Some(Page::Session(job, detail)) => detail.view(page, job, w, dark),
            Some(Page::Home(questions)) => questions::home(page, questions, dark),
            Some(Page::Evidence(answer, case, definition)) => {
                questions::evidence(page, answer, Some((case, definition)), dark)
            }
            Some(Page::Question(answer)) => questions::detail(page, answer, dark, s, w),
            Some(Page::Builds(answer, key)) => builds::list(page, answer, key, s, dark),
            Some(Page::Build(build)) => builds::detail(page, build, s, dark),
            Some(Page::Patch(patch)) => patch.view(page, dark),
            Some(Page::Lens(answer, id)) => builds::lens(page, answer, id, s, dark),
            Some(Page::Picks(answer)) => builds::picks(page, answer, s, dark),
            Some(Page::Problems(answer)) => builds::problems(page, answer, s, dark),
            Some(Page::Problem(build, session, id)) => {
                builds::problem(page, build, session, id, s, dark)
            }
            Some(Page::Matchup(answer, id)) => quality::evidence(page, answer, id, s, w, dark),
            Some(Page::Report(answer, id)) => quality::ordinary(page, answer, id, s, w, dark),
            Some(Page::Models(index, audit, questions)) => {
                models::grid(page, index, questions, audit.as_ref(), s, w, dark)
            }
            Some(Page::Profile(p, audit)) => models::profile(s, page, p, audit.as_ref(), w, dark),
            Some(Page::Evals(items)) => {
                page = evals::list(page, items, w, dark);
                if let Some(jobs) = &s.jobs {
                    page = jobs.recent(page, s.recent, w, dark);
                }
                page
            }
            Some(Page::Eval(item)) => item.view(page, s, w, dark),
            Some(Page::Review(r)) => r.view(page, dark),
            Some(Page::Run(run, results)) => {
                page = page
                    .child(
                        label(title(&run.eval.replace('-', " ")), 22., 650., c.text_strong).pt(15.),
                    )
                    .child(
                        evals::clock(
                            &run_date(&run.run_id).unwrap_or_else(|| run.run_id.clone()),
                            dark,
                        )
                        .pt(5.),
                    )
                    .child(evals::run_counts(run, dark).py(8.));
                review::trials(
                    scores(
                        review::trail(page, results, s, dark),
                        run,
                        results,
                        s,
                        w,
                        dark,
                    ),
                    run,
                    &results.trials,
                    results.builds,
                    s,
                    dark,
                )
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
                .key(place::scroll_key(&s.route))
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
            if !s.jobs.as_ref().is_some_and(|j| j.ticking()) {
                return false;
            }
            let now = js_sys::Date::now() as u64;
            tx.wake_after(std::time::Duration::from_millis(1000 - now % 1000));
            let second = now / 1000;
            std::mem::replace(&mut s.clock, second) != second
        }),
        fonts: oc::FONTS,
        families: oc::FAMILIES,
        ..AppSpec::new("Office Evals", (390., 800.), || unreachable!(), view)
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
        choosing: false,
        update_available: false,
        preview: false,
        pending_refresh: false,
        detail: None,
        info: false,
        gaps: false,
        criteria: false,
        coverage: false,
        disclosure: Default::default(),
        build: Default::default(),
        group: None,
        saved_role: None,
        metric: [0, 0],
        jobs: None,
        jobs_error: None,
        jobs_busy: false,
        jobs_pending: false,
        recent: false,
        expanded_job: None,
        machine: false,
        clock: 0,
        restore: place::Place::parse(&saved_place()),
    })
    .on_ready(move |_| {
        let preview = handle.clone();
        let updates = handle.clone();
        let runs = handle.clone();
        let jobs = handle.clone();
        let places = handle.clone();
        let refresh = Closure::<dyn FnMut()>::new(move || {
            runs.update(|s, tx| {
                tx.instant();
                s.refresh();
            });
        });
        watch_build(
            Closure::<dyn FnMut(bool)>::new(move |available| {
                updates.update_if(move |s, tx| {
                    tx.instant();
                    std::mem::replace(&mut s.update_available, available) != available
                });
            })
            .into_js_value(),
            refresh.into_js_value(),
            Closure::<dyn FnMut()>::new(move || {
                jobs.update(|s, _| {
                    if s.route.starts_with("session/")
                        || s.route.starts_with("job/")
                        || (s.route == "room" && s.machine)
                    {
                        s.refresh()
                    } else {
                        s.refresh_jobs()
                    }
                })
            })
            .into_js_value(),
            Closure::once_into_js(move || {
                preview.update(|s, tx| {
                    tx.instant();
                    s.preview = true;
                });
            }),
            Closure::<dyn FnMut()>::new(move || {
                places.update_if(|s, tx| {
                    s.read_place(tx);
                    false
                });
            })
            .into_js_value(),
        );
        handle.update(|s, tx| {
            tx.instant();
            s.refresh();
        })
    })
    .run();
}
