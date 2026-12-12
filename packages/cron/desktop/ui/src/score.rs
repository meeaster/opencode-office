use super::*;
use std::collections::BTreeMap;

const PAGE: usize = 40;
pub(super) fn clock(m: u64) -> String {
    format!("{:02}:{:02}", m / 60, m % 60)
}

#[derive(Clone, Copy)]
struct Axis {
    lo: u64,
    hi: u64,
    divisions: u64,
}
impl Axis {
    fn new(first: u64, last: u64) -> Self {
        let span = last - first;
        let step = if span <= 90 {
            30
        } else if span <= 180 {
            60
        } else if span <= 360 {
            120
        } else if span <= 660 {
            180
        } else {
            360
        };
        let lo = first.saturating_sub(step / 2) / 15 * 15;
        let divisions = (last + step / 2 - lo).div_ceil(step).clamp(2, 1440 / step);
        let hi = (lo + divisions * step).min(1440);
        Self {
            lo: hi.saturating_sub(divisions * step),
            hi,
            divisions,
        }
    }
    fn pos(self, m: u64) -> f32 {
        (m - self.lo) as f32 / (self.hi - self.lo) as f32
    }
    fn ruler(self, k: &Kit, groups: &BTreeMap<u64, Vec<&Value>>) -> El {
        let accent = k.c.text_accent;
        let rule = k.c.border_base;
        let mut labels = row().w_full().justify_between();
        for h in (0..=24).step_by(3) {
            labels = labels.child(note(k, format!("{h:02}")).font(k.ty.mono));
        }
        let marks: Vec<_> = groups.iter().map(|(&m, jobs)| (m, jobs.len() > 1)).collect();
        col().w_full().gap(5.).child(labels).child(
            canvas_with(move |[w, h], _| {
                let a = w * self.lo as f32 / 1440.;
                let b = w * self.hi as f32 / 1440.;
                let mut s = Shape::new()
                    .rounded_rect([a, 0., b - a, 28.], 4., accent.alpha(0.16))
                    .fill(vec![[a, 28.], [b, 28.], [w, h], [0., h]], accent.alpha(0.08))
                    .stroke(vec![[a, 28.], [0., h], [w, h], [b, 28.]], 1., accent.alpha(0.48));
                for t in 0..144 {
                    let size = if t % 6 == 0 { 13. } else { 5. };
                    s = s.rect([t as f32 * w / 144., 25. - size, 1., size], rule);
                }
                for &(m, chord) in &marks {
                    s = s.rect([w * m as f32 / 1440., 6., if chord { 5. } else { 2. }, 16.], accent);
                }
                s
            })
            .w_full()
            .h(54.),
        )
    }
    fn lane(self, k: &Kit, m: u64, above: bool, below: bool) -> El {
        let rule = k.c.border_muted;
        let accent = k.c.text_accent;
        let ink = k.c.text_strong;
        let bg = k.c.bg_base;
        canvas_with(move |[w, h], _| {
            let x = (w * self.pos(m)).clamp(7., (w - 7.).max(7.));
            let y = h / 2.;
            let mut s = Shape::new().rect([0., y, w, 1.], rule);
            for i in 0..self.divisions {
                s = s.rect([w * (i as f32 + 0.5) / self.divisions as f32, 0., 1., h], rule);
            }
            if above || below {
                s.rect(
                    [
                        x - 1.,
                        if above { 0. } else { y },
                        2.,
                        if above && below { h } else { y },
                    ],
                    accent,
                )
                .rounded_rect([x - 7., y - 7., 14., 14.], 7., ink)
                .rounded_rect([x - 6., y - 6., 12., 12.], 6., accent)
            } else {
                s.rounded_rect([x - 6., y - 6., 12., 12.], 6., ink)
                    .rounded_rect([x - 3.5, y - 3.5, 7., 7.], 3.5, bg)
            }
        })
        .grow(1.)
        .shrink()
        .h_full()
    }
}
impl Cron {
    pub(super) fn day(&self, ui: &Ui, jobs: &[Value]) -> El {
        let k = ui.kit;
        if jobs.is_empty() {
            return block(k, "No jobs apply").child(note(k, "No office jobs or enabled package jobs."));
        }
        let mut groups = BTreeMap::<u64, Vec<&Value>>::new();
        for j in jobs {
            for due in rows(&j["due"]).iter().filter_map(Value::as_u64) {
                groups.entry(due).or_default().push(j);
            }
        }
        let mut view = col().w_full();
        let offset = self.offset.min(groups.len().saturating_sub(1) / PAGE * PAGE);
        let page: Vec<_> = groups.iter().skip(offset).take(PAGE).collect();
        if let (Some(&(&first, _)), Some(&(&last, _))) = (page.first(), page.last()) {
            let axis = Axis::new(first, last);
            let width = (ui.width * 0.24).clamp(130., 246.);
            let plot = ui.width > 510.;
            let end = if ui.width >= 730. { 146. } else { 82. };
            let mut head = line().py(9.).child(note(k, "Job").w(width));
            if plot {
                let pad = (axis.hi - axis.lo) / axis.divisions / 2;
                let mut ticks = row().grow(1.).shrink().justify_between();
                for i in 0..axis.divisions {
                    let m = axis.lo + pad + i * 2 * pad;
                    let mut tick = row().w_frac(1. / axis.divisions as f32).center();
                    if (ui.width - width - end - 24.) / axis.divisions as f32 >= 56. || i % 2 == 0 {
                        tick = tick.child(note(k, clock(m)).font(k.ty.mono).color(
                            if groups.get(&m).is_some_and(|g| g.len() > 1) {
                                k.c.text_accent
                            } else {
                                k.c.text_muted
                            },
                        ));
                    }
                    ticks = ticks.child(tick);
                }
                head = head.child(ticks);
            } else {
                head = head.child(el().grow(1.));
            }
            view = view
                .child(axis.ruler(k, &groups))
                .child(head.child(note(k, "Start · UTC").w(end)));
            if groups.len() > PAGE {
                let mut pager = line().py(6.).child(
                    note(
                        k,
                        format!(
                            "Start times {}–{} of {}",
                            offset + 1,
                            (offset + PAGE).min(groups.len()),
                            groups.len()
                        ),
                    )
                    .grow(1.),
                );
                for (label, to) in [("Earlier", offset.saturating_sub(PAGE)), ("Later", offset + PAGE)] {
                    if to != offset && to < groups.len() {
                        pager = pager.child(ui.button(
                            label,
                            label,
                            ui.action(move |s: &mut Cron, _| {
                                s.offset = to;
                                s.focus = Some("cron:checks".into());
                            }),
                        ));
                    }
                }
                view = view.child(pager);
            }
            for (&m, group) in page {
                for (index, j) in group.iter().enumerate() {
                    let id = field(j, "id");
                    let key = format!("job:{id}:{m}");
                    let mut item = target(ui, &key, &format!("{id}, {} UTC", clock(m)), inspect(j))
                        .gap(12.)
                        .h(if ui.width >= 960. { 64. } else { 55. })
                        .child(named(k, j).w(width));
                    if plot {
                        item = item.child(axis.lane(k, m, index > 0, index + 1 < group.len()));
                    } else {
                        item = item.child(el().grow(1.));
                    }
                    let mut time = row()
                        .w(end)
                        .gap(14.)
                        .items_center()
                        .child(text(clock(m)).font(k.ty.mono).color(k.c.text_accent));
                    if end > 100. {
                        let recurrence = if j["override"] == true {
                            "Override"
                        } else if rows(&j["due"]).len() > 1 {
                            "Repeats"
                        } else if field(j, "calendar").starts_with("*-*-* ") {
                            "Daily"
                        } else {
                            "Scheduled"
                        };
                        time = time.child(note(k, recurrence));
                    }
                    view = view.child(item.child(time));
                }
                if group.len() > 1 {
                    let key = format!("compare:{m}");
                    view = view.child(
                        col().w_full().py(10.).child(
                            line()
                                .flex_wrap()
                                .padding(16.)
                                .radius(10.)
                                .fill(k.c.layer_01)
                                .child(
                                    col()
                                        .grow(1.)
                                        .shrink()
                                        .gap(4.)
                                        .child(strong(k, format!("{} jobs share {} UTC", group.len(), clock(m))))
                                        .child(note(k, "Compare service timestamps to see whether they ran together.")),
                                )
                                .child(ui.button(&key, "Compare starts", open(ui, Screen::Compare(m), &key))),
                        ),
                    );
                }
            }
        } else {
            view = view.child(title(k, "Nothing due today"));
        }
        let mut other = jobs.iter().filter(|j| rows(&j["due"]).is_empty()).peekable();
        if other.peek().is_some() {
            view = view.child(strong(k, "Not due today").py(14.));
            for j in other {
                let id = field(j, "id");
                view = view.child(
                    target(ui, &format!("job:{id}"), id, inspect(j))
                        .py(10.)
                        .justify_between()
                        .child(named(k, j).shrink())
                        .child(note(k, field(j, "schedule"))),
                );
            }
        }
        view
    }
}
pub(super) fn override_chart(ui: &Ui, job: &Value) -> El {
    let k = ui.kit;
    let c = &job["check"];
    let mut chart = block(k, "Daily start · UTC");
    let mut times = vec![];
    for (label, v, installed) in [
        ("Package default", &job["declaredTime"], false),
        ("Office override", &job["effectiveTime"], false),
        ("Installed timer", &c["installedTime"], true),
    ] {
        let Some(m) = v.as_u64() else {
            return note(k, "The office overrides the package schedule.");
        };
        times.push((label, m, installed));
    }
    let axis = Axis::new(
        times.iter().map(|t| t.1).min().unwrap(),
        times.iter().map(|t| t.1).max().unwrap(),
    );
    for (label, m, installed) in times {
        let mut lane = line().h(32.).child(note(k, label).w(150.));
        if ui.width >= 470. {
            lane = lane.child(axis.lane(k, m, false, false));
        }
        chart = chart.child(lane.justify_between().child(strong(k, clock(m)).color(
            if installed && c["status"] == "Schedule differs" {
                k.c.warning.fg
            } else {
                k.c.text_base
            },
        )));
    }
    chart
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zoom_includes_both_ends_of_the_day() {
        for (first, last) in [(0, 0), (1439, 1439), (0, 1439), (360, 450)] {
            let axis = Axis::new(first, last);
            assert!(axis.lo <= first && axis.hi >= last && axis.hi <= 1440);
            assert!(axis.pos(first).is_finite() && axis.pos(last) <= 1.);
        }
    }
}
