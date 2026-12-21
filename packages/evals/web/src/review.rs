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
    fn setup(&self, eval: &str) -> String {
        format!(
            "{} · {} · rep {}",
            self.display_name,
            crate::api::short(eval, &self.variant_id),
            self.rep
        )
    }
}
#[derive(Deserialize)]
pub struct Trial {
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

pub fn trials(mut page: El, run: &crate::api::Run, rows: &[Trial], s: &State, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut index = 0;
    for t in rows {
        page = page.child(heading(&evals::case_name(&t.who.case_id), dark));
        let setup = t.who.setup(&run.eval);
        if t.status == "completed" {
            page = page.child(evals::entry(
                "Read review",
                format!("review/{}/{}", run.run_id, t.key),
                &setup,
                "",
                dark,
            ));
        } else {
            page = page.child(prose(
                &format!("{setup} · {}", t.status.replace('_', " ")),
                dark,
            ));
        }
        for check in &t.checks {
            page = page.child(
                label(
                    format!(
                        "{} · {}",
                        crate::title(&check.status.replace('_', " ")),
                        check.id
                    ),
                    14.,
                    540.,
                    c.text_strong,
                )
                .pt(10.)
                .pb(6.)
                .w_full()
                .wrap_anywhere(),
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
            let name = format!("{} · {}{}", g.judge.display_name, g.score, status);
            page = page.child(
                toggle(&name, open, dark)
                    .on_press(move |s: &mut State| s.group = (!open).then_some(id)),
            );
            if open {
                page = page
                    .child(prose(
                        &format!(
                            "Draw {} · {}",
                            g.draw,
                            if g.counted {
                                "Included in score"
                            } else {
                                "Excluded from current score"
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
            .child(prose(&self.who.setup(&self.eval), dark).pb(12.))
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
