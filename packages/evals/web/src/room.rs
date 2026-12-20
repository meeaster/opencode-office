use crate::{label, questions::heading, rule};
use rune::{El, col, el, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Room {
    providers: Vec<Provider>,
    pub machine: Option<crate::machine::Machine>,
}
#[derive(Deserialize)]
struct Provider {
    provider: String,
    reserve: Reserve,
    windows: Option<Vec<Window>>,
    reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    window: Period,
    used_percent: Option<f64>,
    ceiling_percent: Option<f64>,
    available_percent: Option<f64>,
    resets_at: Option<f64>,
    observed_at: Option<f64>,
    next_step_at: Option<f64>,
    rule: Rule,
}
fn percent(n: Option<f64>) -> String {
    n.map_or_else(
        || "—".into(),
        |x| {
            if x.fract() == 0. {
                format!("{x:.0}%")
            } else {
                format!("{x:.1}%")
            }
        },
    )
}
fn timestamp(name: &str, ms: Option<f64>) -> String {
    let Some(ms) = ms else {
        return format!("{name} —");
    };
    let date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(ms));
    format!(
        "{name} {}/{} {:02}:{:02}",
        date.get_month() + 1,
        date.get_date(),
        date.get_hours(),
        date.get_minutes()
    )
}
pub fn view(mut page: El, room: &Room, machine: bool, w: f32, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut tabs = row()
        .role("tablist")
        .w_full()
        .px(3.)
        .py(3.)
        .radius(9.)
        .fill(c.layer_01);
    for (name, on) in [("Subscriptions", false), ("Machine", true)] {
        let active = on == machine;
        let mut tab = crate::button(name)
            .role("tab")
            .checked(active)
            .grow(1.)
            .w(0.)
            .radius(7.)
            .child(label(
                name,
                14.,
                550.,
                if active { c.text_strong } else { c.text_base },
            ));
        if active {
            tab = tab.fill(c.bg_base)
        } else {
            tab = tab.on_press(move |s: &mut crate::State| {
                s.machine = on;
                s.refresh();
            });
        }
        tabs = tabs.child(tab);
    }
    page = page
        .child(
            label("Room for evals", 23., 650., c.text_strong)
                .pt(18.)
                .pb(12.),
        )
        .child(tabs);
    if machine {
        return match &room.machine {
            Some(m) => m.view(page, dark),
            None => page.child(label("No machine reading", 14., 480., c.text_base).pt(16.)),
        };
    }
    page = page.child(label("Used / ceiling", 13., 480., c.text_base).pt(5.));
    for p in &room.providers {
        let name = match p.provider.as_str() {
            "openai" => "ChatGPT",
            "claude-agent" => "Claude",
            "opencode-go" => "OpenCode Go",
            "google-ai-plan" => "Google AI",
            other => other,
        };
        page = page.child(heading(name, dark)).child(rule(dark));
        let windows = p.windows.as_deref().unwrap_or_default();
        if windows.is_empty() {
            page = page.child(
                label(
                    crate::title(p.reason.as_deref().unwrap_or("No reading")),
                    14.,
                    450.,
                    c.text_base,
                )
                .w_full()
                .wrap()
                .pt(10.),
            );
        }
        for x in windows {
            let policy = match (&p.reserve, &x.rule) {
                (Reserve::None, _) => "none",
                (_, Rule::Flat) => "flat",
                (_, Rule::Quota) => "quota",
                (_, Rule::Daily) => "daily",
                _ => "unknown",
            };
            let used = x.used_percent.unwrap_or_default().clamp(0., 100.) as f32 * w / 100.;
            let ceiling = x.ceiling_percent.unwrap_or_default().clamp(0., 100.) as f32 * w / 100.;
            let color = if x.available_percent == Some(0.) {
                c.warning.fg
            } else {
                c.success.fg
            };
            let mut bar = el().w(w).h(6.).radius(3.).fill(c.border_weak);
            if x.used_percent.is_some() {
                bar = bar.child(
                    el().absolute(0., 0.)
                        .w(used)
                        .h(6.)
                        .radius(3.)
                        .fill(c.text_base),
                );
                if ceiling > used {
                    bar = bar.child(
                        el().absolute(used, 0.)
                            .w(ceiling - used)
                            .h(6.)
                            .fill(c.bg_base.mix(color, 0.43)),
                    );
                }
            }
            if x.ceiling_percent.is_some() {
                bar = bar.child(
                    el().absolute(ceiling.min(w - 2.), -2.)
                        .w(2.)
                        .h(10.)
                        .fill(c.text_strong),
                );
            }
            page = page
                .child(
                    col()
                        .w_full()
                        .py(11.)
                        .gap(8.)
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .gap(8.)
                                .child(label(x.window.name(), 14., 580., c.text_strong).grow(1.))
                                .child(label(
                                    format!(
                                        "{} / {}",
                                        percent(x.used_percent),
                                        percent(x.ceiling_percent)
                                    ),
                                    13.,
                                    480.,
                                    c.text_base,
                                ))
                                .child(label(
                                    format!("{} room", percent(x.available_percent)),
                                    14.,
                                    620.,
                                    color.mix(c.text_strong, 0.34),
                                )),
                        )
                        .child(bar)
                        .child(
                            row()
                                .w_full()
                                .child(
                                    label(
                                        timestamp("Read", x.observed_at),
                                        12.5,
                                        450.,
                                        c.text_base,
                                    )
                                    .grow(1.),
                                )
                                .child(label(
                                    x.next_step_at.map_or_else(String::new, |at| {
                                        timestamp("Next step", Some(at))
                                    }),
                                    12.5,
                                    450.,
                                    c.text_base,
                                )),
                        )
                        .child(
                            row()
                                .w_full()
                                .child(
                                    label(timestamp("Reset", x.resets_at), 12.5, 450., c.text_base)
                                        .grow(1.),
                                )
                                .child(label(
                                    format!("Policy · {policy}"),
                                    12.5,
                                    500.,
                                    c.text_base,
                                )),
                        ),
                )
                .child(rule(dark));
        }
    }
    page
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Reserve {
    Daily,
    None,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Rule {
    Daily,
    Flat,
    Quota,
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Period {
    #[serde(rename = "5h")]
    FiveHours,
    Weekly,
    Monthly,
    #[serde(other)]
    Unknown,
}
impl Period {
    fn name(&self) -> &'static str {
        match self {
            Self::FiveHours => "5h",
            Self::Weekly => "Weekly",
            Self::Monthly => "Monthly",
            Self::Unknown => "Unknown",
        }
    }
}
