use crate::{State, identity::Tag, label, rule};
use rune::{Align, El, col, row};
use rune_theme_opencode as oc;

pub struct Header {
    tag: Option<Tag>,
    short: String,
    full: String,
    minimum: f32,
}

impl Header {
    pub fn new(short: impl Into<String>, full: impl Into<String>) -> Self {
        Self {
            tag: None,
            short: short.into(),
            full: full.into(),
            minimum: 76.,
        }
    }

    pub fn model(tag: Tag, setup: &str, minimum: f32) -> Self {
        let mut full = tag.full();
        if !setup.is_empty() {
            full.push_str(" · ");
            full.push_str(setup);
        }
        Self {
            short: setup.into(),
            minimum: minimum.max(tag.width()),
            full,
            tag: Some(tag),
        }
    }
    fn width(&self) -> f32 {
        if self.tag.is_some() {
            return self.minimum;
        }
        let n = self.short.chars().count() as f32;
        self.minimum.max(20. + n * 7.4)
    }
    fn cell(self, state: &State, width: f32, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let cell = state.detail_button(self.full).w(width);
        if let Some(tag) = self.tag {
            let mut body = col().center().w(width - 4.).child(tag.mark(dark));
            if !self.short.is_empty() {
                body = body.child(
                    label(self.short, 12., 500., c.text_base)
                        .w_full()
                        .align(Align::Center)
                        .truncate_fade(),
                );
            }
            return cell.child(body);
        }
        cell.child(
            label(self.short, 13., 600., c.text_strong)
                .w(width - 6.)
                .align(Align::Center)
                .truncate_fade(),
        )
    }
}

// The header and every data row share one viewport and one set of widths.
pub struct Table<'a> {
    state: &'a State,
    fixed: El,
    body: El,
    widths: Vec<f32>,
    columns: Vec<String>,
    viewport: f32,
    content: f32,
    height: f32,
    dark: bool,
}

impl<'a> Table<'a> {
    pub fn new(
        state: &'a State,
        w: f32,
        pinned: f32,
        corner: &str,
        headers: Vec<Header>,
        dark: bool,
    ) -> Self {
        let viewport = w - pinned;
        let base = viewport / headers.len().max(1) as f32;
        let widths: Vec<_> = headers.iter().map(|h| base.max(h.width())).collect();
        let columns = headers.iter().map(|h| h.full.clone()).collect();
        let content = widths.iter().sum();
        let mut line = row().w(content).h(44.);
        for (h, &width) in headers.into_iter().zip(&widths) {
            line = line.child(h.cell(state, width, dark));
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
            state,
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

    pub fn model(&mut self, tag: Tag, values: Vec<String>) {
        let dark = self.dark;
        let full = tag.full();
        let left = self
            .state
            .detail_button(full.clone())
            .w_full()
            .child(row().w_full().center_y().child(tag.mark(dark)));
        self.custom(left, 44., |i, width, column| {
            label(&values[i], 14., 450., oc::kit(dark).c.text_strong)
                .role("cell")
                .label(format!("{full}, {column}: {}", values[i]))
                .w(width)
                .align(Align::Center)
        });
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
            self.state.detail_button(full).w_full().child(text)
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
