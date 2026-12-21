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
    session_id: Option<String>,
    role: Role,
    server_id: Option<String>,
    wall_ms: Option<u64>,
    status_reason: Option<String>,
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
    Invalid,
    TimedOut,
    QuotaExhausted,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ToolStatus {
    Running,
    Pending,
    Completed,
    Error,
    #[serde(other)]
    Unknown,
}
impl Session {
    fn status(&self) -> &'static str {
        match self.status {
            None | Some(Status::Unknown) => "Unknown",
            Some(Status::Queued) => "Queued",
            Some(Status::Cancelled) => "Cancelled",
            Some(Status::Running) => "Running",
            Some(Status::Idle) => "Idle",
            Some(Status::Completed) => "Completed",
            Some(Status::Invalid) => "Invalid response",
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
                Status::Failed
                | Status::Invalid
                | Status::TimedOut
                | Status::QuotaExhausted
                | Status::Cancelled,
            ) => Group::Problems,
            Some(Status::Idle | Status::Unknown) | None => Group::Other,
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

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    Review,
    Judge,
    Subagent,
    #[serde(other)]
    Unknown,
}
impl Role {
    fn name(&self) -> &'static str {
        match self {
            Self::Review => "Review",
            Self::Judge => "Judge",
            Self::Subagent => "Subagent",
            Self::Unknown => "Unknown",
        }
    }
}
fn mean_cpu(rows: &[&Session]) -> Option<f64> {
    let mut servers = std::collections::HashMap::new();
    let (mut seconds, mut count) = (0., 0);
    for s in rows {
        // Anonymous rows cannot be deduplicated by shared server.
        s.session_id.as_ref()?;
        let Some(f) = &s.footprint else { continue };
        if let Some(id) = &s.server_id {
            // CPU is cumulative; earlier sessions may carry earlier server samples.
            let peak = servers.entry(id).or_insert(0_f64);
            *peak = peak.max(f.cpu_seconds);
        } else {
            seconds += f.cpu_seconds;
            count += 1;
        }
    }
    count += servers.len();
    (count > 0).then(|| (seconds + servers.values().sum::<f64>()) / count as f64)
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
            let mean =
                mean_cpu(&rows).map_or("Mean CPU —".to_owned(), |v| format!("Mean CPU {v:.1}s"));
            let id = job.to_owned();
            page = page.child(rule(dark)).child(
                crate::button(&format!("{caption} · {total} · {mean}"))
                    .expanded(open)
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
            if rows.iter().any(|s| s.server_id.is_some()) {
                page = page
                    .child(label("Shared servers counted once", 12.5, 450., c.text_base).pb(6.));
            }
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
    fn elapsed(&self) -> String {
        self.wall_ms
            .map_or_else(|| "—".into(), |ms| format!("{:.1}s", ms as f64 / 1000.))
    }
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
        let mut header = row()
            .w_full()
            .gap(6.)
            .center_y()
            .child(row().grow(1.).shrink().child(if self.session_id.is_some() {
                crate::Tag::display(&name, self.model.as_deref().unwrap_or("")).mark(dark)
            } else {
                crate::Tag::display(&name, self.model.as_deref().unwrap_or("")).button(dark)
            }))
            .child(label(cost(std::iter::once(self)), 14., 550., c.text_strong));
        let container = if let Some(id) = &self.session_id {
            header = header.child(rune::icon(&oc::icons::CHEVRON_RIGHT, 16.).color(c.text_base));
            link(
                &format!("{} · {name} · {}", self.role.name(), self.case),
                format!("session/{job}/{id}"),
            )
        } else {
            rune::col().w_full()
        };
        let summary = container
            .py(12.)
            .gap(5.)
            .child(header)
            .child(
                row()
                    .w_full()
                    .gap(6.)
                    .child(
                        label(
                            format!("{} · {}", self.role.name(), case_name(&self.case)),
                            13.,
                            480.,
                            c.text_base,
                        )
                        .grow(1.)
                        .shrink()
                        .wrap(),
                    )
                    .child(label(
                        format!("{status} · {}", self.elapsed()),
                        13.,
                        550.,
                        c.text_base,
                    )),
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
            .child(bar);
        if self.group() == Group::Completed
            && self.metrics.tool_calls == 0
            && self.subagents.total == 0
        {
            summary
        } else {
            summary.child(line(&tools, &agents, dark))
        }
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
                crate::Tag::display(&s.model(), s.model.as_deref().unwrap_or(""))
                    .button(dark)
                    .py(10.),
            )
            .child(line(
                &format!("{} · {}", s.role.name(), case_name(&s.case)),
                &cost(std::iter::once(s)),
                dark,
            ))
            .child(line(
                &format!("{} step{}", s.steps, if s.steps == 1 { "" } else { "s" }),
                s.status(),
                dark,
            ))
            .child(rule(dark));
        if let Some(reason) = &s.status_reason {
            page = page.child(
                label(reason, 14., 450., c.text_base)
                    .w_full()
                    .wrap_anywhere(),
            );
        }
        page = page.child(line("Elapsed", &s.elapsed(), dark));
        if let (Some(used), Some(limit)) = (s.context.used, s.context.limit) {
            page = page.child(line("Context", &format!("{used} / {limit}"), dark));
        } else if let Some(reason) = &s.context.reason {
            page = page.child(line(reason, "—", dark));
        }
        if let Some(f) = &s.footprint {
            if s.server_id.is_some() {
                page = page.child(heading("Shared server", dark));
            }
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

#[cfg(test)]
#[test]
fn shared_cpu_counts_once_but_costs_remain_per_session() {
    let sample = |id: Option<&str>, cpu: u64| {
        serde_json::from_value::<Session>(serde_json::json!({
            "sessionId":"s","role":"judge","case":"c","serverId":id,"wallMs":1250,
            "status":"completed","steps":1,"context":{},"subagents":{"total":0},
            "footprint":{"peakRssBytes":0,"cpuSeconds":cpu,"diskBytes":0},
            "metrics":{"tokens":{"input":1,"output":1,"reasoning":0,"cacheRead":0,"cacheWrite":0},
                "toolCalls":0,"estimatedCost":0,"reportedCost":1,"partial":false}
        }))
        .unwrap()
    };
    let sessions = [
        sample(Some("a"), 1),
        sample(Some("a"), 2),
        sample(Some("b"), 4),
        sample(None, 6),
        sample(None, 8),
    ];
    let rows: Vec<_> = sessions.iter().collect();
    assert_eq!(mean_cpu(&rows), Some(5.));
    assert_eq!(cost(sessions.iter()), "$5.00");
}
