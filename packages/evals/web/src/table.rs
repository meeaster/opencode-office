use crate::{State, button, label, rule};
use rune::{Align, El, col, row};
use rune_theme_opencode as oc;

pub struct Header {
    short: String,
    full: String,
}

impl Header {
    pub fn new(short: impl Into<String>, full: impl Into<String>) -> Self {
        Self {
            short: short.into(),
            full: full.into(),
        }
    }

    fn cell(self, width: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let full = self.full;
        let cell = button(&full)
            .w(width)
            .on_press(move |s: &mut State| s.show_detail(&full));
        cell.child(
            label(self.short, 13., 600., c.text_strong)
                .w(width - 6.)
                .align(Align::Center)
                .truncate_fade(),
        )
    }
}

// The header and every data row share one viewport and one set of widths.
pub struct Table {
    fixed: El,
    body: El,
    widths: Vec<f32>,
    columns: Vec<String>,
    viewport: f32,
    content: f32,
    height: f32,
    dark: bool,
}

impl Table {
    pub fn new(w: f32, pinned: f32, corner: &str, headers: Vec<Header>, dark: bool) -> Self {
        let viewport = w - pinned;
        let base = (viewport / headers.len().max(1) as f32).max(76.);
        let widths: Vec<_> = headers
            .iter()
            .map(|h| base.max(20. + h.short.chars().count() as f32 * 7.4))
            .collect();
        let columns = headers.iter().map(|h| h.full.clone()).collect();
        let content = widths.iter().sum();
        let mut line = row().w(content).h(44.);
        for (h, &width) in headers.into_iter().zip(&widths) {
            line = line.child(h.cell(width, dark));
        }
        let fixed = col()
            .w(pinned)
            .child(row().h(44.).center_y().child(label(
                corner,
                13.,
                600.,
                oc::kit(dark).c.text_base,
            )))
            .child(rule(dark));
        Self {
            fixed,
            body: col().w(content).child(line).child(rule(dark)),
            widths,
            columns,
            viewport,
            content,
            height: 45.,
            dark,
        }
    }

    pub fn line(&mut self, name: &str, values: Vec<String>, bold: bool) {
        self.add(name, None, values, bold, None);
    }

    pub fn scores(&mut self, name: &str, detail: Option<String>, values: &[Option<f64>]) {
        let best = values.iter().flatten().copied().reduce(f64::max);
        self.add(
            name,
            detail,
            values.iter().map(|v| crate::decimal(*v)).collect(),
            true,
            Some(values.iter().map(|v| v.is_some() && *v == best).collect()),
        );
    }

    pub fn named(&mut self, name: &str, detail: String, values: Vec<String>) {
        self.add(name, Some(detail), values, false, None);
    }

    fn add(
        &mut self,
        name: &str,
        detail: Option<String>,
        values: Vec<String>,
        bold: bool,
        highlights: Option<Vec<bool>>,
    ) {
        let c = &oc::kit(self.dark).c;
        let weight = if bold { 600. } else { 450. };
        let height = if detail.is_some() { 44. } else { 34. };
        let text = label(
            name,
            13.,
            weight,
            if bold { c.text_strong } else { c.text_base },
        )
        .w_full()
        .truncate_fade();
        let context = detail.as_deref().unwrap_or(name).to_owned();
        let left = if let Some(full) = detail {
            button(&full)
                .w_full()
                .on_press(move |s: &mut State| s.show_detail(&full))
                .child(text)
        } else {
            row().h(height).w_full().center_y().child(text)
        };
        self.custom(left, height, |i, width, column| {
            let best = highlights
                .as_ref()
                .is_some_and(|flags| flags.get(i) == Some(&true));
            let ink = if best {
                c.success.fg.mix(c.text_strong, 0.22)
            } else {
                c.text_strong
            };
            let value = values.get(i).map_or("—", String::as_str);
            let text = if best {
                format!("✓ {value}")
            } else {
                value.to_string()
            };
            label(text, 14., weight, ink)
                .role("cell")
                .label(format!(
                    "{context}, {column}: {value}{}",
                    if best { ", best" } else { "" }
                ))
                .w(width)
                .align(Align::Center)
                .truncate_fade()
        });
    }

    pub fn custom(&mut self, left: El, height: f32, cell: impl Fn(usize, f32, &str) -> El) {
        let mut line = row().w(self.content).h(height).center_y();
        for (i, &width) in self.widths.iter().enumerate() {
            line = line.child(cell(i, width, &self.columns[i]));
        }
        self.fixed.push_child(left).push_child(rule(self.dark));
        self.body.push_child(line).push_child(rule(self.dark));
        self.height += height + 1.;
    }

    pub fn view(self, key: &str) -> El {
        row().w_full().h(self.height).child(self.fixed).child(
            col()
                .key(key.to_owned())
                .w(self.viewport)
                .h(self.height)
                .scroll_x()
                .scroll_edge_fade(18.)
                .child(self.body),
        )
    }
}

pub fn short_model(name: &str) -> &str {
    name.split_whitespace().next().unwrap_or(name)
}

pub fn compact(name: &str) -> String {
    let Some((base, effort)) = name.rsplit_once(" · ") else {
        return name.to_owned();
    };
    let level = match effort {
        "medium" => "M",
        "high" => "H",
        "low" => "L",
        "max" => "Max",
        "unspecified" => "?",
        other => other,
    };
    format!("{base} · {level}")
}
