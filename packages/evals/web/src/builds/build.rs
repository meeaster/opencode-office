//! One build: checks, the patch by file, then how it ran.
use super::*;

pub fn detail(mut page: El, b: &Build, s: &State, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let (key, word) = outcome(text(&b.outcome, ""));
    page = page
        .child(
            label(
                case_name(text(&b.case_id, "unknown request")),
                22.,
                650.,
                c.text_strong,
            )
            .w_full()
            .wrap_anywhere()
            .pt(16.)
            .pb(4.),
        )
        .child(pill(b, dark))
        .child(note(spent(b), dark).pt(3.));
    let reasons = reasons(&b.reasons);
    let mut result = row()
        .w_full()
        .center_y()
        .flex_wrap()
        .gap(7.)
        .py(6.)
        .child(badge(key, word, dark));
    if let Some(flag) = model_flag(&b.model, dark) {
        result = result.child(flag);
    }
    page = page.child(result);
    if !reasons.is_empty() {
        page = page.child(strong(reasons, dark).w_full().wrap());
    }
    // Its passes prove nothing until someone has looked at these lines.
    let waiting = b
        .reasons
        .items
        .iter()
        .any(|r| r.as_deref() == Some("mentions_checks"));
    for m in b.mentions.items.iter().filter(|_| waiting) {
        let path = text(&m.path, "Unknown file");
        let at = format!("{path}:{}", count(&m.line));
        page = page
            .child(note(&at, dark).w_full().wrap_anywhere().pt(6.))
            .child(code(text(&m.text, "Unreadable line"), dark));
    }
    if !b.checks.readable {
        page = page.child(unreadable("the checks", dark));
    } else if b.checks.items.is_empty() {
        page = page
            .child(heading("Essential checks", dark))
            .child(row().child(badge("awaiting", "Did not run", dark)));
    }
    let rows = || b.checks.items.iter().enumerate();
    // A check that doesn't say which kind it is must not hide among the optional ones.
    for (name, essential) in [("Essential checks", true), ("Other checks", false)] {
        let group: Vec<_> = rows()
            .filter(|(_, c)| c.essential.unwrap_or(true) == essential)
            .collect();
        if group.is_empty() {
            continue;
        }
        let good = group
            .iter()
            .filter(|(_, c)| c.status.as_deref() == Some("passed"))
            .count();
        page = page
            .child(
                line()
                    .pt(19.)
                    .pb(8.)
                    .child(label(name, 17., 620., c.text_strong))
                    .child(note(
                        if waiting {
                            "Not counted".into()
                        } else {
                            format!("{good}/{}", group.len())
                        },
                        dark,
                    )),
            )
            .child(rule(dark));
        for (i, check) in group {
            page = page
                .child(check.view(i, waiting, s, dark))
                .child(rule(dark));
        }
    }
    page = lenses::of_build(page, b, s, dark);
    page = files(page, b, s, dark);
    if !b.files.readable || b.files.items.len() > FILES {
        page = page.child(spaced_rule(14., dark));
    }
    page = page.child(
        toggle("Request", s.build.request, dark)
            .on_press(|s: &mut State| s.build.request = !s.build.request),
    );
    if s.build.request {
        page = page.child(prose(text(&b.request, "Request not recorded."), dark).pb(12.));
    }
    page = page.child(rule(dark)).child(
        toggle("Run details", s.build.details, dark)
            .on_press(|s: &mut State| s.build.details = !s.build.details),
    );
    if s.build.details {
        page = details(page, b, dark);
    }
    page
}
fn details(mut page: El, b: &Build, dark: bool) -> El {
    let fact = |name: &str, value: El| {
        line()
            .min_h(34.)
            .gap(10.)
            .child(note(name, dark).w(74.))
            .child(row().grow(1.).shrink().child(value))
    };
    let words = |text: &str| strong(text, dark).shrink().wrap_anywhere();
    page = page.child(fact("Ended", words(&ended(b.end.as_deref()))));
    if let Some(cost) = b.cost.as_ref().filter(|c| c.usd.is_some()) {
        page = page.child(fact("Cost", words(&basis([cost].into_iter()))));
        for text in cost_notes(&[cost]) {
            page = page.child(prose(text, dark));
        }
    }
    if let Some(m) = b.model.as_ref() {
        if let Some(r) = m.requested.as_ref() {
            page = page.child(fact(
                "Requested",
                tag(&r.display_name, r.model.as_deref()).button(dark),
            ));
        }
        let names = answered(&b.model);
        page = page.child(fact(
            "Answered",
            words(if names.is_empty() { "Unknown" } else { &names }),
        ));
        for helper in &m.auxiliary.items {
            let purpose = match helper.purpose.as_deref() {
                None | Some("unspecified") => String::new(),
                Some(purpose) => format!(" · {}", crate::id_name(purpose)),
            };
            page = page.child(fact(
                "Helper",
                words(&format!("{}{purpose}", text(&helper.model, "Unknown"))),
            ));
        }
    }
    if let Some(run) = b.run_id.as_deref() {
        let date = run_date(run).unwrap_or_else(|| run.into());
        page = page.child(entry("Full run", format!("run/{run}"), "", &date, dark));
    }
    page
}
impl Check {
    fn view(&self, i: usize, waiting: bool, s: &State, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let open = s.build.section == Some(format!("check-{i}"));
        let (key, word) = match self.status.as_deref() {
            Some("passed") if waiting => ("awaiting", "Passed, not counted"),
            Some("passed") => ("verified", "Passed"),
            Some("failed") => ("wrong", "Failed"),
            Some("did_not_run") => ("awaiting", "Did not run"),
            _ => ("mixed", "Result unknown"),
        };
        let name = self
            .behavior
            .as_deref()
            .or(self.id.as_deref())
            .unwrap_or("Unreadable check");
        let mut words = col().w(0.).grow(1.).gap(3.).child(
            label(name, 14., 540., c.text_strong)
                .w_full()
                .wrap_anywhere(),
        );
        if key != "verified" {
            words = words.child(note(word, dark));
        }
        let mut out = col().w_full().child(
            col()
                .role("button")
                .focusable(true)
                .label(format!("{word}: {name}"))
                .min_h(46.)
                .w_full()
                .expanded(open)
                .on_press(move |s: &mut State| {
                    s.build.section = (!open).then(|| format!("check-{i}"))
                })
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(7.)
                        .py(8.)
                        .child(status(key, dark))
                        .child(words)
                        .child(chevron(open, dark)),
                ),
        );
        if !open {
            return out;
        }
        let failed = self
            .tests
            .as_ref()
            .and_then(|t| *t.failed)
            .filter(|n| *n > 0);
        let detail = match (failed, self.reason.as_deref()) {
            (Some(n), _) => {
                let ran = self.tests.as_ref().and_then(|t| *t.ran);
                let ran = ran.map_or_else(|| "—".into(), |n| plural(n, "test"));
                format!("{n} of {ran} failed")
            }
            (None, Some(reason)) => check_reason(reason),
            (None, None) => match self.tests.as_ref().and_then(|t| *t.ran) {
                Some(n) => plural(n, "test"),
                None => "No detail recorded".into(),
            },
        };
        out = out.child(prose(&detail, dark));
        for failure in &self.failures.items {
            out = out.child(
                row()
                    .w_full()
                    .gap(5.)
                    .py(3.)
                    .child(status("wrong", dark))
                    .child(
                        prose(text(failure, "Unreadable failure"), dark)
                            .w(0.)
                            .grow(1.),
                    ),
            );
        }
        if let Some(output) = self.output.as_deref().filter(|o| !o.trim().is_empty()) {
            out = out.child(code(output, dark));
        }
        out.pb(6.)
    }
}
fn check_reason(code: &str) -> String {
    match code {
        "test_failed" => "Test failed",
        "nonzero_exit" => "Exited with an error",
        "no_report" => "No test report",
        "invalid_report" => "Unreadable test report",
        "wrong_test_count" => "Wrong number of tests ran",
        "timed_out" => "Ran out of time",
        "patch_invalid" => "Patch doesn’t apply",
        "no_patch" => "No patch",
        "interrupted" => "Interrupted",
        "runner_error" => "Runner error",
        other => return crate::id_name(other),
    }
    .into()
}
pub(super) fn change(f: &File) -> String {
    let mut parts = vec![];
    if let Some(status) = f.status.as_deref().filter(|s| *s != "modified") {
        parts.push(title(status));
    }
    parts.push(if f.binary.unwrap_or_default() {
        "binary".into()
    } else {
        format!("+{} −{}", count(&f.added), count(&f.removed))
    });
    parts.join(" · ")
}
fn files(mut page: El, b: &Build, s: &State, dark: bool) -> El {
    page = page.child(
        line()
            .pt(19.)
            .pb(8.)
            .child(label("Patch", 17., 620., oc::kit(dark).c.text_strong))
            .child(note(
                if b.files.readable {
                    plural(b.files.items.len() as u64, "file")
                } else {
                    String::new()
                },
                dark,
            )),
    );
    if !b.files.readable {
        let why = match b.patch_unavailable.as_deref() {
            Some("no_change") => "Nothing changed".into(),
            Some("too_large") => "Too large to save".into(),
            Some("contains_credential") => "Not saved: contained a credential".into(),
            Some("capture_failed") => "Couldn’t be captured".into(),
            Some("no_build_record") => "No build record".into(),
            Some("unreadable") | None => "Unreadable".into(),
            Some(other) => crate::id_name(other),
        };
        return page.child(prose(&why, dark));
    }
    page = page.child(rule(dark));
    let all = s.build.files || b.files.items.len() <= FILES;
    let shown = if all { b.files.items.len() } else { FILES };
    for f in &b.files.items[..shown] {
        let (folder, name) = patch::split(text(&f.path, "Unreadable file"));
        let changed = change(f);
        let mut words = col().w(0.).grow(1.).gap(2.).child(
            line()
                .gap(8.)
                .child(strong(name, dark).shrink().wrap_anywhere())
                .child(note(&changed, dark)),
        );
        if !folder.is_empty() {
            words = words.child(note(folder, dark).w_full().wrap_anywhere());
        }
        let body = row()
            .w_full()
            .center_y()
            .gap(6.)
            .py(9.)
            .min_h(44.)
            .child(words);
        let route = f.path.as_deref().and_then(|path| {
            Some(s.with_question(format!(
                "patch/{}/{}/{}",
                b.run_id.as_ref()?,
                b.trial_key.as_ref()?,
                encode(path)
            )))
        });
        page = page
            .child(match route {
                Some(route) => link(&format!("{} · {changed}", text(&f.path, "")), route)
                    .child(body.child(arrow(dark))),
                None => body,
            })
            .child(rule(dark));
    }
    if b.files.items.len() > FILES {
        let name = if all { "Fewer files" } else { "All files" };
        page = page.child(
            toggle(name, all, dark).on_press(|s: &mut State| s.build.files = !s.build.files),
        );
    }
    page
}
