use super::{view::*, *};
use chrono::Datelike;
use rune::{col, el, row, text};
use rune_kit_core::Kit;

fn count(value: Option<u32>) -> String {
    value.map_or_else(|| "—".into(), |n| n.to_string())
}

fn calendar(k: &Kit, data: &Contributions, width: f32) -> El {
    let peak = data
        .days
        .iter()
        .filter_map(|d| d.count)
        .max()
        .unwrap_or(1)
        .max(1);
    let chunk = if width > 690. { 14 } else { 7 };
    let mut chart = col()
        .w_full()
        .padding(14.)
        .radius(12.)
        .gap(12.)
        .fill(k.c.layer_01)
        .role("group")
        .label("Daily contributions across all repositories, UTC");
    for days in data.days.chunks(chunk) {
        let mut strip = row().w_full().items_end();
        for (index, day) in days.iter().enumerate() {
            let n = count(day.count);
            let date = if (index == 0 || day.date.day() == 1) && width >= 440. {
                "%b %-d"
            } else {
                "%-d"
            };
            let c = if day.count.unwrap_or_default() == 0 {
                k.c.border_muted
            } else {
                k.c.text_accent
            };
            let h = if chunk == 14 { 72. } else { 40. };
            let bar = el()
                .w(32.)
                .max_w_frac(0.64)
                .radius(3.)
                .h((h * day.count.unwrap_or_default() as f32 / peak as f32).max(2.))
                .fill(c);
            let label = format!(
                "{}: {} contributions",
                day.date,
                day.count
                    .map_or_else(|| "unknown".into(), |v| v.to_string())
            );
            strip = strip.child(
                col()
                    .w(0.)
                    .grow(1.)
                    .items_center()
                    .gap(8.)
                    .role("group")
                    .label(label.clone())
                    .help(label)
                    .child(mono(k, n).color(k.c.text_strong))
                    .child(col().w_full().h(h).items_center().justify_end().child(bar))
                    .child(mono(k, day.date.format(date).to_string())),
            );
        }
        chart = chart.child(strip);
    }
    chart
}

fn columns(k: &Kit, left: El, values: [String; 4], header: bool) -> El {
    let mut body = line()
        .w_full()
        .gap(4.)
        .child(left.grow(1.).shrink().truncate_fade());
    for (value, width) in values.into_iter().zip([62., 46., 62., 46.]) {
        let label = if header {
            small(k, value)
        } else {
            mono(k, value).color(k.c.text_base)
        };
        body = body.child(row().w(width).justify_end().child(label));
    }
    body.child(if header {
        el().w(16.)
    } else {
        glyph(&icons::CHEVRON_RIGHT, k.c.icon_muted)
    })
}

impl Github {
    fn repositories(&self, ui: &Ui, repos: &[Repo]) -> El {
        let k = ui.kit;
        let mut table = col().w_full().gap(5.).child(
            line()
                .w_full()
                .child(heading(k, "Repositories", 17.))
                .child(space())
                .child(small(k, format!("{} active", repos.len()))),
        );
        if ui.width >= 425. {
            table = table
                .child(
                    columns(
                        k,
                        small(k, "Repository"),
                        ["Commits", "PRs", "Reviews", "Issues"].map(String::from),
                        true,
                    )
                    .h(34.),
                )
                .child(rule(k));
        }
        let mut options = col()
            .w_full()
            .role("listbox")
            .focus_group()
            .no_focus_follows()
            .label("Filter activity by repository");
        for repo in repos {
            let name = repo.repo.clone();
            let selected = self.desk.repository.as_ref() == Some(&name);
            let values = [repo.commits, repo.pulls, repo.reviews, repo.issues].map(count);
            let counts = format!(
                "{} commits · {} PRs · {} reviews · {} issues",
                values[0], values[1], values[2], values[3]
            );
            let label = mono(k, short(&name, 26)).color(k.c.text_strong);
            let content = if ui.width >= 425. {
                columns(k, label, values, false).h(56.)
            } else {
                col()
                    .w_full()
                    .py(8.)
                    .child(label)
                    .child(small(k, counts.clone()).w_full())
            };
            let item = choice(
                k,
                content,
                format!("activity:{name}"),
                format!("{name}, {counts}"),
                ui.action(move |p: &mut Self, _| {
                    p.desk.repository = if selected { None } else { Some(name.clone()) };
                }),
            )
            .role("option")
            .help(repo.repo.clone());
            options = options.child(selection(k, item, selected)).child(rule(k));
        }
        table.child(options)
    }

    fn feed(&self, ui: &Ui, repos: &[Repo]) -> El {
        let k = ui.kit;
        let selected = self.desk.repository.as_deref();
        let mut items: Vec<_> = repos
            .iter()
            .filter(|r| selected.is_none_or(|repo| repo == r.repo))
            .flat_map(|r| r.items.iter().map(move |item| (&r.repo, item)))
            .collect();
        items.sort_by(|a, b| b.1.date.cmp(&a.1.date));
        let mut head = line().w_full().child(
            heading(k, selected.unwrap_or("Recent activity").to_owned(), 17.)
                .shrink()
                .truncate_fade(),
        );
        if selected.is_some() {
            head = head.child(space()).child(
                choice(
                    k,
                    line().py(3.),
                    "activity:all",
                    "Show all",
                    ui.action(|p: &mut Self, _| {
                        p.desk.repository = None;
                    }),
                )
                .child(small(k, "Show all").color(k.c.text_accent)),
            );
        } else if !items.is_empty() {
            head = head.child(small(k, format!("Latest {}", items.len().min(5))));
        }
        let feed = col().w_full().child(head);
        if items.is_empty() {
            return feed
                .child(small(k, "No recent pull requests, reviews or issues to show.").py(12.));
        }
        let mut group = col()
            .w_full()
            .focus_group()
            .no_focus_follows()
            .role("list")
            .label("Recent activity");
        for (i, (repo, item)) in items.into_iter().take(5).enumerate() {
            let url = item.url.as_deref().unwrap_or("");
            let pull = pull_url(url).filter(|(owner, _)| owner == repo);
            let issue = url
                .strip_prefix(&format!("https://github.com/{repo}/issues/"))
                .filter(|n| repository(repo) && number(n));
            let (kind, icon, tone) = match item.kind.as_str() {
                "Review" => ("Reviewed", &icons::REVIEW, k.c.info.fg),
                "Pull request" => ("Opened", &icons::BRANCH, k.c.icon_accent),
                "Issue" => ("Filed", &icons::PROMPT, k.c.icon_muted),
                _ => (item.kind.as_str(), &icons::CODE, k.c.icon_muted),
            };
            let mut detail = format!("{kind} {repo}");
            if let Some(n) = pull.map(|(_, n)| n).or(issue) {
                detail.push_str(&format!(" #{n}"));
            }
            let date = item
                .date
                .parse::<Time>()
                .map_or_else(|_| item.date.clone(), |d| d.format("%b %-d").to_string());
            let mut body = line()
                .w_full()
                .h(65.)
                .gap(12.)
                .child(glyph(icon, tone))
                .child(
                    col()
                        .grow(1.)
                        .shrink()
                        .gap(3.)
                        .child(title(k, item.title.clone()).w_full().truncate_fade())
                        .child(small(k, detail.clone()).w_full().truncate_fade()),
                )
                .child(mono(k, date));
            if pull.is_some() || issue.is_some() {
                let action = if pull.is_some() {
                    ui.open(url.into())
                } else {
                    ui.browser(url.into())
                };
                body = choice(
                    k,
                    body,
                    format!("activity:item:{i}"),
                    format!("{}, {detail}, {}", item.title, item.date),
                    action,
                )
                .role("link")
                .help(item.title.clone());
            }
            group = group.child(body).child(rule(k));
        }
        feed.child(group)
    }

    pub fn activity(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let Some(snapshot) = &self.desk.activity else {
            return if self.desk.problem.is_none() {
                ui.empty(
                    "Loading recent contributions…",
                    "Reading the last 14 days from GitHub.",
                )
            } else {
                el()
            };
        };
        let data = &snapshot.value;
        let date = format!(
            "{} – {} · UTC",
            data.start.format("%b %-d"),
            data.end.format("%b %-d")
        );
        let head = line()
            .w_full()
            .flex_wrap()
            .child(heading(k, "Recent contributions", 20.))
            .child(space())
            .child(text(date).font(k.ty.ui).color(k.c.text_muted));
        let mut body = scroll("gh:contributions".into(), &self.desk.activity_y)
            .gap(20.)
            .pt(6.)
            .child(head)
            .child(calendar(k, data, ui.width));
        if data.repos.is_empty() {
            body = body.child(small(
                k,
                if snapshot.partial() {
                    "Repository activity unavailable."
                } else {
                    "No visible repository activity during this period."
                },
            ));
        } else {
            let repos = self.repositories(ui, &data.repos);
            let feed = self.feed(ui, &data.repos);
            if ui.width >= WIDE {
                body = body.child(
                    row()
                        .w_full()
                        .gap(24.)
                        .child(col().w(0.).grow(1.).child(repos))
                        .child(el().w(1.).fill(k.c.border_muted))
                        .child(col().w(0.).grow(1.).child(feed)),
                );
            } else {
                body = body.child(repos).child(feed);
            }
        }
        body.child(
            small(
                k,
                format!(
                    "{}. Activity includes only repositories you can access.",
                    snapshot.coverage
                ),
            )
            .w_full(),
        )
    }
}
