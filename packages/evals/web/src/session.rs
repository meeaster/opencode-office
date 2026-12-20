use crate::{
    evals::case_name,
    label, link,
    questions::{heading, price},
    rule, title,
};
use rune::{El, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub session_id: String,
    role: String,
    case: String,
    model: Option<String>,
    status: Option<Status>,
    steps: usize,
    context: Context,
    current_tool: Option<String>,
    tools: Option<Vec<Tool>>,
    subagents: Agents,
    metrics: Metrics,
    footprint: Option<crate::machine::Footprint>,
}
#[derive(Deserialize)]
pub struct Detail {
    #[serde(flatten)]
    session: Session,
    children: Vec<Session>,
}
#[derive(Deserialize)]
struct Context {
    percent: Option<f64>,
    used: Option<u64>,
    limit: Option<u64>,
    reason: Option<String>,
}
#[derive(Deserialize)]
struct Agents {
    running: Option<usize>,
    total: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    tokens: Tokens,
    tool_calls: usize,
    estimated_cost: f64,
    reported_cost: f64,
    partial: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    input: u64,
    output: u64,
    reasoning: u64,
    cache_read: u64,
    cache_write: u64,
}
fn short(n: u64) -> String {
    match n {
        0..=999 => n.to_string(),
        1000..=999999 => format!("{:.1}k", n as f64 / 1000.),
        _ => format!("{:.1}M", n as f64 / 1e6),
    }
}
fn line(name: &str, value: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row()
        .w_full()
        .center_y()
        .gap(8.)
        .py(6.)
        .child(
            label(name, 14., 460., c.text_base)
                .grow(1.)
                .shrink()
                .wrap_anywhere(),
        )
        .child(label(value, 14., 560., c.text_strong))
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Queued,
    Cancelled,
    Running,
    Idle,
    Completed,
    Failed,
    TimedOut,
    QuotaExhausted,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ToolStatus {
    Running,
    Pending,
    Completed,
    Error,
}
impl Session {
    fn status(&self) -> &'static str {
        match self.status {
            None => "Unknown",
            Some(Status::Queued) => "Queued",
            Some(Status::Cancelled) => "Cancelled",
            Some(Status::Running) => "Running",
            Some(Status::Idle) => "Idle",
            Some(Status::Completed) => "Completed",
            Some(Status::Failed) => "Failed",
            Some(Status::TimedOut) => "Timed out",
            Some(Status::QuotaExhausted) => "Quota exhausted",
        }
    }
}
#[derive(Clone, Copy, PartialEq)]
enum Group {
    Running,
    Queued,
    Problems,
    Other,
    Completed,
}

impl Session {
    fn group(&self) -> Group {
        match self.status {
            Some(Status::Running) => Group::Running,
            Some(Status::Queued) => Group::Queued,
            Some(Status::Completed) => Group::Completed,
            Some(
                Status::Failed | Status::TimedOut | Status::QuotaExhausted | Status::Cancelled,
            ) => Group::Problems,
            Some(Status::Idle) | None => Group::Other,
        }
    }
}
fn cost<'a>(sessions: impl Iterator<Item = &'a Session>) -> String {
    let (mut usd, mut estimated, mut partial) = (0., false, false);
    for s in sessions {
        let m = &s.metrics;
        usd += m.reported_cost + m.estimated_cost;
        estimated |= m.estimated_cost > 0.;
        partial |= m.partial;
    }
    let prefix = if estimated { "≈ " } else { "" };
    format!("{prefix}{}", price(Some(usd), partial))
}

pub fn groups(mut page: El, job: &str, sessions: &[Session], open: bool, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    for (group, name) in [
        (Group::Running, "Running"),
        (Group::Queued, "Queued"),
        (Group::Problems, "Issues"),
        (Group::Other, "Other"),
        (Group::Completed, "Completed"),
    ] {
        let rows: Vec<_> = sessions.iter().filter(|s| s.group() == group).collect();
        if rows.is_empty() {
            continue;
        }
        let caption = format!("{name} · {}", rows.len());
        if group == Group::Completed {
            let total = cost(rows.iter().copied());
            let mut count = 0;
            let mut seconds = 0.;
            for f in rows.iter().filter_map(|s| s.footprint.as_ref()) {
                count += 1;
                seconds += f.cpu_seconds;
            }
            let mean = if count == 0 {
                "Mean CPU —".into()
            } else {
                format!("Mean CPU {:.1}s", seconds / count as f64)
            };
            let id = job.to_owned();
            page = page.child(rule(dark)).child(
                crate::button(&format!("{caption} · {total} · {mean}"))
                    .w_full()
                    .h(52.)
                    .on_press(move |s: &mut crate::State| {
                        s.expanded_job = (!open).then(|| id.clone());
                    })
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(8.)
                            .child(label(caption, 15., 600., c.text_strong).grow(1.))
                            .child(label(total, 13., 540., c.text_strong))
                            .child(label(mean, 12.5, 480., c.text_base))
                            .child(label(if open { "−" } else { "+" }, 18., 500., c.text_base)),
                    ),
            );
            if !open {
                continue;
            }
        } else {
            let color = if group == Group::Problems {
                c.danger.fg.mix(c.text_strong, 0.3)
            } else {
                c.text_strong
            };
            page = page.child(label(caption, 16., 620., color).py(10.));
        }
        for s in rows {
            page = page.child(rule(dark)).child(s.summary(job, w, dark));
        }
    }
    page
}
pub fn model_name(m: &str) -> String {
    let (slug, effort) = m.rsplit_once('#').unwrap_or((m, "unspecified"));
    let slug = slug.rsplit('/').next().unwrap_or(slug);
    let name =
        if let Some((version, name)) = slug.strip_prefix("gpt-").and_then(|v| v.split_once('-')) {
            format!("{} {version}", title(name))
        } else {
            title(&slug.replace('-', " ")).replace("Glm ", "GLM ")
        };
    format!("{name} · {effort}")
}
impl Session {
    fn model(&self) -> String {
        self.model
            .as_deref()
            .map_or_else(|| "Model unknown".into(), model_name)
    }
    pub fn summary(&self, job: &str, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let t = &self.metrics.tokens;
        let name = self.model();
        let status = self.status();
        let mut bar = row().w_full().h(5.).radius(3.).fill(c.border_weak);
        if let Some(p) = self.context.percent {
            bar = bar.child(
                el().h(5.)
                    .w(w * p.clamp(0., 100.) as f32 / 100.)
                    .radius(3.)
                    .fill(if p >= 90. { c.warning.fg } else { c.success.fg }),
            );
        }
        let tools = format!(
            "{} call{}{}",
            self.metrics.tool_calls,
            if self.metrics.tool_calls == 1 {
                ""
            } else {
                "s"
            },
            self.current_tool
                .as_ref()
                .map_or_else(String::new, |v| format!(" · {v}"))
        );
        let agents = format!(
            "{}/{} subagents",
            self.subagents
                .running
                .map_or_else(|| "—".into(), |n| n.to_string()),
            self.subagents.total
        );
        link(
            &format!("{} · {name} · {}", self.role, self.case),
            format!("session/{job}/{}", self.session_id),
        )
        .py(12.)
        .gap(5.)
        .child(
            row()
                .w_full()
                .gap(6.)
                .center_y()
                .child(
                    label(name, 15., 620., c.text_strong)
                        .grow(1.)
                        .shrink()
                        .wrap_anywhere(),
                )
                .child(label(cost(std::iter::once(self)), 14., 550., c.text_strong))
                .child(rune::icon(&oc::icons::CHEVRON_RIGHT, 16.).color(c.text_base)),
        )
        .child(
            row()
                .w_full()
                .gap(6.)
                .child(
                    label(
                        format!("{} · {}", title(&self.role), case_name(&self.case)),
                        13.,
                        480.,
                        c.text_base,
                    )
                    .grow(1.)
                    .shrink()
                    .wrap(),
                )
                .child(label(status, 13., 550., c.text_base)),
        )
        .child(line(
            &format!(
                "Context {}",
                self.context
                    .percent
                    .map_or_else(|| "—".into(), |p| format!("{p:.0}%"))
            ),
            &format!("↑ {}  ↓ {}", short(t.input), short(t.output)),
            dark,
        ))
        .child(bar)
        .child(line(&tools, &agents, dark))
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tool {
    name: Option<String>,
    status: Option<ToolStatus>,
    started_at: Option<u64>,
    ended_at: Option<u64>,
    duration_ms: Option<u64>,
    error: bool,
}
impl Tool {
    fn duration(&self) -> String {
        match self.duration_ms {
            Some(ms) if ms < 1000 => format!("{ms} ms"),
            Some(ms) if ms < 60000 => format!("{:.1} s", ms as f64 / 1000.),
            Some(ms) => format!("{}m {:02}s", ms / 60000, ms / 1000 % 60),
            None => match self.status {
                Some(ToolStatus::Pending) => "Pending".into(),
                Some(ToolStatus::Running) => "Running".into(),
                _ => "—".into(),
            },
        }
    }
}
fn history(mut page: El, tools: Option<&[Tool]>, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let Some(calls) = tools else {
        return page.child(label("not captured", 14., 480., c.text_base));
    };
    if calls.is_empty() {
        return page.child(line("Calls", "0", dark));
    }
    let start = calls.iter().filter_map(|t| t.started_at).min();
    let end = calls
        .iter()
        .flat_map(|t| [t.started_at, t.ended_at])
        .flatten()
        .max();
    let range = start.zip(end).filter(|(a, b)| b > a && w >= 320.);
    let width = (w * 0.24).min(112.);
    for (i, t) in calls.iter().enumerate() {
        let ink = if t.error {
            c.danger.fg.mix(c.text_strong, 0.24)
        } else {
            c.text_strong
        };
        let mut item = row()
            .w_full()
            .center_y()
            .gap(6.)
            .py(7.)
            .child(label((i + 1).to_string(), 12., 480., c.text_base).w(25.))
            .child(
                label(t.name.as_deref().unwrap_or("—"), 13.5, 520., ink)
                    .grow(1.)
                    .shrink()
                    .wrap_anywhere(),
            );
        if t.error {
            item = item.child(label("✕", 14., 650., ink));
        }
        if let Some((first, last)) = range {
            let mut bar = el().w(width).h(5.).radius(3.).fill(c.border_weak);
            if let Some(at) = t.started_at {
                let scale = width / (last - first) as f32;
                let x = ((at - first) as f32 * scale).min(width - 3.);
                let len = (t.duration_ms.unwrap_or(0) as f32 * scale).clamp(3., width - x);
                bar = bar.child(
                    el().absolute(x, 0.)
                        .w(len)
                        .h(5.)
                        .radius(3.)
                        .fill(if t.error { ink } else { c.success.fg }),
                );
            }
            item = item.child(bar);
        }
        page = page.child(rule(dark)).child(
            item.child(
                label(t.duration(), 13., 520., ink)
                    .w(70.)
                    .align(rune::Align::End),
            ),
        );
    }
    page
}
impl Detail {
    pub fn view(&self, mut page: El, job: &str, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let s = &self.session;
        let t = &s.metrics.tokens;
        page = page
            .child(
                label(s.model(), 21., 630., c.text_strong)
                    .pt(18.)
                    .w_full()
                    .wrap_anywhere(),
            )
            .child(line(
                &format!("{} · {}", title(&s.role), case_name(&s.case)),
                &cost(std::iter::once(s)),
                dark,
            ))
            .child(line(
                &format!("{} step{}", s.steps, if s.steps == 1 { "" } else { "s" }),
                s.status(),
                dark,
            ))
            .child(rule(dark));
        if let (Some(used), Some(limit)) = (s.context.used, s.context.limit) {
            page = page.child(line("Context", &format!("{used} / {limit}"), dark));
        } else if let Some(reason) = &s.context.reason {
            page = page.child(line(reason, "—", dark));
        }
        if let Some(f) = &s.footprint {
            page = page.child(rule(dark)).child(f.view(dark));
        }
        page = page.child(heading("Tokens", dark));
        for (name, n) in [
            ("Input ↑", t.input),
            ("Output ↓", t.output),
            ("Reasoning", t.reasoning),
            ("Cache read", t.cache_read),
            ("Cache write", t.cache_write),
        ] {
            page = page
                .child(rule(dark))
                .child(line(name, &n.to_string(), dark));
        }
        page = page.child(heading("Tools", dark));
        page = history(page, s.tools.as_deref(), w, dark);
        page = page.child(heading(
            &format!("Subagents · {}", self.children.len()),
            dark,
        ));
        for child in &self.children {
            page = page.child(rule(dark)).child(child.summary(job, w, dark));
        }
        page
    }
}
