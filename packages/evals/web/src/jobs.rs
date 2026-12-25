use crate::{State, button, label, link, questions::money, rule, title};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum JobState {
    Running,
    Completed,
    Cancelled,
    Failed,
    QuotaStopped,
    BudgetStopped,
    ReserveStopped,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Reviewing,
    Grading,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Review,
    Judge,
    #[serde(other)]
    Unknown,
}
impl Kind {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Review => "Review",
            Self::Judge => "Judge",
            Self::Unknown => "Unknown",
        }
    }
}
#[derive(Deserialize)]
pub struct Jobs {
    #[serde(default)]
    pub simulated: bool,
    running: Vec<Job>,
    recent: Vec<Job>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    job_id: String,
    sessions: Vec<crate::session::Session>,
    machine_peaks: Option<crate::machine::Peaks>,
    backoffs: Vec<crate::machine::Backoff>,
    elapsed_s: Option<f64>,
    finish: Option<Finish>,
    overrun: bool,
    basis: Vec<String>,
    state: JobState,
    phase: Phase,
    reason: String,
    limits: Option<Limits>,
    started_at: u64,
    ended_at: Option<u64>,
    eval: Option<String>,
    panel: Option<String>,
    questions: Vec<String>,
    run_ids: Vec<String>,
    budget_usd: Option<f64>,
    spent_usd: Option<f64>,
    cells: Progress,
    votes: Progress,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    by_kind: Kinds,
    by_provider: std::collections::BTreeMap<String, ProviderLane>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderLane {
    display_name: String,
    #[serde(flatten)]
    lane: Lane,
}
#[derive(Deserialize)]
struct Kinds {
    review: Lane,
    judge: Lane,
}
#[derive(Deserialize)]
struct Lane {
    running: usize,
    current: usize,
    configured: usize,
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
    #[serde(default)]
    model: String,
    display_name: String,
    case: String,
    #[serde(default)]
    judge: Option<String>,
    #[serde(default)]
    lens_key: Option<String>,
    started_at: u64,
}

pub fn elapsed(start: u64, end: u64) -> String {
    let secs = end.saturating_sub(start) / 1000;
    if secs >= 3600 {
        format!("{}:{:02}:{:02}", secs / 3600, secs / 60 % 60, secs % 60)
    } else {
        format!("{}:{:02}", secs / 60, secs % 60)
    }
}

fn time_label(seconds: f64) -> String {
    if seconds < 60. {
        format!("{seconds:.0}s")
    } else if seconds < 3600. {
        format!("{}m", (seconds / 60.).ceil())
    } else {
        format!(
            "{}h {}m",
            (seconds / 3600.).floor(),
            (seconds % 3600. / 60.).floor()
        )
    }
}
#[derive(Deserialize)]
struct Finish {
    #[serde(rename = "p10S")]
    low: f64,
    #[serde(rename = "p50S")]
    middle: f64,
    #[serde(rename = "p90S")]
    high: f64,
}
fn link_row(name: &str, caption: &str, route: String, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    link(name, route).child(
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
    )
}
impl Job {
    fn timer(&self, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let elapsed = self
            .elapsed_s
            .unwrap_or_default()
            .max((js_sys::Date::now() - self.started_at as f64) / 1000.);
        let over = self.overrun || self.finish.as_ref().is_some_and(|f| elapsed > f.high);
        let color = if over { c.warning.fg } else { self.tone(dark) };
        let mut track = el().w(w).h(8.).radius(3.).fill(c.border_weak);
        let mut caption = String::new();
        if let Some(f) = &self.finish {
            let scale = w / elapsed.max(f.high).max(1.) as f32;
            let x = |t: f64| (t as f32 * scale).clamp(0., w);
            track = track
                .child(el().absolute(0., 2.).h(4.).w(x(elapsed)).fill(color))
                .child(
                    el().absolute(x(f.low), 0.)
                        .h(8.)
                        .w((x(f.high) - x(f.low)).max(0.))
                        .fill(color.alpha(0.3)),
                )
                .child(
                    el().absolute(x(f.middle).min(w - 2.), -2.)
                        .h(12.)
                        .w(2.)
                        .fill(c.text_strong),
                );
            caption = format!(
                "{} {}–{}",
                if over { "Overrun ·" } else { "Likely done" },
                time_label(f.low),
                time_label(f.high)
            );
        } else {
            let p = self.progress();
            if p.planned > 0 {
                track = track.child(
                    el().absolute(0., 0.)
                        .h(8.)
                        .w(w * p.done.min(p.planned) as f32 / p.planned as f32)
                        .fill(color),
                );
            }
            if over {
                caption = "Overrun".into();
            }
        }
        col().w_full().pt(9.).gap(7.).child(track).child(
            row()
                .w_full()
                .child(
                    label(
                        format!(
                            "{} elapsed",
                            crate::jobs::elapsed(0, (elapsed * 1000.) as u64)
                        ),
                        12.5,
                        480.,
                        c.text_base,
                    )
                    .grow(1.),
                )
                .child(label(caption, 12.5, 560., color.mix(c.text_strong, 0.35))),
        )
    }
    fn active(&self) -> bool {
        self.state == JobState::Running
    }
    fn caption(&self) -> &'static str {
        match self.state {
            JobState::Running => match self.phase {
                Phase::Reviewing => "Reviewing",
                Phase::Grading => "Grading",
                Phase::Unknown => "Running",
            },
            JobState::Completed => "Completed",
            JobState::Cancelled => "Cancelled",
            JobState::Failed => "Failed",
            JobState::Unknown => "Unknown",
            JobState::QuotaStopped => "Quota stopped",
            JobState::BudgetStopped => "Budget stopped",
            JobState::ReserveStopped => "Reserve stopped",
        }
    }
    fn reason(&self) -> Option<String> {
        // While a job runs, the server overwrites its reason with each request's latest transition.
        if self.active() && matches!(self.reason.as_str(), "dispatch" | "completed" | "failed") {
            return None;
        }
        let reason = self.reason.replace('_', " ");
        (!reason.is_empty() && !self.caption().eq_ignore_ascii_case(&reason)).then_some(reason)
    }
    fn target(&self) -> String {
        match self.progress().running.as_slice() {
            [] => {
                let eval = self.eval.as_deref().unwrap_or_default();
                let id = if self.phase == Phase::Grading {
                    self.panel.as_deref().unwrap_or(eval)
                } else {
                    eval
                };
                crate::id_name(crate::api::short(eval, id))
            }
            [work] => work.display_name.clone(),
            running => format!("{} running", running.len()),
        }
    }
    fn progress(&self) -> &Progress {
        if self.phase == Phase::Grading {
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
        match self.state {
            JobState::Running | JobState::Completed => c.success.fg,
            JobState::Failed => c.danger.fg,
            JobState::QuotaStopped => c.warning.fg,
            _ => c.text_base,
        }
        .mix(c.text_strong, 0.22)
    }

    fn duration(&self) -> String {
        self.elapsed_s.map_or_else(
            || "Duration unknown".into(),
            |seconds| elapsed(0, (seconds * 1000.).round() as u64),
        )
    }
    fn target_label(&self, text: &str, dark: bool) -> El {
        let mut item = row().grow(1.).shrink();
        if let [work] = self.progress().running.as_slice() {
            item = item.child(crate::Tag::display(&work.display_name, &work.model).mark(dark));
        } else {
            item = item.child(
                label(text, 13., 500., oc::kit(dark).c.text_strong)
                    .shrink()
                    .wrap_anywhere(),
            );
        }
        item
    }
    fn strip(&self, w: f32, dark: bool) -> El {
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
        if !self.active() {
            let actual = self.duration();
            return link(
                &format!("{caption} {target} {count} {cost} {actual}"),
                format!("job/{}", self.job_id),
            )
            .py(11.)
            .gap(4.)
            .child(
                crate::questions::line()
                    .gap(7.)
                    .child(label(caption, 14., 620., self.tone(dark)))
                    .child(self.target_label(&target, dark))
                    .child(crate::evals::clock(&actual, dark))
                    .child(crate::questions::arrow(dark)),
            )
            .child(
                crate::questions::line()
                    .child(label(
                        format!(
                            "{count} {}",
                            if self.phase == Phase::Grading {
                                "votes"
                            } else {
                                "reviews"
                            }
                        ),
                        13.,
                        510.,
                        c.text_base,
                    ))
                    .child(label(cost, 13., 500., c.text_base)),
            );
        }
        let range = self.finish.as_ref().map_or_else(String::new, |f| {
            format!(
                "{} {} to {}",
                if self.overrun {
                    "Overrun"
                } else {
                    "Likely done"
                },
                time_label(f.low),
                time_label(f.high)
            )
        });
        let item = link(
            &format!("{caption} {target} {count} {cost} {range}"),
            format!("job/{}", self.job_id),
        )
        .py(10.)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.)
                .child(label(caption, 13., 600., self.tone(dark)))
                .child(self.target_label(&target, dark))
                .child(label(count, 13., 600., c.text_strong))
                .child(label(cost, 13., 450., c.text_base)),
        );
        item.child(self.timer(w, dark))
    }

    fn view(
        &self,
        mut page: El,
        machine: Option<&crate::machine::Machine>,
        open: bool,
        limits_open: bool,
        w: f32,
        dark: bool,
    ) -> El {
        let c = &oc::kit(dark).c;
        let end = if self.active() {
            js_sys::Date::now() as u64
        } else {
            self.ended_at.unwrap_or(self.started_at)
        };
        let context = [
            self.eval.as_deref(),
            self.panel
                .as_deref()
                .map(|p| crate::api::short(self.eval.as_deref().unwrap_or(""), p)),
        ]
        .into_iter()
        .flatten()
        .map(crate::id_name)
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
                .child(label(
                    if self.active() {
                        elapsed(self.started_at, end)
                    } else {
                        self.duration()
                    },
                    16.,
                    550.,
                    c.text_base,
                )),
        );
        if let Some(reason) = self.reason() {
            page = page.child(
                label(title(&reason), 14., 500., c.text_base)
                    .w_full()
                    .wrap_anywhere()
                    .pt(4.),
            );
        }
        if !context.is_empty() {
            page = page.child(
                label(context, 15., 500., c.text_base)
                    .w_full()
                    .wrap()
                    .pt(4.),
            );
        }
        if self.active() {
            page = page.child(self.timer(w, dark));
            if !self.basis.is_empty() {
                page = page.child(
                    label(self.basis.join(" · "), 12., 450., c.text_base)
                        .w_full()
                        .wrap_anywhere()
                        .pt(5.),
                );
            }
        }
        for (metric, p) in [("Reviews", &self.cells), ("Votes", &self.votes)] {
            if p.planned == 0 && p.done == 0 && (p.running.is_empty() || !self.sessions.is_empty())
            {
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
                            if p.planned == 0 {
                                "—".to_string()
                            } else {
                                format!("{}/{}", p.done, p.planned)
                            },
                            15.,
                            600.,
                            c.text_strong,
                        )),
                )
                .child(track);
            if self.active() && self.sessions.is_empty() {
                for work in &p.running {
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
                                            crate::Tag::display(&work.display_name, &work.model)
                                                .button(dark),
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
        let live = machine.filter(|_| self.active());
        if self.limits.is_some() && !self.active() {
            page = page.child(rule(dark)).child(
                crate::questions::toggle("Concurrency limits", limits_open, dark)
                    .on_press(|s: &mut State| s.info = !s.info),
            );
        }
        if let Some(limits) = self
            .limits
            .as_ref()
            .filter(|_| self.active() || limits_open)
        {
            page = page.child(crate::questions::heading(
                "Running / current · configured",
                dark,
            ));
            let kinds = [
                ("Review", &limits.by_kind.review),
                ("Judge", &limits.by_kind.judge),
            ];
            for (key, lane) in kinds.into_iter().chain(
                limits
                    .by_provider
                    .values()
                    .map(|p| (p.display_name.as_str(), &p.lane)),
            ) {
                page = page.child(rule(dark)).child(
                    row()
                        .w_full()
                        .py(6.)
                        .child(
                            label(key, 14., 500., c.text_base)
                                .grow(1.)
                                .shrink()
                                .wrap_anywhere(),
                        )
                        .child(label(
                            format!("{} / {} · {}", lane.running, lane.current, lane.configured),
                            14.,
                            600.,
                            c.text_strong,
                        )),
                );
            }
        }
        page = crate::machine::job(
            page,
            live,
            self.machine_peaks.as_ref(),
            &self.backoffs,
            self.started_at,
            w,
            dark,
        );
        if !self.sessions.is_empty() {
            page = crate::session::groups(page, &self.job_id, &self.sessions, open, w, dark);
        } else if !self.active() {
            page = page.child(label("No session snapshot", 13., 450., c.text_base).pb(12.));
        }
        for id in &self.questions {
            let caption = crate::id_name(crate::api::short(self.eval.as_deref().unwrap_or(""), id));
            page = page.child(rule(dark)).child(link_row(
                &format!("Question {caption}"),
                &caption,
                format!("question/{id}"),
                dark,
            ));
        }
        for id in &self.run_ids {
            let caption = crate::run_date(id).unwrap_or_else(|| id.clone());
            page = page.child(rule(dark)).child(link_row(
                &caption,
                &caption,
                crate::run_route(id, self.panel.as_deref()),
                dark,
            ));
        }
        if !self.run_ids.is_empty() {
            page = page.child(rule(dark));
        }
        page
    }
}

impl Jobs {
    pub fn ticking(&self) -> bool {
        self.running.iter().any(Job::active)
    }
    /// Judges running for this question.
    fn judging<'a>(&'a self, question: &'a str) -> impl Iterator<Item = (&'a Job, &'a Work)> {
        self.running
            .iter()
            .filter(move |j| j.active() && j.questions.iter().any(|q| q == question))
            .flat_map(|j| j.votes.running.iter().map(move |w| (j, w)))
    }
    /// Which of a question's judge sessions are running now, by position. Each session is
    /// its ID, judge and case.
    pub fn sessions(
        &self,
        question: &str,
        sessions: &[[Option<&str>; 3]],
    ) -> std::collections::BTreeSet<usize> {
        self.judging(question)
            .filter_map(|(job, work)| {
                let key = work.lens_key.as_deref()?;
                let known = sessions.iter().position(|[id, ..]| *id == Some(key));
                // A failure from before questions owned their scores keeps its old ID. Only
                // a job for this question alone, and one such session, can stand in for it.
                known.or_else(|| {
                    let own = [work.judge.as_deref(), Some(work.case.as_str())];
                    let mut all = sessions
                        .iter()
                        .enumerate()
                        .filter(|(_, [_, judge, case])| [*judge, *case] == own);
                    let (at, _) = all.next()?;
                    (job.questions.len() == 1 && all.next().is_none()).then_some(at)
                })
            })
            .collect()
    }
    /// A page about one question leaves out judges that work for another.
    fn shown(&self, question: Option<&str>) -> impl Iterator<Item = &Job> {
        self.running.iter().filter(move |j| {
            j.active()
                && (j.phase != Phase::Grading
                    || question.is_none_or(|id| j.questions.iter().any(|q| q == id)))
        })
    }
    pub fn home(&self, mut page: El, question: Option<&str>, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let mut active = self.shown(question).peekable();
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
            page = page.child(j.strip(w, dark)).child(rule(dark));
        }
        page
    }
    pub fn recent(&self, mut page: El, open: bool, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        if self.recent.is_empty() {
            return page;
        }
        page = page
            .child(
                button("Recent jobs")
                    .expanded(open)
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
                page = page.child(j.strip(w, dark)).child(rule(dark));
            }
        }
        page
    }
    pub fn detail(
        &self,
        page: El,
        id: &str,
        machine: Option<&crate::machine::Machine>,
        open: bool,
        limits_open: bool,
        w: f32,
        dark: bool,
    ) -> El {
        match self
            .running
            .iter()
            .chain(&self.recent)
            .find(|j| j.job_id == id)
        {
            Some(job) => job.view(page, machine, open, limits_open, w, dark),
            None => page
                .child(label("Job no longer listed", 16., 500., oc::kit(dark).c.text_base).pt(22.)),
        }
    }
}

#[cfg(test)]
#[test]
fn running_jobs_show_why_they_wait_but_not_their_latest_event() {
    let reason = |state: &str, reason: &str| {
        let progress = serde_json::json!({"planned":0,"done":0,"running":[]});
        serde_json::from_value::<Job>(serde_json::json!({
            "jobId":"example","state":state,"phase":"grading","reason":reason,"startedAt":0,
            "overrun":false,"basis":[],"backoffs":[],"sessions":[],"questions":[],"runIds":[],
            "cells":progress,"votes":progress
        }))
        .unwrap()
        .reason()
    };
    for event in ["dispatch", "completed", "failed"] {
        assert_eq!(reason("running", event), None);
    }
    for (state, why) in [
        ("running", "Waiting: memory pressure"),
        ("failed", "worker lost"),
        ("quota_stopped", "quota: example"),
    ] {
        assert_eq!(reason(state, why).as_deref(), Some(why));
    }
}
#[cfg(test)]
#[test]
fn a_running_judge_belongs_to_its_own_question() {
    let job = |id: &str, questions: &[&str], key: &str| {
        serde_json::json!({
            "jobId":id,"state":"running","phase":"grading","reason":"","startedAt":0,
            "overrun":false,"basis":[],"backoffs":[],"sessions":[],"questions":questions,"runIds":[],
            "cells":{"planned":0,"done":0,"running":[]},
            "votes":{"planned":1,"done":0,"running":[
                {"displayName":"Opus","case":"rules","judge":"opus","lensKey":key,"startedAt":0}]}
        })
    };
    let jobs: Jobs = serde_json::from_value(serde_json::json!({
        "running":[job("1", &["a"], "k1"), job("2", &["b", "c"], "k2")],"recent":[]
    }))
    .unwrap();
    let shown = |q| jobs.shown(q).map(|j| j.job_id.as_str()).collect::<Vec<_>>();
    assert_eq!(shown(Some("a")), ["1"]);
    assert_eq!(shown(Some("c")), ["2"]);
    assert!(shown(Some("d")).is_empty());
    assert_eq!(shown(None), ["1", "2"]);

    let session = |id| [Some(id), Some("opus"), Some("rules")];
    let running = |q, all: &[_]| jobs.sessions(q, all).into_iter().collect::<Vec<_>>();
    assert_eq!(running("a", &[session("k0"), session("k1")]), [1]);
    assert!(running("b", &[session("k1")]).is_empty());
    // A failure with its old ID is recognized only when nothing else could be meant.
    assert_eq!(running("a", &[session("old")]), [0]);
    assert!(running("a", &[session("old"), session("older")]).is_empty());
    assert!(running("a", &[[Some("old"), Some("astra"), Some("rules")]]).is_empty());
    assert!(running("c", &[session("old")]).is_empty());
}
