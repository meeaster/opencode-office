use crate::{label, questions::heading, rule};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    cpu_percent: Option<f64>,
    available_memory_bytes: u64,
    total_memory_bytes: u64,
    pressure: Vec<String>,
    temp_free_bytes: u64,
    worktree_free_bytes: u64,
    load1: f64,
    fits: Vec<Fit>,
}
#[derive(Deserialize)]
struct Fit {
    kind: crate::jobs::Kind,
    model: String,
    parallel: usize,
    samples: usize,
    confidence: Confidence,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Confidence {
    Low,
    Ok,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Footprint {
    peak_rss_bytes: u64,
    pub cpu_seconds: f64,
    disk_bytes: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peaks {
    cpu_percent: Option<f64>,
    load1: f64,
    min_available_memory_bytes: u64,
    memory_used_bytes: u64,
    temp_used_bytes: u64,
    worktree_used_bytes: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backoff {
    provider_display_name: Option<String>,
    pub limit: Option<usize>,
    reason: String,
    at: u64,
}
fn warning(text: String, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    label(text, 13.5, 560., c.warning.fg.mix(c.text_strong, 0.45))
        .w_full()
        .wrap_anywhere()
        .py(4.)
}
fn pressure(m: &Machine, dark: bool) -> El {
    warning(format!("Pressure · {}", m.pressure.join(" · ")), dark)
}
fn bytes(n: Option<u64>) -> String {
    let Some(n) = n else { return "—".into() };
    let mut v = n as f64;
    for unit in ["B", "KiB", "MiB", "GiB", "TiB"] {
        if v < 1024. {
            return if v >= 100. || unit == "B" {
                format!("{v:.0} {unit}")
            } else {
                format!("{v:.1} {unit}")
            };
        }
        v /= 1024.;
    }
    format!("{v:.1} PiB")
}
fn pct(x: Option<f64>) -> String {
    x.map_or_else(|| "—".into(), |v| format!("{v:.0}%"))
}
fn stat(key: &str, value: String, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    col()
        .grow(1.)
        .w(0.)
        .gap(3.)
        .child(label(key, 12.5, 480., c.text_base))
        .child(label(value, 15., 600., c.text_strong))
}
fn stats<const N: usize>(items: [(&str, String); N], dark: bool) -> El {
    items
        .into_iter()
        .fold(row().w_full().py(9.).gap(6.), |r, (key, value)| {
            r.child(stat(key, value, dark))
        })
}
impl Footprint {
    pub fn view(&self, dark: bool) -> El {
        stats(
            [
                ("Peak RSS", bytes(Some(self.peak_rss_bytes))),
                ("CPU", format!("{:.2} s", self.cpu_seconds)),
                ("Disk", bytes(Some(self.disk_bytes))),
            ],
            dark,
        )
    }
}
impl Machine {
    pub fn view(&self, mut page: El, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        page = page
            .child(stats(
                [
                    ("CPU", pct(self.cpu_percent)),
                    ("RAM available", bytes(Some(self.available_memory_bytes))),
                    ("Load · 1 min", format!("{:.2}", self.load1)),
                ],
                dark,
            ))
            .child(rule(dark))
            .child(stats(
                [
                    ("Temp free", bytes(Some(self.temp_free_bytes))),
                    ("Worktree free", bytes(Some(self.worktree_free_bytes))),
                ],
                dark,
            ));
        if !self.pressure.is_empty() {
            page = page.child(pressure(self, dark));
        }
        page = page.child(heading("Fits in parallel", dark));
        if self.fits.is_empty() {
            return page.child(label("Insufficient data", 14., 450., c.text_base));
        }
        for f in &self.fits {
            let estimate =
                (matches!(f.kind, crate::jobs::Kind::Judge) || f.samples > 0).then_some(f.parallel);
            let n = estimate.map_or_else(|| "Insufficient".into(), |n| format!("≈ {n}"));
            let mut right = col()
                .gap(3.)
                .child(label(n, 15., 610., c.text_strong).align(rune::Align::End));
            if estimate.is_some() && matches!(f.confidence, Confidence::Low) {
                let mut marks = row().center_y().gap(3.);
                for _ in 0..f.samples {
                    marks = marks.child(el().w(6.).h(6.).radius(3.).fill(c.text_base));
                }
                right = right.child(marks.child(crate::audits::badge(
                    "awaiting",
                    &format!("Low · n={}", f.samples),
                    dark,
                )));
            } else if estimate.is_some() {
                right = right.child(label(
                    format!(
                        "{} sample{} · {}",
                        f.samples,
                        if f.samples == 1 { "" } else { "s" },
                        match f.confidence {
                            Confidence::Low => "low",
                            Confidence::Ok => "ok",
                            Confidence::Unknown => "—",
                        }
                    ),
                    12.5,
                    470.,
                    c.text_base,
                ));
            }
            page = page.child(rule(dark)).child(
                row()
                    .w_full()
                    .center_y()
                    .py(10.)
                    .gap(8.)
                    .child(
                        col()
                            .grow(1.)
                            .shrink()
                            .gap(3.)
                            .child(
                                label(
                                    crate::session::model_name(&f.model),
                                    15.,
                                    570.,
                                    c.text_strong,
                                )
                                .w_full()
                                .wrap_anywhere(),
                            )
                            .child(label(f.kind.label(), 12.5, 480., c.text_base)),
                    )
                    .child(right),
            );
        }
        page
    }
}
fn meter(key: &str, value: String, peak: String, ratio: Option<f64>, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut bar = el().w(w).h(5.).radius(3.).fill(c.border_weak);
    if let Some(v) = ratio {
        bar = bar.child(
            el().absolute(0., 0.)
                .h(5.)
                .radius(3.)
                .w(w * v.clamp(0., 1.) as f32)
                .fill(c.text_base),
        );
    }
    col()
        .w_full()
        .gap(6.)
        .py(6.)
        .child(
            row()
                .w_full()
                .child(label(format!("{key}  {value}"), 13.5, 550., c.text_strong).grow(1.))
                .child(label(format!("Peak  {peak}"), 13., 480., c.text_base)),
        )
        .child(bar)
}
pub fn job(
    mut page: El,
    live: Option<&Machine>,
    peaks: Option<&Peaks>,
    events: &[Backoff],
    started: u64,
    w: f32,
    dark: bool,
) -> El {
    if let Some(m) = live.filter(|m| !m.pressure.is_empty()) {
        page = page.child(warning(
            format!("Dispatch paused · {}", m.pressure.join(" · ")),
            dark,
        ));
    }
    for e in events {
        let at = crate::jobs::elapsed(started, e.at);
        let action = match &e.provider_display_name {
            Some(p) => format!(
                "{} {}after {}",
                p,
                e.limit.map_or_else(String::new, |n| format!("→ {n} ")),
                e.reason.replace('_', " ")
            ),
            None => format!("Pause · {}", e.reason),
        };
        page = page.child(warning(format!("{at}   {action}"), dark));
    }
    if let Some(m) = live {
        let used = m
            .total_memory_bytes
            .saturating_sub(m.available_memory_bytes);
        page = page
            .child(meter(
                "CPU",
                pct(m.cpu_percent),
                pct(peaks.and_then(|p| p.cpu_percent)),
                m.cpu_percent.map(|x| x / 100.),
                w,
                dark,
            ))
            .child(meter(
                "RAM",
                bytes(Some(used)),
                bytes(peaks.map(|p| {
                    m.total_memory_bytes
                        .saturating_sub(p.min_available_memory_bytes)
                })),
                Some(used as f64 / m.total_memory_bytes.max(1) as f64),
                w,
                dark,
            ));
    } else if let Some(p) = peaks {
        page = page.child(stats(
            [
                ("Peak CPU", pct(p.cpu_percent)),
                ("Peak load", format!("{:.2}", p.load1)),
                ("Min free RAM", bytes(Some(p.min_available_memory_bytes))),
            ],
            dark,
        ));
    }
    if let Some(p) = peaks {
        page = page.child(stats(
            [
                ("RAM peak Δ", bytes(Some(p.memory_used_bytes))),
                ("Temp peak Δ", bytes(Some(p.temp_used_bytes))),
                ("Tree peak Δ", bytes(Some(p.worktree_used_bytes))),
            ],
            dark,
        ));
    }
    page
}
