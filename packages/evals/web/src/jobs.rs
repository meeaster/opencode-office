use crate::{State, button, label, link, questions::money, rule, run_link, title};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Jobs {
    running: Vec<Job>,
    recent: Vec<Job>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    job_id: String,
    state: String,
    phase: String,
    started_at: u64,
    ended_at: Option<u64>,
    heartbeat_at: u64,
    suite: Option<String>,
    panel: Option<String>,
    questions: Vec<String>,
    run_ids: Vec<String>,
    budget_usd: Option<f64>,
    spent_usd: Option<f64>,
    cells: Progress,
    votes: Progress,
    last_event: Option<String>,
}

#[derive(Deserialize)]
struct Progress {
    planned: usize,
    done: usize,
    running: Vec<Work>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Work {
    display_name: Option<String>,
    case: String,
    judge: Option<String>,
    variant: Option<String>,
    started_at: u64,
}

fn elapsed(start: u64, end: u64) -> String {
    let secs = end.saturating_sub(start) / 1000;
    if secs >= 3600 {
        format!("{}:{:02}:{:02}", secs / 3600, secs / 60 % 60, secs % 60)
    } else {
        format!("{}:{:02}", secs / 60, secs % 60)
    }
}

fn name(id: &str) -> String {
    match id {
        "astra-opus-v2" | "astra-opus" | "google-calibration" => crate::panel_name(id),
        _ => title(&id.replace(['-', '_'], " ")).replace("Deepseek", "DeepSeek"),
    }
}

impl Job {
    fn active(&self) -> bool {
        self.state == "running"
    }
    fn caption(&self) -> String {
        match self.state.as_str() {
            "running" => title(&self.phase),
            "quota_exhausted" => "Quota exhausted".into(),
            other => name(other),
        }
    }

    fn target(&self) -> String {
        if let Some(display) = self
            .progress()
            .running
            .first()
            .and_then(|v| v.display_name.as_ref())
        {
            return display.clone();
        }
        let suite = self.suite.as_deref().unwrap_or_default();
        let id = if self.phase == "grading" {
            self.votes
                .running
                .first()
                .and_then(|v| v.judge.as_deref())
                .or(self.panel.as_deref())
        } else {
            self.cells
                .running
                .first()
                .and_then(|v| v.variant.as_deref())
        };
        name(crate::api::short(suite, id.unwrap_or(suite)))
    }

    fn progress(&self) -> &Progress {
        if self.phase == "grading" {
            &self.votes
        } else {
            &self.cells
        }
    }

    fn amount(&self) -> String {
        format!("{} / {}", money(self.spent_usd), money(self.budget_usd))
    }

    fn tone(&self, dark: bool) -> rune::Color {
        let c = &oc::kit(dark).c;
        match self.state.as_str() {
            "running" | "completed" => c.success.fg,
            "failed" => c.danger.fg,
            "quota_exhausted" => c.warning.fg,
            _ => c.text_base,
        }
        .mix(c.text_strong, 0.22)
    }

    fn strip(&self, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let caption = self.caption();
        let target = self.target();
        let p = self.progress();
        let count = if p.planned == 0 {
            "—".into()
        } else {
            format!("{}/{}", p.done, p.planned)
        };
        let cost = self.amount();
        link(
            &format!("{caption} {target} {count} {cost}"),
            format!("job/{}", self.job_id),
        )
        .py(10.)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.)
                .child(label(caption, 13., 600., self.tone(dark)))
                .child(
                    label(target, 13., 500., c.text_strong)
                        .grow(1.)
                        .shrink()
                        .truncate_fade(),
                )
                .child(label(count, 13., 600., c.text_strong))
                .child(label(cost, 13., 450., c.text_base)),
        )
    }

    fn view(&self, mut page: El, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let end = if self.active() {
            js_sys::Date::now() as u64
        } else {
            self.ended_at.unwrap_or(self.heartbeat_at)
        };
        let context = [
            self.suite.as_deref(),
            self.panel
                .as_deref()
                .map(|p| crate::api::short(self.suite.as_deref().unwrap_or(""), p)),
        ]
        .into_iter()
        .flatten()
        .map(name)
        .collect::<Vec<_>>()
        .join(" · ");
        page = page.child(
            row()
                .w_full()
                .center_y()
                .pt(20.)
                .gap(8.)
                .child(
                    label(self.caption(), 22., 650., self.tone(dark))
                        .grow(1.)
                        .shrink()
                        .wrap(),
                )
                .child(label(elapsed(self.started_at, end), 16., 550., c.text_base)),
        );
        if !context.is_empty() {
            page = page.child(
                label(context, 15., 500., c.text_base)
                    .w_full()
                    .wrap()
                    .pt(4.),
            );
        }
        for (metric, p) in [("Reviews", &self.cells), ("Votes", &self.votes)] {
            if p.planned == 0 && p.done == 0 && p.running.is_empty() {
                continue;
            }
            let mut track = row().w_full().h(5.).radius(3.).fill(c.border_weak);
            if p.planned > 0 && p.done > 0 {
                track = track.child(
                    el().w(w * p.done.min(p.planned) as f32 / p.planned as f32)
                        .h(5.)
                        .radius(3.)
                        .fill(self.tone(dark)),
                );
            }
            page = page
                .child(
                    row()
                        .w_full()
                        .pt(20.)
                        .pb(8.)
                        .child(label(metric, 15., 550., c.text_strong).grow(1.))
                        .child(label(
                            format!("{}/{}", p.done, p.planned),
                            15.,
                            600.,
                            c.text_strong,
                        )),
                )
                .child(track);
            if self.active() {
                for work in &p.running {
                    let id = work
                        .judge
                        .as_deref()
                        .or(work.variant.as_deref())
                        .unwrap_or(metric);
                    let who = crate::api::short(self.suite.as_deref().unwrap_or(""), id);
                    page = page
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .gap(12.)
                                .py(10.)
                                .child(
                                    col()
                                        .grow(1.)
                                        .shrink()
                                        .child(
                                            label(
                                                work.display_name
                                                    .clone()
                                                    .unwrap_or_else(|| name(who)),
                                                15.,
                                                550.,
                                                c.text_strong,
                                            )
                                            .w_full()
                                            .wrap_anywhere(),
                                        )
                                        .child(
                                            label(&work.case, 13., 450., c.text_base)
                                                .w_full()
                                                .wrap_anywhere(),
                                        ),
                                )
                                .child(label(
                                    elapsed(work.started_at, end),
                                    14.,
                                    500.,
                                    c.text_strong,
                                )),
                        )
                        .child(rule(dark));
                }
            }
        }
        page = page.child(
            row()
                .w_full()
                .py(18.)
                .center_y()
                .child(label("Spent / budget", 14., 450., c.text_base).grow(1.))
                .child(label(self.amount(), 16., 600., c.text_strong)),
        );
        if let Some(event) = self.last_event.as_deref().filter(|text| !text.is_empty()) {
            page = page
                .child(rule(dark))
                .child(label("Last event", 13., 500., c.text_base).pt(14.))
                .child(
                    label(event, 15., 450., c.text_strong)
                        .w_full()
                        .wrap_anywhere()
                        .pt(4.)
                        .pb(18.),
                );
        }
        for id in &self.questions {
            let caption = name(crate::api::short(self.suite.as_deref().unwrap_or(""), id));
            page = page.child(rule(dark)).child(
                link(&format!("Question {caption}"), format!("question/{id}")).child(
                    row()
                        .w_full()
                        .center_y()
                        .min_h(48.)
                        .child(
                            label(caption, 15., 550., c.text_strong)
                                .grow(1.)
                                .shrink()
                                .wrap(),
                        )
                        .child(rune::icon(&oc::icons::CHEVRON_RIGHT, 19.).color(c.text_base)),
                ),
            );
        }
        for id in &self.run_ids {
            page = page
                .child(rule(dark))
                .child(run_link(id, None, self.panel.as_deref(), dark));
        }
        page
    }
}

impl Jobs {
    pub fn ticking(&self, route: &str) -> bool {
        route
            .strip_prefix("job/")
            .is_some_and(|id| self.running.iter().any(|j| j.job_id == id && j.active()))
    }
    pub fn home(&self, mut page: El, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let mut active = self.running.iter().filter(|j| j.active()).peekable();
        if active.peek().is_none() {
            return page;
        }
        page = page.child(
            row()
                .center_y()
                .gap(7.)
                .pt(14.)
                .child(el().w(7.).h(7.).radius(4.).fill(c.success.fg))
                .child(label("Running", 14., 600., c.text_strong)),
        );
        for j in active {
            page = page.child(j.strip(dark)).child(rule(dark));
        }
        page
    }
    pub fn recent(&self, mut page: El, open: bool, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        if self.recent.is_empty() {
            return page;
        }
        page = page
            .child(
                button("Recent jobs")
                    .w_full()
                    .on_press(|s: &mut State| s.recent = !s.recent)
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .child(label("Recent jobs", 15., 550., c.text_strong).grow(1.))
                            .child(label(if open { "−" } else { "+" }, 18., 500., c.text_base)),
                    ),
            )
            .child(rule(dark));
        if open {
            for j in &self.recent {
                page = page.child(j.strip(dark)).child(rule(dark));
            }
        }
        page
    }
    pub fn detail(&self, page: El, id: &str, w: f32, dark: bool) -> El {
        match self
            .running
            .iter()
            .chain(&self.recent)
            .find(|j| j.job_id == id)
        {
            Some(job) => job.view(page, w, dark),
            None => page
                .child(label("Job no longer listed", 16., 500., oc::kit(dark).c.text_base).pt(22.)),
        }
    }
}
