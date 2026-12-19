mod api;
mod questions;
use api::{Page, Results, Run};
use rune::{App, AppHandle, AppSpec, Color, Cx, El, ScrollSpec, TextStyle, col, el, row, text};
use rune_theme_opencode as oc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = watchEvalBuild)]
    fn watch_build(notify: JsValue, refresh: JsValue);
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
}

impl State {
    fn refresh(&mut self) {
        let hash = web_sys::window()
            .and_then(|w| w.location().hash().ok())
            .unwrap_or_default();
        let route = hash.trim_start_matches('#').to_owned();
        if route != self.route {
            self.route = route.clone();
            self.data = None;
            self.panel = route
                .split_once("?panel=")
                .map(|(_, panel)| panel.to_owned())
                .unwrap_or_default();
            self.pending_refresh = false;
        } else if self.busy {
            self.pending_refresh = true;
            return;
        }
        self.busy = true;
        self.error = None;
        self.sequence += 1;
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
                        .child(label(id, 13., 450., c.text_base)),
                )
                .child(rune::icon(&oc::icons::CHEVRON_RIGHT, 20.).color(c.text_base)),
        )
}

fn label(s: impl Into<String>, size: f32, weight: f32, color: Color) -> El {
    text(s.into())
        .font(TextStyle::new(size, weight).lh((size * 1.35).round()))
        .color(color)
}
fn number(value: String, color: Color) -> El {
    text(value)
        .font(TextStyle::new(14., 500.).mono().lh(20.))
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
        "google-calibration" => "Google Cal".into(),
        "astra-opus-v2" => "Astra + Opus v2".into(),
        "astra-opus" => "Astra + Opus".into(),
        _ => name.split(" + ").map(title).collect::<Vec<_>>().join(" + "),
    }
}
fn model_name(id: &str) -> String {
    let model = id.rsplit('/').next().unwrap_or(id);
    let (base, mode) = model.split_once('#').unwrap_or((model, ""));
    let name = match base {
        "gemini-helium" => "Helium",
        "gemini-4-neon" => "Neon",
        "gpt-6.3-astra" => "Astra",
        "deepseek-v4.1-flash" => "DeepSeek",
        _ => base,
    };
    if mode.is_empty() || mode == "medium" {
        title(name)
    } else {
        format!("{} {mode}", title(name))
    }
}

fn scores(mut page: El, run: &Run, results: &Results, selected: &str, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let ink = c.text_strong;
    let accent = c.success.fg.mix(ink, 0.18);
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
                                        if w < 340. { 12. } else { 14. },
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

    let best = |values: &[Option<f64>]| values.iter().flatten().copied().reduce(f64::max);
    let top = panel.and_then(|p| best(&p.means));
    for (chunk, columns) in results.columns.chunks(3).enumerate() {
        let offset = chunk * 3;
        let width = w / columns.len() as f32;
        let mut cards = row().w_full().py(16.);
        for (i, v) in columns.iter().enumerate() {
            let mean = panel.and_then(|p| p.means[offset + i]);
            cards = cards.child(
                col()
                    .w(width)
                    .center()
                    .gap(2.)
                    .child(
                        label(&v.name, 14., 550., ink)
                            .wrap()
                            .w(width - 6.)
                            .align(rune::Align::Center),
                    )
                    .child(label(
                        decimal(mean),
                        29.,
                        650.,
                        if mean.is_some() && mean == top {
                            accent
                        } else {
                            ink
                        },
                    ))
                    .child(label(&v.checks, 13., 450., c.text_base))
                    .child(label(&v.time, 13., 450., c.text_base)),
            );
        }
        page = page.child(cards);
        let mode = questions::cost_label(columns.iter().map(|v| v.billing()));
        page = page.child(label(format!("USD · {mode}"), 14., 600., ink).pt(6.).pb(8.));
        let prices: Vec<_> = columns.iter().map(|v| v.prices(panel)).collect();
        let cw = ((w - 68.) / columns.len() as f32).floor();
        let mut names = row().w_full().child(el().w(68.));
        for v in columns {
            names = names.child(
                label(&v.name, 12., 550., c.text_base)
                    .w(cw)
                    .align(rune::Align::Center)
                    .wrap(),
            );
        }
        page = page.child(names);
        for (idx, name) in ["Subject", "Judges", "Total"].iter().enumerate() {
            let weight = if idx == 2 { 600. } else { 450. };
            let mut line = row()
                .w_full()
                .center_y()
                .py(2.)
                .child(label(*name, 13., weight, ink).w(68.));
            for values in &prices {
                line = line.child(
                    label(&values[idx], if cw < 80. { 11. } else { 13. }, weight, ink)
                        .w(cw)
                        .align(rune::Align::Center)
                        .wrap(),
                );
            }
            page = page.child(line);
        }
        page = page.child(
            label(
                "— Not recorded    * Partial estimate",
                12.,
                450.,
                c.text_base,
            )
            .pb(8.),
        );
        let Some(panel) = panel else { continue };
        let cell = (w * 0.56 / columns.len() as f32).floor();
        let mut header = row()
            .w_full()
            .center_y()
            .pt(14.)
            .pb(7.)
            .child(label("Case scores", 16., 600., ink).grow(1.));
        for v in columns {
            header = header.child(
                el().w(cell).center().child(
                    label(&v.name, 12., 500., c.text_base)
                        .w(cell - 2.)
                        .wrap()
                        .align(rune::Align::Center),
                ),
            );
        }
        page = page
            .child(el().w_full().h(1.).fill(c.border_weak))
            .child(header);
        for (case, values) in run.cases.iter().zip(&panel.cells) {
            let mut r = row().w_full().py(3.).center_y().child(
                label(case, if w < 340. { 12. } else { 14. }, 450., ink)
                    .grow(1.)
                    .shrink()
                    .wrap(),
            );
            let highest = best(values);
            for &score in &values[offset..offset + columns.len()] {
                let winner = score.is_some() && score == highest;
                r = r.child(
                    el().w(cell).center().child(
                        el().w(cell - 4.)
                            .h(31.)
                            .radius(5.)
                            .center()
                            .fill(if winner {
                                c.bg_base.mix(accent, 0.13)
                            } else {
                                c.layer_01
                            })
                            .child(number(
                                score.map_or_else(|| "—".into(), |x| format!("{x:.1}")),
                                if winner { accent } else { ink },
                            )),
                    ),
                );
            }
            page = page.child(r);
        }
    }
    page
}

fn judges(mut page: El, audit: &api::Audit, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let cell = (w * 0.185).floor();
    let mut header = row()
        .w_full()
        .center_y()
        .pt(18.)
        .pb(8.)
        .child(label("Judges", 16., 600., c.text_strong).grow(1.));
    for name in ["Mean", "Δ", "MAE"] {
        header = header.child(
            el().w(cell)
                .center()
                .child(label(name, 12., 500., c.text_base)),
        );
    }
    page = page.child(header);
    if audit.judges.is_empty() {
        return page.child(label("No votes yet", 14., 450., c.text_base));
    }
    for judge in &audit.judges {
        let mut r = row().w_full().py(7.).center_y().child(
            label(model_name(&judge.model), 14., 450., c.text_strong)
                .grow(1.)
                .shrink()
                .wrap(),
        );
        let delta = judge
            .leniency_delta
            .map_or_else(|| "—".into(), |v| format!("{v:+.2}"));
        for value in [
            decimal(judge.mean_score),
            delta,
            decimal(judge.mean_peer_mae),
        ] {
            r = r.child(el().w(cell).center().child(number(value, c.text_strong)));
        }
        page = page.child(el().w_full().h(1.).fill(c.border_weak)).child(r);
    }
    page.child(
        label(
            "Across all runs · Δ leniency vs peers\nMAE = mean absolute error",
            13.,
            450.,
            c.text_base,
        )
        .w_full()
        .wrap()
        .pt(10.),
    )
}

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let dark = cx.system_dark();
    let c = &oc::kit(dark).c;
    let [top, right, bottom, left] = cx.safe_area();
    let width = (cx.window_size().0 - left - right).min(540.);
    let w = width - if width < 370. { 20. } else { 36. };
    let mut bar = row().w_full().center_y();
    let section = s.route.split('/').next().unwrap_or("");
    if matches!(section, "question" | "run") {
        let target = if section == "run" {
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
            ("Runs", "runs", 60.),
            ("Judges", "judges", 72.),
        ] {
            let active = section == path || (section.is_empty() && path == "questions");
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
    page = match &s.data {
        Some(Page::Home(questions)) => questions::home(page, questions, dark),
        Some(Page::Question(answer)) => questions::detail(page, answer, w, dark),
        Some(Page::Judges(audit)) => judges(page, audit, w, dark),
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
                .child(label(&run.run_id, 13., 450., c.text_base))
                .child(
                    label(
                        format!(
                            "{}/{} trials · {} variants",
                            run.completed_trials,
                            run.total_trials,
                            run.variants.len()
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
    })
    .on_ready(move |_| {
        let updates = handle.clone();
        let runs = handle.clone();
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
        );
        handle.update(|s, tx| {
            tx.instant();
            s.refresh();
        })
    })
    .run();
}
