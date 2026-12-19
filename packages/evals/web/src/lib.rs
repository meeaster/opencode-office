mod api;
use api::{Results, Run, Snapshot};
use rune::{App, AppHandle, AppSpec, Color, Cx, El, ScrollSpec, TextStyle, col, el, row, text};
use rune_theme_opencode as oc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = watchEvalBuild)]
    fn watch_build(notify: JsValue, refresh: JsValue);
}

struct State {
    handle: AppHandle<State>,
    data: Option<Snapshot>,
    busy: bool,
    error: Option<String>,
    choosing: bool,
    panel: String,
    update_available: bool,
    pending_refresh: bool,
}

impl State {
    fn run(&self) -> Option<&Run> {
        self.data.as_ref().and_then(|d| d.runs.get(d.active))
    }
    fn load(&mut self, requested: Option<String>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.choosing = false;
        self.error = None;
        let handle = self.handle.clone();
        js_sys::futures::spawn_local(async move {
            let result = api::load(requested).await;
            handle.update(move |s, tx| {
                tx.instant();
                s.busy = false;
                match result {
                    Ok(data) => {
                        if s.run().map(|r| &r.run_id)
                            != data.runs.get(data.active).map(|r| &r.run_id)
                        {
                            s.panel.clear();
                        }
                        s.data = Some(data);
                    }
                    Err(message) => s.error = Some(message),
                }
                if std::mem::take(&mut s.pending_refresh) {
                    s.refresh();
                }
            });
        });
    }
    fn refresh(&mut self) {
        self.load(self.run().map(|r| r.run_id.clone()));
    }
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
        for group in results.panels.chunks(3) {
            let names: Vec<_> = group.iter().map(|p| panel_name(&p.title)).collect();
            let weight = |n: &String| n.chars().count().max(10) as f32;
            let total = names.iter().map(weight).sum::<f32>();
            let mut tabs = row().w_full();
            for (tab, name) in group.iter().zip(&names) {
                let key = tab.id.clone();
                let width = w * weight(name) / total;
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
                                        if w < 340. { 11.5 } else { 13. },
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
        let mode = if columns.iter().all(|v| v.billing() == "subscription") {
            "USD · Subscription API equivalent"
        } else if columns.iter().all(|v| v.billing() == "api") {
            "USD · Estimated API spend"
        } else {
            "USD · API equivalent + estimated spend"
        };
        page = page.child(label(mode, 13., 550., ink).pt(6.));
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

fn judges(mut page: El, data: &Snapshot, w: f32, dark: bool) -> El {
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
    let audit = match &data.audit {
        Err(_) => {
            return page.child(label(
                "Audit unavailable. Tap Refresh to retry.",
                13.,
                450.,
                c.danger.fg,
            ));
        }
        Ok(a) if a.judges.is_empty() => {
            return page.child(label("No votes yet", 14., 450., c.text_base));
        }
        Ok(a) => a,
    };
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
    page.child(label("All runs · Δ leniency vs peers", 12., 450., c.text_base).pt(10.))
}

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let dark = cx.system_dark();
    let c = &oc::kit(dark).c;
    let [top, right, bottom, left] = cx.safe_area();
    let width = (cx.window_size().0 - left - right).min(540.);
    let w = width - if width < 370. { 20. } else { 36. };
    let mut heading = col().grow(1.).shrink();
    if let Some(run) = s.run() {
        heading = heading
            .child(label(&run.suite, 20., 650., c.text_strong))
            .child(label(&run.run_id, 12., 450., c.text_base));
    } else {
        heading = heading.child(label("Evaluations", 20., 650., c.text_strong));
    }
    let mut bar = row().w_full().center_y().child(heading);
    if s.data.as_ref().is_some_and(|d| d.runs.len() > 1) {
        let action = if s.choosing { "Close" } else { "Runs" };
        bar = bar.child(
            button(action)
                .w(52.)
                .disabled(s.busy)
                .child(label(action, 14., 550., c.text_strong))
                .on_press(|s: &mut State| s.choosing = !s.choosing),
        );
    }
    bar = bar.child(
        button("Refresh")
            .w(76.)
            .disabled(s.busy)
            .on_press(State::refresh)
            .child(
                el().w_full()
                    .h(32.)
                    .radius(7.)
                    .fill(c.layer_01)
                    .center()
                    .child(label(
                        if s.busy { "Loading…" } else { "Refresh" },
                        14.,
                        550.,
                        c.text_strong,
                    )),
            ),
    );
    let mut header = col().w(w).child(bar);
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
    if let Some(data) = &s.data {
        if s.choosing {
            for (i, r) in data.runs.iter().enumerate() {
                let id = r.run_id.clone();
                page = page.child(
                    button(&format!("{} {}", r.suite, id))
                        .w_full()
                        .on_press(move |s: &mut State| s.load(Some(id.clone())))
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .child(
                                    label(
                                        &r.suite,
                                        14.,
                                        550.,
                                        if i == data.active {
                                            c.success.fg
                                        } else {
                                            c.text_strong
                                        },
                                    )
                                    .grow(1.)
                                    .shrink(),
                                )
                                .child(label(&r.run_id, 12., 450., c.text_base)),
                        ),
                );
            }
        } else if let (Some(run), Some(results)) = (s.run(), &data.results) {
            let count = if run.completed_trials == run.total_trials {
                run.total_trials.to_string()
            } else {
                format!("{}/{}", run.completed_trials, run.total_trials)
            };
            page = page.child(
                label(
                    format!("{count} trials · {} variants", run.variants.len()),
                    13.,
                    450.,
                    c.text_base,
                )
                .pt(5.),
            );
            page = scores(page, run, results, &s.panel, w, dark);
            page = judges(page, data, w, dark);
        } else {
            page = page.child(label("No runs yet", 15., 500., c.text_base).pt(20.));
        }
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
                .key(if s.choosing { "runs" } else { "results" })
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
        choosing: false,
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
                if s.busy {
                    s.pending_refresh = true;
                } else {
                    let choosing = s.choosing;
                    s.refresh();
                    s.choosing = choosing;
                }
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
