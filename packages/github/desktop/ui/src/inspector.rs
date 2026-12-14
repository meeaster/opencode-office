use super::{view::*, *};
use chrono::Local;
use rune::{Color, col, el, row, text};
use rune_kit_core::Kit;

fn issue_action(ui: &Ui, jira: &Jira) -> (String, rune::TxHandler) {
    let supported = ui.supports("atlassian", &jira.url);
    if supported {
        let j = jira.clone();
        (
            format!("Preview {} in Jira", jira.key),
            ui.action(move |p: &mut Github, _| match p.desk.preview {
                Preview::Loading => (),
                Preview::Ready(_) if p.desk.preview_url == j.url => {
                    p.desk.preview = Preview::Closed
                }
                _ => p.schedule(Read::Preview(j.clone()), None, false),
            }),
        )
    } else {
        (
            format!("Open {} in Jira in the default browser", jira.key),
            ui.browser(jira.url.clone()),
        )
    }
}

fn title_link(ui: &Ui, pr: &Row, jira: &Jira, before: &str, after: &str) -> El {
    let k = ui.kit;
    let (label, action) = issue_action(ui, jira);
    let key = choice(k, col(), "jira:preview", label, action)
        .role("link")
        .help(format!(
            "From the PR title · issue not verified · {}",
            jira.site
        ))
        .help_above()
        .child(heading(k, jira.key.clone(), 20.).color(k.c.text_accent))
        .child(el().h(1.).w_full().fill(k.c.text_accent));
    row()
        .grow(1.)
        .shrink()
        .label(pr.title.clone())
        .child(heading(k, before.to_owned(), 20.))
        .child(key)
        .child(heading(k, after.to_owned(), 20.).shrink().wrap_anywhere())
}

impl Github {
    fn preview(&self, ui: &Ui, jira: &Jira) -> El {
        let k = ui.kit;
        let mut panel = col()
            .key("jira:summary")
            .w_full()
            .radius(8.)
            .padding(12.)
            .gap(5.)
            .fill(k.c.layer_01);
        let mut actions = line().key("jira:actions").flex_wrap();
        match &self.desk.preview {
            Preview::Ready(issue) => {
                let status = issue.status.as_deref().unwrap_or("Status unknown");
                let assignee = issue.assignee.as_deref().unwrap_or("Unknown");
                panel = panel
                    .child(
                        title(k, format!("{} · {}", issue.key, issue.title))
                            .w_full()
                            .wrap_anywhere(),
                    )
                    .child(
                        small(
                            k,
                            format!(
                                "{status}  ·  Assignee: {assignee}  ·  Updated {}",
                                stamp(issue.as_of)
                            ),
                        )
                        .description(issue.as_of.to_rfc3339())
                        .w_full()
                        .wrap_anywhere(),
                    );
                actions =
                    actions.child(ui.button("jira:open", "Open issue", ui.open(jira.url.clone())));
            }
            Preview::Loading => panel = panel.child(small(k, "Loading issue preview…")),
            Preview::Failed => {
                panel = panel.child(
                    small(
                        k,
                        "Couldn’t load the Jira preview. Select the issue key to retry.",
                    )
                    .color(k.c.warning.fg),
                )
            }
            Preview::Closed => return el(),
        }
        panel.child(actions.child(link(
            k,
            "jira:browser",
            "Open in browser",
            ui.browser(jira.url.clone()),
        )))
    }

    pub fn inspector(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let d = &self.desk;
        let Some(snapshot) = d.detail.as_ref() else {
            return if d.vanished {
                title(k, "No longer in this view")
            } else if d.problem.is_some() {
                el()
            } else if d.selected.is_none() {
                title(k, "Select a pull request")
                    .on_mount_handler(ui.action(|p: &mut Self, _| p.auto_select()))
            } else if !ui.busy && self.pending.is_none() {
                small(k, "Loading pull request…").on_mount_handler(ui.action(|p: &mut Self, _| {
                    if let Some(url) = &p.desk.selected {
                        p.schedule(Read::Detail(url.clone()), None, false);
                    }
                }))
            } else {
                small(k, "Loading pull request…").role("status")
            };
        };
        let data = &snapshot.value;
        let pr = &data.row;
        let (status, i, c) = state(k, pr);
        let jira = pr
            .jira
            .as_ref()
            .and_then(|j| j.split(&pr.title).map(|(a, b)| (j, a, b)));
        let title = if let Some((j, a, b)) = jira {
            title_link(ui, pr, j, a, b)
        } else {
            heading(k, pr.title.clone(), 20.)
                .grow(1.)
                .shrink()
                .wrap_anywhere()
        };
        let head = line()
            .w_full()
            .child(title)
            .child(glyph(i, c))
            .child(small(k, status).color(k.c.text_base));
        let mut panel = scroll(format!("gh:detail:{}", pr.name()), &d.detail_y)
            .gap(10.)
            .pt(5.);
        panel = panel.child(head);
        let mut links = line().flex_wrap();
        let mut count = 0;
        for (i, issue) in pr.issues.iter().enumerate() {
            if (i == 0 && jira.is_some()) || issue.split(&issue.key).is_none() {
                continue;
            }
            let id = if i == 0 {
                "jira:preview".to_owned()
            } else {
                format!("jira:preview:{}", issue.key)
            };
            let (label, action) = issue_action(ui, issue);
            links = links.child(link(k, &id, &issue.key, action).label(label));
            count += 1;
        }
        if count > 0 {
            panel = panel.child(links);
        }
        if let Some(jira) = pr.issues.iter().find(|j| j.url == d.preview_url)
            && !matches!(d.preview, Preview::Closed)
            && ui.supports("atlassian", &jira.url)
        {
            panel = panel.child(self.preview(ui, jira));
        }
        let updated = age(pr.updated_at, snapshot.as_of);
        let updated = if updated == "now" {
            "Updated just now".into()
        } else {
            format!("Updated {updated} ago")
        };
        let mut meta = line().w_full().child(
            link(k, "gh:pull", &pr.name(), ui.browser(pr.url.clone()))
                .shrink()
                .help(pr.name()),
        );
        if d.direct {
            meta = meta.child(
                small(
                    k,
                    format!("by @{}", pr.author.as_deref().unwrap_or("unknown")),
                )
                .shrink()
                .truncate_fade(),
            );
        }
        panel = panel.child(
            meta.child(space())
                .child(small(k, updated).description(pr.updated_at.to_rfc3339())),
        );
        let branches = format!(
            "{}  →  {}",
            data.head.as_deref().unwrap_or("Unknown"),
            data.base.as_deref().unwrap_or("Unknown")
        );
        let mut delta = line();
        if let Some(n) = data.changed_files {
            delta = delta.child(small(
                k,
                format!("{n} {}", if n == 1 { "file" } else { "files" }),
            ));
        }
        if let Some(n) = data.additions {
            delta = delta.child(small(k, format!("+{n}")).color(k.c.success.fg));
        }
        if let Some(n) = data.deletions {
            delta = delta.child(small(k, format!("−{n}")).color(k.c.danger.fg));
        }
        let mut refs = if ui.width < 460. {
            col().gap(6.)
        } else {
            line()
        };
        refs = refs
            .w_full()
            .pb(6.)
            .child(
                line()
                    .grow(1.)
                    .shrink()
                    .child(glyph(&icons::BRANCH, k.c.icon_muted))
                    .child(mono(k, branches).shrink().wrap_anywhere()),
            )
            .child(delta);
        panel = panel
            .child(refs)
            .child(rule(k))
            .child(review(k, snapshot))
            .child(rule(k));
        let checks = data.contexts.as_deref().unwrap_or_default();
        let total = pr.checks.as_ref().and_then(|c| c.total);
        let incomplete =
            snapshot.missing("check") || total.is_some_and(|n| n as usize > checks.len());
        let (summary, _, tone) = summary(k, pr, true);
        let count = total.map_or_else(
            || format!("{} loaded", checks.len()),
            |n| format!("{} of {n} shown", checks.len()),
        );
        let mut check_head = line()
            .w_full()
            .pt(4.)
            .pb(4.)
            .child(heading(k, "Checks", 16.));
        check_head = if incomplete && snapshot.missing("check") {
            check_head.child(small(k, count.clone()).color(k.c.warning.fg))
        } else {
            check_head.child(text(summary).font(k.ty.ui_medium).color(tone).shrink())
        };
        let sha = pr.sha.chars().take(7).collect::<String>();
        panel = panel.child(
            check_head.child(space()).child(
                mono(k, sha)
                    .help(pr.sha.clone())
                    .description(pr.sha.clone()),
            ),
        );
        if d.list
            .as_ref()
            .is_some_and(|list| stamp(list.as_of) != stamp(snapshot.as_of))
            && !d.direct
            && ui.width >= WIDE
        {
            panel = panel.child(
                small(k, format!("Checks as of {}", stamp(snapshot.as_of)))
                    .description(snapshot.as_of.to_rfc3339()),
            );
        }
        let mut group = col()
            .w_full()
            .role("list")
            .label("Checks")
            .focus_group()
            .no_focus_follows();
        for check in checks {
            group = group
                .child(self.check(ui, check, &pr.repo, snapshot.as_of))
                .child(rule(k));
        }
        panel = panel.child(group);
        if let Some(cursor) = data.next.clone() {
            let url = pr.url.clone();
            panel = panel.child(small(k, count)).child(ui.button(
                "gh:more-checks",
                "Load more checks",
                ui.action(move |p: &mut Self, api| {
                    if !api.busy() {
                        p.schedule(Read::Detail(url.clone()), Some(cursor.clone()), false);
                    }
                }),
            ));
        } else if incomplete || data.contexts.is_none() || (checks.is_empty() && total != Some(0)) {
            panel = panel
                .child(small(k, "Some check results could not be read.").color(k.c.warning.fg));
        } else if checks.is_empty() {
            panel = panel.child(small(k, "No checks were reported for this commit."));
        }
        panel
    }

    fn check(&self, ui: &Ui, check: &Check, repo: &str, as_of: Time) -> El {
        let k = ui.kit;
        let key = check.key();
        let expanded = self.desk.expanded.as_ref() == Some(&key);
        let (state, icon, tone) = outcome(k, &check.state);
        let required = match check.required {
            Some(true) => "Required",
            Some(false) => "Optional",
            None => "Requirement unknown",
        };
        let duration = check.duration(as_of);
        let label = format!("{}, {state}, {required}, {duration}", check.name);
        let press = ui.action(move |p: &mut Self, _| {
            p.desk.expanded = if expanded { None } else { Some(key.clone()) };
        });
        let mut container = col().w_full();
        if expanded {
            container = container.fill(k.c.layer_01).radius(7.);
        }
        let mut contents = if ui.width < 470. {
            col().gap(4.)
        } else {
            line()
        };
        let mut stats = line().gap(10.);
        if check.required == Some(true) {
            stats = stats.child(small(k, required));
        }
        let mut name = col().grow(1.).shrink().child(
            text(check.name.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_strong)
                .w_full()
                .wrap_anywhere(),
        );
        if ui.width < 470. {
            name = name.child(mono(k, duration));
        } else {
            stats = stats.child(row().w(64.).justify_end().child(mono(k, duration)));
        }
        let arrow = if expanded {
            &icons::CHEVRON_DOWN
        } else {
            &icons::CHEVRON_RIGHT
        };
        stats = stats
            .child(text(state).font(k.ty.ui_medium).color(tone).w(92.))
            .child(glyph(arrow, k.c.icon_muted));
        contents = contents
            .w_full()
            .py(12.)
            .child(
                line()
                    .grow(1.)
                    .shrink()
                    .child(glyph(icon, tone))
                    .child(name),
            )
            .child(stats);
        container =
            container.child(choice(k, contents, check.key(), label, press).expanded(expanded));
        if !expanded {
            return container;
        }
        let mut info = check.workflow.clone().unwrap_or_else(|| {
            if check.run.is_some() {
                "GitHub Actions".into()
            } else {
                "Check details".into()
            }
        });
        if let Some(n) = check.run {
            info.push_str(&format!(" #{n}"));
        }
        if let Some(n) = check.attempt {
            info.push_str(&format!("  ·  Attempt {n}"));
        }
        let mut extra = line()
            .w_full()
            .child(title(k, info).font(k.ty.ui_medium).shrink().wrap_anywhere())
            .child(space());
        if let Some(url) = check.run_url(repo) {
            extra = extra.child(link(k, "gh:run", "Open run", ui.browser(url.into())));
        }
        let time = |t: Option<Time>| {
            t.map_or_else(
                || "—".into(),
                |v| {
                    v.with_timezone(&Local)
                        .format("%b %-d %H:%M:%S")
                        .to_string()
                },
            )
        };
        let range = format!("{} – {}", time(check.started_at), time(check.completed_at));
        let exact = format!(
            "{} – {}",
            check
                .started_at
                .map_or("unknown".into(), |v| v.to_rfc3339()),
            check
                .completed_at
                .map_or("unknown".into(), |v| v.to_rfc3339())
        );
        container.child(rule(k)).child(
            col()
                .w_full()
                .pl(24.)
                .pr(10.)
                .py(8.)
                .gap(4.)
                .child(extra)
                .child(
                    line()
                        .w_full()
                        .flex_wrap()
                        .child(mono(k, range).description(exact))
                        .child(space())
                        .child(small(k, required)),
                ),
        )
    }
}

fn outcome(k: &Kit, state: &str) -> (&'static str, &'static Icon, Color) {
    match state {
        "SUCCESS" => ("Passed", &icons::CIRCLE_CHECK, k.c.success.fg),
        "FAILURE" | "ERROR" => ("Failed", &icons::CIRCLE_X, k.c.danger.fg),
        "STARTUP_FAILURE" => ("Start failed", &icons::CIRCLE_X, k.c.danger.fg),
        "TIMED_OUT" => ("Timed out", &icons::CIRCLE_X, k.c.danger.fg),
        "ACTION_REQUIRED" => ("Action needed", &icons::WARNING, k.c.warning.fg),
        "IN_PROGRESS" => ("Running", &icons::REFRESH, k.c.info.fg),
        "PENDING" | "EXPECTED" => ("Pending", &icons::REFRESH, k.c.info.fg),
        "WAITING" => ("Waiting", &icons::REFRESH, k.c.warning.fg),
        "REQUESTED" | "QUEUED" => ("Queued", &icons::REFRESH, k.c.warning.fg),
        "CANCELLED" => ("Cancelled", &icons::CIRCLE_BAN_SIGN, k.c.warning.fg),
        "SKIPPED" => ("Skipped", &icons::CIRCLE_BAN_SIGN, k.c.text_muted),
        "NEUTRAL" => ("Neutral", &icons::INFO, k.c.text_muted),
        "STALE" => ("Stale", &icons::INFO, k.c.warning.fg),
        _ => ("Unknown", &icons::INFO, k.c.text_muted),
    }
}

fn review(k: &Kit, s: &Snapshot<Pull>) -> El {
    let data = &s.value;
    let names = data
        .reviews
        .iter()
        .flatten()
        .map(|r| {
            format!(
                "@{} ({})",
                r.login,
                r.state.to_lowercase().replace('_', " ")
            )
        })
        .collect::<Vec<_>>();
    let mut summary = data.row.review().to_string();
    let mut tone = k.c.text_base;
    match data.row.review.as_deref() {
        Some(decision @ ("APPROVED" | "CHANGES_REQUESTED")) => {
            tone = if decision == "APPROVED" {
                k.c.success.fg
            } else {
                k.c.warning.fg
            };
            let who = data
                .reviews
                .iter()
                .flatten()
                .filter(|r| r.state == decision)
                .map(|r| format!("@{}", r.login))
                .collect::<Vec<_>>();
            if !who.is_empty() {
                summary.push_str(&format!(" by {}", who.join(", ")));
            }
        }
        Some("REVIEW_REQUIRED") => tone = k.c.warning.fg,
        None if s.missing("review") => summary = "Review unavailable".into(),
        _ => (),
    }
    let requests = data
        .requested
        .iter()
        .flatten()
        .map(|r| format!("@{r}"))
        .collect::<Vec<_>>();
    if !requests.is_empty() {
        summary.push_str(&format!(" · Waiting for {}", requests.join(", ")));
    }
    let (merge, ink) = merge_label(k, data);
    let field = |key: &'static str, value: String, ink| {
        line()
            .w_full()
            .child(small(k, key).font(k.ty.ui).w(76.))
            .child(
                text(value)
                    .font(k.ty.ui)
                    .color(ink)
                    .grow(1.)
                    .shrink()
                    .wrap_anywhere(),
            )
    };
    let latest = if names.is_empty() {
        s.coverage.clone()
    } else {
        format!("{} · {}", s.coverage, names.join(", "))
    };
    col()
        .w_full()
        .gap(9.)
        .py(6.)
        .child(
            field("Review", summary, tone)
                .help(latest.clone())
                .description(latest),
        )
        .child(field("Merge", merge, ink))
}

fn merge_label(k: &Kit, p: &Pull) -> (String, Color) {
    let dated = |label: String, t: Option<Time>| {
        t.map_or(label.clone(), |v| format!("{label} · {}", stamp(v)))
    };
    match p.row.state.as_str() {
        "merged" => {
            return (
                dated(
                    p.merged_by
                        .as_ref()
                        .map_or("Merged".into(), |who| format!("Merged by @{who}")),
                    p.merged_at,
                ),
                k.c.text_base,
            );
        }
        "closed" => {
            return (
                dated("Closed without merging".into(), p.closed_at),
                k.c.text_base,
            );
        }
        "draft" => return ("Mark ready for review before merging".into(), k.c.text_base),
        _ => (),
    }
    let blocked = p
        .contexts
        .iter()
        .flatten()
        .any(|c| c.required == Some(true) && c.priority() == 0);
    let label = if p.is_in_merge_queue == Some(true) {
        "In the merge queue"
    } else if p.mergeable.as_deref() == Some("CONFLICTING") {
        "Merge conflicts"
    } else {
        match p.merge_state_status.as_deref() {
            Some("BLOCKED") if blocked => "Blocked by a required check",
            Some("BLOCKED") if p.row.review.as_deref() == Some("CHANGES_REQUESTED") => {
                "Blocked · changes requested"
            }
            Some("BLOCKED") => "Blocked · reason unavailable",
            Some("BEHIND") => "Branch is behind the base",
            Some("DIRTY") => "Merge conflicts",
            Some("UNSTABLE") => "GitHub reports unstable checks",
            Some("CLEAN") => "No merge conflicts reported",
            Some("HAS_HOOKS") => "Merge hooks configured",
            _ => "Unknown",
        }
    };
    let ink = if matches!(
        label,
        "In the merge queue" | "No merge conflicts reported" | "Merge hooks configured"
    ) {
        k.c.text_base
    } else {
        k.c.warning.fg
    };
    (label.into(), ink)
}
