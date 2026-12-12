use super::*;
use score::clock;

#[derive(Clone, Copy)]
struct Run<'a> {
    start: f64,
    end: f64,
    status: &'a str,
}
fn run(job: &Value) -> Option<Run<'_>> {
    let r = &job["record"];
    Some(Run {
        start: r["begin"].as_f64()?,
        end: r["end"].as_f64()?,
        status: field(r, "status"),
    })
}
fn stamp(ms: f64) -> String {
    let seconds = (ms / 1000.) as u64 % 86400;
    let time = format!("{}:{:02}", clock(seconds / 60), seconds % 60);
    let millis = ms as u64 % 1000;
    if millis == 0 {
        time
    } else {
        format!("{time}.{millis:03}")
    }
}
fn duration(ms: f64) -> String {
    if ms < 1. && ms > 0. {
        "<1 ms".into()
    } else if ms < 1000. {
        format!("{ms:.0} ms")
    } else {
        format!("{:.1} s", ms / 1000.)
    }
}
fn color(k: &Kit, status: &str) -> rune::Color {
    match status {
        "Failed" => k.c.warning.fg,
        "Running" => k.c.info.fg,
        _ => k.c.success.fg,
    }
}
pub(super) fn record(k: &Kit, job: &Value) -> El {
    let mut view =
        block(k, "Latest service record today").child(note(k, field(job, "service")).font(k.ty.mono).selectable(true));
    if let Some(r) = run(job) {
        view = view
            .child(strong(k, format!("{} · {}", r.status, duration(r.end - r.start))).color(color(k, r.status)))
            .child(fact(k, "Service start", stamp(r.start)))
            .child(fact(
                k,
                if r.status == "Running" {
                    "Snapshot"
                } else {
                    "Service end"
                },
                stamp(r.end),
            ))
            .child(fact(k, "Invocation", field(&job["record"], "invocation")))
            .child(note(
                k,
                "The service includes launcher time. Its timestamps do not identify the trigger.",
            ));
    } else {
        view = view.child(note(
            k,
            "No verified interval available. Timer status cannot confirm whether the service ran.",
        ));
    }
    view
}

fn intersection(jobs: &[&Value]) -> Option<(f64, f64)> {
    let mut start: f64 = 0.;
    let mut end = f64::INFINITY;
    for job in jobs {
        let r = run(job)?;
        start = start.max(r.start);
        end = end.min(r.end);
    }
    (!jobs.is_empty()).then_some((start, end))
}

pub(super) fn compare(ui: &Ui, jobs: &[Value], at: u64) -> El {
    let k = ui.kit;
    let group: Vec<_> = jobs
        .iter()
        .filter(|j| rows(&j["due"]).iter().any(|m| m == &at))
        .collect();
    if group.len() < 2 {
        return note(k, "This shared start no longer applies.");
    }
    let mut view = col()
        .w_full()
        .gap(12.)
        .child(title(k, format!("{} service activity", clock(at))))
        .child(note(
            k,
            "Latest service intervals today. Starts may be manual or delayed.",
        ));
    let common = intersection(&group);
    let first = group
        .iter()
        .filter_map(|j| run(j).map(|r| r.start))
        .fold(f64::INFINITY, f64::min);
    let last = group.iter().filter_map(|j| run(j).map(|r| r.end)).fold(0., f64::max);
    let plot = ui.width >= 610. && first.is_finite();
    let span = (last - first).max(0.001);
    let x = move |time: f64| ((time - first) / span) as f32;
    let mut chart = col().w_full();
    if plot {
        chart = chart.child(
            line()
                .child(note(k, "Service").w(165.))
                .child(
                    row()
                        .grow(1.)
                        .justify_between()
                        .child(note(k, stamp(first)))
                        .child(note(k, stamp(last))),
                )
                .child(note(k, "Result · elapsed").w(164.)),
        );
    }
    for job in &group {
        let id = field(job, "id");
        let r = run(job);
        let status = r.map_or_else(
            || "Unknown".into(),
            |r| format!("{} · {}", r.status, duration(r.end - r.start)),
        );
        let mut item = target(ui, &format!("activity:{id}"), &format!("{id}: {status}"), inspect(job))
            .h(58.)
            .gap(12.);
        let label = strong(k, name(job)).truncate_fade();
        item = item.child(if plot { label.w(165.) } else { label.grow(1.) });
        let ink = r.map_or(k.c.text_muted, |r| color(k, r.status));
        if plot {
            let rule = k.c.border_muted;
            let accent = k.c.text_accent;
            let bar = r.map(|r| {
                (
                    x(r.start),
                    x(r.end),
                    if r.status == "Exited" { k.c.text_muted } else { ink },
                )
            });
            item = item.child(
                canvas_with(move |[w, h], _| {
                    let mut s = Shape::new();
                    for i in 0..=4 {
                        s = s.rect([i as f32 * w / 4., 0., 1., h], rule);
                    }
                    if let Some((a, b)) = common.filter(|(a, b)| b > a) {
                        s = s
                            .rect([x(a) * w, 0., (x(b) - x(a)) * w, h], accent.alpha(0.16))
                            .rect([x(a) * w, 0., 1., h], accent)
                            .rect([x(b) * w, 0., 1., h], accent);
                    }
                    if let Some((a, b, c)) = bar {
                        s = s.rounded_rect([a * w, h / 2. - 5., ((b - a) * w).max(1.), 10.], 5., c);
                    }
                    s
                })
                .grow(1.)
                .shrink()
                .h_full(),
            );
        }
        chart = chart.child(item.child(strong(k, status).color(ink).w(164.)));
    }
    let (heading, detail) = match common {
        Some((a, b)) if b > a => (
            format!(
                "All {} overlapped for {}{}",
                group.len(),
                duration(b - a),
                if group.iter().all(|j| j["record"]["status"] == "Running") {
                    " so far"
                } else {
                    ""
                }
            ),
            format!("Shared interval from {} to {} UTC.", stamp(a), stamp(b)),
        ),
        Some(_) => (
            "No shared interval".into(),
            "These service intervals did not all overlap.".into(),
        ),
        None => (
            "Overlap unknown".into(),
            "A verified interval is missing for at least one service.".into(),
        ),
    };
    let mut summary = line().flex_wrap().padding(16.).radius(10.).fill(k.c.layer_01).child(
        col()
            .grow(1.)
            .shrink()
            .gap(5.)
            .child(strong(k, heading))
            .child(note(k, detail)),
    );
    if let Some(job) = group.iter().find(|j| j["record"]["status"] == "Failed") {
        let key = "cron:inspect-failure";
        summary = summary.child(ui.button(key, &format!("Inspect {}", name(job)), open(ui, inspect(job), key)));
    }
    view = view.child(chart).child(summary);
    let mut evidence = block(k, "Service evidence · UTC");
    for job in group {
        let info = run(job).map_or_else(
            || "Unknown".into(),
            |r| format!("{} – {}", stamp(r.start), stamp(r.end)),
        );
        evidence = evidence.child(fact(k, field(job, "id"), info));
    }
    view.child(evidence)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn overlap_needs_every_interval() {
        let job = |begin, end| json!({"record":{"begin":begin,"end":end}});
        let a = job(2, 42);
        let b = job(6, 32);
        assert_eq!(intersection(&[&a, &b, &job(12, 24)]), Some((12., 24.)));
        assert_eq!(intersection(&[&a, &b, &Value::Null]), None);
    }
}
