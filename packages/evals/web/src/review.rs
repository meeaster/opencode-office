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
        let mut fence = None;
        for line in self.text.lines() {
            let trimmed = line.trim_start();
            if let Some(marker) = fence {
                if trimmed.starts_with(marker) {
                    fence = None;
                    continue;
                }
                page = page.child(
                    label(line, 13., 450., c.text_strong)
                        .font(TextStyle::new(13., 450.).mono().lh(19.))
                        .w_full()
                        .wrap_anywhere()
                        .py(2.),
                );
            } else if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                fence = Some(if trimmed.starts_with("```") {
                    "```"
                } else {
                    "~~~"
                });
            } else if trimmed.is_empty() {
                page = page.child(rune::el().h(8.));
            } else if let Some(title) = trimmed
                .trim_start_matches('#')
                .strip_prefix(' ')
                .filter(|_| trimmed.starts_with('#'))
            {
                page = page.child(heading(title, dark));
            } else {
                let strong = trimmed.starts_with("**") && trimmed.ends_with("**");
                let content = if strong && trimmed.len() > 4 {
                    &trimmed[2..trimmed.len() - 2]
                } else {
                    line
                };
                page = page.child(
                    label(
                        content,
                        15.,
                        if strong { 620. } else { 440. },
                        c.text_strong,
                    )
                    .font(TextStyle::new(15., if strong { 620. } else { 440. }).lh(22.))
                    .w_full()
                    .wrap_anywhere()
                    .py(4.),
                );
            }
        }
        page.pb(24.)
    }
}
