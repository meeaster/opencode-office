use crate::{
    evals::case_name,
    label, link,
    questions::{heading, price},
    rule, title,
};
use rune::{El, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
pub type Tools = BTreeMap<String, BTreeSet<String>>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub session_id: String,
    role: String,
    case: String,
    model: Option<String>,
    status: Option<String>,
    steps: usize,
    context: Context,
    current_tool: Option<String>,
    subagents: Agents,
    metrics: Metrics,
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
    errors: usize,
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
impl Session {
    pub fn observe(&self, tools: &mut Tools) {
        if let Some(tool) = &self.current_tool {
            tools
                .entry(self.session_id.clone())
                .or_default()
                .insert(tool.clone());
        }
    }
    fn model(&self) -> String {
        let Some(m) = &self.model else {
            return "Model unknown".into();
        };
        let (slug, effort) = m.rsplit_once('#').unwrap_or((m, "unspecified"));
        let slug = slug.rsplit('/').next().unwrap_or(slug);
        let name = if let Some((version, name)) =
            slug.strip_prefix("gpt-").and_then(|v| v.split_once('-'))
        {
            format!("{} {version}", title(name))
        } else {
            title(&slug.replace('-', " ")).replace("Glm ", "GLM ")
        };
        format!("{name} · {effort}")
    }
    fn cost(&self) -> String {
        let m = &self.metrics;
        let approx = if m.estimated_cost > 0. { "≈ " } else { "" };
        format!(
            "{approx}{}",
            price(Some(m.reported_cost + m.estimated_cost), m.partial)
        )
    }
    pub fn summary(&self, job: &str, w: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let t = &self.metrics.tokens;
        let name = self.model();
        let status = title(
            &self
                .status
                .as_deref()
                .unwrap_or("unknown")
                .replace('_', " "),
        );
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
            "{} calls{}",
            self.metrics.tool_calls,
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
                .child(label(self.cost(), 14., 550., c.text_strong))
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
impl Detail {
    pub fn view(&self, mut page: El, job: &str, w: f32, dark: bool, tools: &Tools) -> El {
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
                &s.cost(),
                dark,
            ))
            .child(line(
                &format!("{} step{}", s.steps, if s.steps == 1 { "" } else { "s" }),
                &title(s.status.as_deref().unwrap_or("unknown")),
                dark,
            ))
            .child(rule(dark));
        if let (Some(used), Some(limit)) = (s.context.used, s.context.limit) {
            page = page.child(line("Context", &format!("{used} / {limit}"), dark));
        } else if let Some(reason) = &s.context.reason {
            page = page.child(line(reason, "—", dark));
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
        page = page.child(heading("Tools", dark)).child(line(
            &format!("{} calls", s.metrics.tool_calls),
            &format!("{} errors", s.metrics.errors),
            dark,
        ));
        if let Some(names) = tools.get(&s.session_id) {
            for name in names {
                page = page.child(rule(dark)).child(line(
                    name,
                    if Some(name) == s.current_tool.as_ref() {
                        "Current"
                    } else {
                        "Observed"
                    },
                    dark,
                ));
            }
        } else if let Some(name) = &s.current_tool {
            page = page.child(line(name, "Current", dark));
        }
        if s.metrics.tool_calls > 0 {
            page = page.child(label("Tool history unavailable", 13., 450., c.text_base).pt(4.));
        }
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
