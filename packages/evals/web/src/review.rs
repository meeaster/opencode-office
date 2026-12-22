use crate::{
    State, evals, label,
    questions::{heading, prose, toggle},
    rule,
};
use rune::{El, TextStyle};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    case_id: String,
    display_name: String,
    rep: usize,
    variant_id: String,
}
impl Identity {
    fn variant(&self, eval: &str) -> String {
        format!(
            "{} · rep {}",
            crate::api::short(eval, &self.variant_id),
            self.rep
        )
    }
}
#[derive(Deserialize)]
pub struct Trial {
    #[serde(default)]
    version: Option<serde_json::Value>,
    #[serde(flatten)]
    who: Identity,
    key: String,
    status: String,
    checks: Vec<Check>,
    grades: Vec<Grade>,
}
#[derive(Deserialize)]
struct Check {
    id: String,
    status: String,
    output: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grade {
    #[serde(default)]
    version: Option<serde_json::Value>,
    judge: Judge,
    draw: usize,
    score: f64,
    reason: String,
    counted: bool,
    defects: Option<Vec<Finding>>,
    false_alarms: Option<Vec<Alarm>>,
    missing_reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Judge {
    #[serde(default)]
    model: String,
    display_name: String,
}
#[derive(Deserialize)]
struct Finding {
    id: String,
    found: bool,
}
#[derive(Deserialize)]
struct Alarm {
    severity: String,
    text: String,
}

impl Trial {
    pub fn key(&self) -> &str {
        &self.key
    }
    pub fn bare(&self) -> bool {
        self.checks.is_empty() && self.grades.is_empty()
    }
}

pub fn trials(
    mut page: El,
    run: &crate::api::Run,
    rows: &[Trial],
    builds: bool,
    s: &State,
    dark: bool,
) -> El {
    let c = &oc::kit(dark).c;
    let mut index = 0;
    // Older data has no versions at all, which says nothing about one review.
    let recorded = rows
        .iter()
        .any(|t| t.version.is_some() || t.grades.iter().any(|g| g.version.is_some()));
    let unknown = |version: &Option<serde_json::Value>, model: &str| {
        recorded && version.is_none() && crate::identity::unversioned(model)
    };
    for t in rows {
        let case = evals::case_name(&t.who.case_id);
        page = page.child(heading(&case, dark));
        let mut setup = t.who.variant(&run.eval);
        if !builds
            && t.status == "completed"
            && unknown(&t.version, run.model_id(&t.who.variant_id))
        {
            setup.push_str(" · version not recorded");
        }
        let tag = crate::Tag::display(&t.who.display_name, run.model_id(&t.who.variant_id));
        page = page.child(tag.button(dark));
        if builds {
            // The result needs the saved checks, so say only how the build ended.
            let ended = match t.status.as_str() {
                "completed" => "Finished".into(),
                other => crate::id_name(other),
            };
            page = page.child(
                evals::entry(
                    "Open build",
                    format!("build/{}/{}", run.run_id, t.key),
                    &setup,
                    &ended,
                    dark,
                )
                .label(format!(
                    "Open build · {case} · {} · {setup} · {ended}",
                    t.who.display_name
                )),
            );
        } else if t.status == "completed" {
            page = page.child(
                evals::entry(
                    "Read review",
                    format!("review/{}/{}", run.run_id, t.key),
                    &setup,
                    "",
                    dark,
                )
                .label(format!(
                    "Read review · {case} · {} · {setup}",
                    t.who.display_name
                )),
            );
        } else {
            page = page.child(prose(
                &format!("{setup} · {}", t.status.replace('_', " ")),
                dark,
            ));
        }
        for check in &t.checks {
            let status = crate::title(&check.status.replace('_', " "));
            let key = match check.status.as_str() {
                "passed" => "verified",
                "failed" => "wrong",
                _ => "mixed",
            };
            page = page.child(
                rune::row()
                    .w_full()
                    .gap(5.)
                    .center_y()
                    .py(7.)
                    .child(crate::audits::badge(key, &status, dark))
                    .child(
                        label(&check.id, 13., 500., c.text_strong)
                            .shrink()
                            .wrap_anywhere(),
                    ),
            );
            if !check.output.is_empty() {
                page = page.child(prose(&check.output, dark));
            }
        }
        if !t.grades.is_empty() {
            page = page.child(rule(dark));
        }
        for g in &t.grades {
            let id = index;
            index += 1;
            let open = s.group == Some(id);
            let status = if g.counted { "" } else { " · Historical" };
            let name = format!("{} · score {}{}", g.judge.display_name, g.score, status);
            page = page.child(
                crate::questions::line()
                    .gap(5.)
                    .child(crate::Tag::display(&g.judge.display_name, &g.judge.model).button(dark))
                    .child(
                        crate::button(&name)
                            .min_w(48.)
                            .expanded(open)
                            .on_press(move |s: &mut State| s.group = (!open).then_some(id))
                            .child(
                                rune::row()
                                    .center_y()
                                    .child(label(
                                        format!("{}{}", g.score, status),
                                        14.,
                                        600.,
                                        c.text_strong,
                                    ))
                                    .child(crate::questions::chevron(open, dark)),
                            ),
                    ),
            );
            if open {
                page = page
                    .child(prose(
                        &format!(
                            "Draw {} · {}{}",
                            g.draw,
                            if g.counted {
                                "Included in score"
                            } else {
                                "Excluded from current score"
                            },
                            if unknown(&g.version, &g.judge.model) {
                                " · Version not recorded"
                            } else {
                                ""
                            }
                        ),
                        dark,
                    ))
                    .child(prose(&g.reason, dark));
                if let Some(reason) = &g.missing_reason {
                    page = page.child(prose(reason, dark));
                }
                for d in g.defects.iter().flatten() {
                    page = page.child(prose(
                        &format!("{} · {}", if d.found { "Found" } else { "Missed" }, d.id),
                        dark,
                    ));
                }
                if let Some(alarms) = &g.false_alarms {
                    if alarms.is_empty() {
                        page = page.child(prose("No false alarms", dark));
                    }
                    for alarm in alarms {
                        page = page.child(prose(
                            &format!("False alarm · {}: {}", alarm.severity, alarm.text),
                            dark,
                        ));
                    }
                }
                page = page.child(rune::el().h(8.));
            }
            page = page.child(rule(dark));
        }
    }
    page
}

#[derive(Deserialize)]
pub struct Review {
    #[serde(flatten)]
    who: Identity,
    eval: String,
    text: String,
}
impl Review {
    pub fn view(&self, mut page: El, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        page = page
            .child(
                label(
                    evals::case_name(&self.who.case_id),
                    22.,
                    640.,
                    c.text_strong,
                )
                .pt(16.)
                .w_full()
                .wrap(),
            )
            .child(crate::Tag::display(&self.who.display_name, "").button(dark))
            .child(prose(&self.who.variant(&self.eval), dark).pb(12.))
            .child(rule(dark));
        // Historical artifacts concatenate text events without recording boundaries.
        // Restore paragraph spacing before a joined bold lead-in only in the view.
        let mut fence = None;
        for line in self.text.lines() {
            let trimmed = line.trim_start();
            if let Some(marker) = fence {
                if trimmed.starts_with(marker) {
                    fence = None;
                } else {
                    page = page.child(
                        label(line, 13., 450., c.text_strong)
                            .font(TextStyle::new(13., 450.).mono().lh(19.))
                            .w_full()
                            .wrap_anywhere()
                            .py(2.),
                    );
                }
            } else if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                fence = Some(&trimmed[..3]);
            } else if trimmed.is_empty() {
                page = page.child(rune::el().h(8.));
            } else {
                let mut rest = line;
                while let Some(at) = joined_heading(rest) {
                    page = page
                        .child(paragraph(&rest[..at], dark))
                        .child(rune::el().h(10.));
                    rest = &rest[at..];
                }
                page = page.child(paragraph(rest, dark));
            }
        }
        page.pb(24.)
    }
}

fn joined_heading(line: &str) -> Option<usize> {
    line.match_indices("**").find_map(|(at, _)| {
        if !line[..at].ends_with(['.', '!', '?']) {
            return None;
        }
        let (lead, _) = line[at + 2..].split_once("**")?;
        lead.ends_with(':').then_some(at)
    })
}

fn paragraph(line: &str, dark: bool) -> El {
    let trimmed = line.trim_start();
    let hashes = trimmed.len() - trimmed.trim_start_matches('#').len();
    let heading = (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(' ');
    let bullet = ["- ", "* ", "+ "]
        .into_iter()
        .find_map(|mark| trimmed.strip_prefix(mark));
    let body = if heading {
        &trimmed[hashes + 1..]
    } else {
        bullet.unwrap_or(trimmed)
    };
    let mut content = if bullet.is_some() {
        "•  ".to_owned()
    } else {
        String::new()
    };
    let mut spans = Vec::new();
    inline(body, &mut content, &mut spans);
    let style = if heading {
        TextStyle::new(17., 620.).lh(24.)
    } else {
        TextStyle::new(15., 440.).lh(22.)
    };
    rune::rich(content, spans)
        .font(style)
        .color(oc::kit(dark).c.text_strong)
        .pt(if heading { 12. } else { 4. })
        .pb(4.)
        .pl(((line.len() - trimmed.len()).min(6) * 6) as f32)
        .w_full()
        .wrap_anywhere()
}

fn inline(mut src: &str, content: &mut String, spans: &mut Vec<rune::Span>) {
    let mut bold = false;
    while !src.is_empty() {
        if let Some(rest) = src.strip_prefix("**")
            && (bold || rest.contains("**"))
        {
            bold = !bold;
            src = rest;
            continue;
        }
        let start = content.len();
        let code = src.strip_prefix('`').and_then(|rest| rest.split_once('`'));
        if let Some((literal, rest)) = code {
            content.push_str(literal);
            src = rest;
        } else {
            let end = src
                .char_indices()
                .skip(1)
                .find(|(_, ch)| matches!(ch, '*' | '`'))
                .map_or(src.len(), |(i, _)| i);
            content.push_str(&src[..end]);
            src = &src[end..];
        }
        if (bold || code.is_some()) && start < content.len() {
            let mut span = rune::Span::new(start, content.len());
            if bold {
                span = span.bold();
            }
            if code.is_some() {
                span = span.mono().size(13.);
            }
            spans.push(span);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contribution {
    id: String,
    title: String,
    reviews: usize,
    eligible_grades: usize,
    pair_votes: Option<usize>,
}

impl Contribution {
    pub fn voted(&self) -> bool {
        self.pair_votes.is_some()
    }
}

#[derive(Deserialize)]
pub struct Simulation {
    task: String,
    source: String,
    revision: String,
    runtime: String,
    roles: Vec<Role>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Role {
    role: String,
    model: String,
    wall_ms: u64,
    elapsed_ms: u64,
    guide: Option<String>,
    usage: Option<Usage>,
    sessions: Vec<Session>,
}
#[derive(Deserialize)]
struct Usage {
    input: u64,
    output: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    child: bool,
    wall_ms: Option<u64>,
    tools: Vec<Tool>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tool {
    name: String,
    wall_ms: Option<u64>,
}

fn duration(ms: Option<u64>) -> String {
    ms.map(|n| format!("{n} ms"))
        .unwrap_or_else(|| "Time unknown".into())
}

pub fn trail(mut page: El, results: &crate::api::Results, s: &State, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    if let Some(questions) = &results.questions {
        let many = questions.len() > 2;
        if many {
            page = page
                .child(
                    toggle(
                        &format!("Used by · {} questions", questions.len()),
                        s.gaps,
                        dark,
                    )
                    .on_press(|s: &mut State| s.gaps = !s.gaps),
                )
                .child(rule(dark));
        } else if !questions.is_empty() {
            page = page.child(heading("Used by", dark));
        }
        if !many || s.gaps {
            for q in questions {
                let n = q.reviews;
                let grades = q.eligible_grades;
                let mut caption = format!(
                    "{n} review{} · {grades} eligible grade{}",
                    if n == 1 { "" } else { "s" },
                    if grades == 1 { "" } else { "s" }
                );
                // These count reviews and grades. A build run holds neither.
                if results.builds {
                    caption.clear();
                } else if let Some(count) = q.pair_votes {
                    caption.push_str(&format!(
                        " · {count} pair vote{}",
                        if count == 1 { "" } else { "s" }
                    ));
                }
                page = page.child(evals::entry(
                    &q.title,
                    format!("question/{}", q.id),
                    &caption,
                    "",
                    dark,
                ));
            }
        }
    } else {
        page = page.child(prose("Question links unavailable.", dark));
    }
    let Some(sim) = &results.simulation else {
        return page;
    };
    page = page
        .child(heading("Saved work", dark))
        .child(prose("Scripted replies and usage · no charges", dark));
    page = page.child(
        toggle("Task and starting code", s.info, dark).on_press(|s: &mut State| s.info = !s.info),
    );
    if s.info {
        page = page
            .child(prose(&sim.task, dark))
            .child(prose(&sim.source, dark))
            .child(prose(
                &format!("{} · commit {}", sim.runtime, sim.revision),
                dark,
            ));
    }
    page = page.child(rule(dark));
    for (idx, role) in sim.roles.iter().enumerate() {
        let open = s.saved_role == Some(idx);
        let name = if role.guide.is_some() {
            format!("Review · {}", role.role)
        } else {
            "Blind grading".into()
        };
        page = page.child(
            toggle(&format!("{name} · {} ms", role.wall_ms), open, dark)
                .on_press(move |s: &mut State| s.saved_role = (!open).then_some(idx)),
        );
        if open {
            page = page.child(crate::Tag::display(&role.model, "").button(dark));
            let tokens = role
                .usage
                .as_ref()
                .map(|u| format!("{} in · {} out", u.input, u.output))
                .unwrap_or_else(|| "Usage incomplete".into());
            page = page.child(prose(
                &format!(
                    "{tokens} · Price unknown\n{} ms including setup",
                    role.elapsed_ms
                ),
                dark,
            ));
            if let Some(text) = &role.guide {
                page = page
                    .child(prose("code-review · advertised and loaded", dark))
                    .child(prose(&format!("guide.txt: {text}"), dark));
            } else {
                page = page.child(prose("Both reviews in one request · no tools", dark));
            }
            for session in &role.sessions {
                let name = if session.child {
                    "Subagent"
                } else {
                    "Main session"
                };
                page = page.child(
                    label(
                        format!("{name} · {}", duration(session.wall_ms)),
                        14.,
                        560.,
                        c.text_strong,
                    )
                    .pt(8.)
                    .pb(4.),
                );
                for tool in &session.tools {
                    page = page.child(
                        rune::row()
                            .w_full()
                            .center_y()
                            .gap(6.)
                            .child(rune::icon(&oc::icons::CHECK, 14.).color(c.success.fg))
                            .child(
                                label(&tool.name, 14., 450., c.text_base)
                                    .grow(1.)
                                    .shrink()
                                    .wrap(),
                            )
                            .child(label(duration(tool.wall_ms), 13., 450., c.text_base))
                            .py(4.),
                    );
                }
            }
            page = page.child(rune::el().h(8.));
        }
        page = page.child(rule(dark));
    }
    page.child(heading("Scores and checks", dark))
}
