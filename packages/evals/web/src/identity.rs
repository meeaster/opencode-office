use crate::{State, label};
use rune::{Align, Color, El, icon, row};
use rune_theme_opencode as oc;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub display_name: String,
    pub effort: String,
    #[serde(default)]
    pub model: Option<String>,
}
impl Model {
    pub fn tag(&self) -> Tag {
        Tag::new(
            &self.display_name,
            &self.effort,
            self.model.as_deref().unwrap_or_default(),
        )
    }
}

pub struct Tag {
    name: String,
    effort: String,
    id: String,
    /// Whoever the first model directs.
    builder: Option<Box<Tag>>,
}
/// How the server joins a model and the one it directs.
const ARROW: &str = " → ";
pub(super) fn level(e: &str) -> &str {
    match e {
        "low" => "L",
        "medium" => "M",
        "high" => "H",
        "xhigh" => "XH",
        "max" => "Max",
        "unspecified" => "?",
        other => other,
    }
}
/// A Claude alias names a moving version, so the ID alone doesn't say which answered.
pub(super) fn unversioned(id: &str) -> bool {
    let name = id.strip_prefix("claude-agent/").unwrap_or_default();
    let name = name.split('#').next().unwrap_or_default();
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase())
}
fn brand(id: &str, name: &str) -> Option<(&'static str, f32)> {
    let key = if id.is_empty() { name } else { id };
    let slug = key.rsplit('/').next()?.to_ascii_lowercase();
    match slug.split([' ', '-', '#']).next()? {
        "gpt" => Some(("openai", 177.)),
        "claude" | "opus" | "sonnet" | "haiku" => Some(("claude-agent", 39.)),
        "glm" => Some(("zai", 258.)),
        "gemini" => Some(("google", 264.)),
        "deepseek" => Some(("deepseek", 257.)),
        "kimi" => Some(("moonshotai", 250.)),
        "minimax" => Some(("minimax", 358.)),
        "mistral" => Some(("mistral", 45.)),
        "grok" => Some(("xai", 280.)),
        _ => None,
    }
}
impl Tag {
    pub fn new(name: &str, effort: &str, id: &str) -> Self {
        if name.contains(ARROW) {
            return Self::display(&format!("{name} · {effort}"), id);
        }
        Self {
            name: name.into(),
            effort: effort.into(),
            id: id.into(),
            builder: None,
        }
    }
    pub fn display(display: &str, id: &str) -> Self {
        if let Some((lead, builder)) = display.split_once(ARROW) {
            let mut tag = Self::display(lead, id);
            tag.builder = Some(Box::new(Self::display(builder, "")));
            return tag;
        }
        let (name, effort) = display
            .rsplit_once(" · ")
            .unwrap_or_else(|| (display, id.rsplit_once('#').map_or("", |x| x.1)));
        Self::new(name, effort, id)
    }
    /// The ID of the model being directed, when the build recorded it.
    pub fn directing(mut self, id: Option<&str>) -> Self {
        if let (Some(builder), Some(id)) = (&mut self.builder, id) {
            builder.id = id.into();
        }
        self
    }
    pub fn directs(&self) -> bool {
        self.builder.is_some()
    }
    /// Every model in the setup, whoever leads first.
    fn models(&self) -> impl Iterator<Item = &Tag> {
        std::iter::once(self).chain(self.builder.as_deref())
    }
    pub fn raw(id: &str) -> Self {
        if id.is_empty() {
            return Self::new("Unknown", "unspecified", "");
        }
        Self::display(&crate::session::model_name(id), id)
    }
    pub fn matches(&self, id: &str) -> bool {
        self.id == id
    }
    /// Names and efforts, which tell two setups apart.
    pub fn title(&self) -> String {
        self.models()
            .map(|m| match m.effort.is_empty() {
                true => m.name.clone(),
                false => format!("{} · {}", m.name, m.effort),
            })
            .collect::<Vec<_>>()
            .join(ARROW)
    }
    pub fn full(&self) -> String {
        let ids: Vec<_> = self
            .models()
            .map(|m| m.id.as_str())
            .filter(|id| !id.is_empty())
            .collect();
        match ids.is_empty() {
            true => self.title(),
            false => format!("{} · {}", self.title(), ids.join(ARROW)),
        }
    }
    pub fn width(&self) -> f32 {
        let own = (46.
            + (self.name.chars().count() + level(&self.effort).chars().count()) as f32 * 7.4)
            .clamp(88., 170.);
        own + self.builder.as_ref().map_or(0., |b| b.width())
    }
    pub fn short(&self) -> &str {
        &self.name
    }
    fn ink(&self, dark: bool) -> Color {
        brand(&self.id, &self.name).map_or(oc::kit(dark).c.text_strong, |(_, hue)| {
            rune::oklch_mapped(if dark { 0.84 } else { 0.42 }, 0.105, hue)
        })
    }
    /// The lines of a narrow column header: name, then version and effort, for each model.
    fn lines(&self) -> Vec<[String; 2]> {
        self.models()
            .enumerate()
            .map(|(i, m)| {
                let (first, rest) = m.name.split_once(' ').unwrap_or((&m.name, ""));
                let leads = i == 0 && self.builder.is_some();
                let rest = [rest, level(&m.effort), if leads { "→" } else { "" }];
                let rest = rest.into_iter().filter(|part| !part.is_empty());
                [first.into(), rest.collect::<Vec<_>>().join(" ")]
            })
            .collect()
    }
    /// The narrowest column that keeps every word of [`Self::column`] whole.
    pub fn least(&self) -> f32 {
        let lines = self.lines();
        let words = lines.iter().flatten().flat_map(|l| l.split(' '));
        words.map(|w| w.chars().count()).max().unwrap_or(0) as f32 * 7.
    }
    /// A narrow column header. It wraps, so a setup never loses what sets it apart.
    pub fn column(&self, w: f32, dark: bool) -> El {
        let mut out = rune::col().w(w).center().gap(1.);
        let found = brand(&self.id, &self.name);
        if let Some(mark) = found.and_then(|(provider, _)| oc::provider_icons::named(provider)) {
            out = out.child(icon(mark, 15.).color(self.ink(dark)));
        }
        for (model, [name, rest]) in self.models().zip(self.lines()) {
            for (text, weight) in [(name, 620.), (rest, 500.)] {
                if !text.is_empty() {
                    let line = label(text, 11.5, weight, model.ink(dark));
                    out = out.child(line.w_full().align(Align::Center).wrap_anywhere());
                }
            }
        }
        out
    }
    /// Icon, name and effort, on whatever surface holds them.
    fn part(&self, surface: Color, dark: bool) -> El {
        let ink = self.ink(dark);
        let mut part = row().center_y().gap(4.).shrink();
        if let Some(mark) =
            brand(&self.id, &self.name).and_then(|(p, _)| oc::provider_icons::named(p))
        {
            part = part.child(icon(mark, 16.).color(ink));
        }
        part = part.child(label(&self.name, 13., 600., ink).shrink().truncate_fade());
        if !self.effort.is_empty() {
            part = part.child(
                row()
                    .radius(3.)
                    .px(3.)
                    .fill(surface.mix(ink, if dark { 0.105 } else { 0.22 }))
                    .child(
                        label(level(&self.effort), 12., 650., ink)
                            .shrink()
                            .truncate_fade(),
                    )
                    .max_w(76.),
            );
        }
        part
    }
    // Inside another control its action owns the detail; never nest buttons.
    pub fn mark(&self, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let tag = row().center_y().gap(4.).px(5.).py(3.).radius(6.).shrink();
        let tag = tag.fill(
            c.bg_base
                .mix(self.ink(dark), if dark { 0.055 } else { 0.12 }),
        );
        let lead = self.part(c.bg_base, dark);
        match &self.builder {
            None => tag.child(lead),
            // The second model takes its own line where both don't fit.
            Some(builder) => tag.flex_wrap().child(lead).child(
                row()
                    .center_y()
                    .gap(4.)
                    .shrink()
                    .child(label("→", 13., 600., c.text_base))
                    .child(builder.part(c.bg_base, dark)),
            ),
        }
    }
    pub fn button(&self, dark: bool) -> El {
        let full = self.full();
        let detail = format!("Model: {full}");
        row()
            .center_y()
            .min_h(34.)
            .shrink()
            .role("button")
            .focusable(true)
            .label(full)
            .on_press(move |s: &mut State| s.show_detail(&detail))
            .child(self.mark(dark))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_matchup_identity_is_neutral() {
        let unknown: Model = serde_json::from_str(
            r#"{"model":null,"displayName":"Unknown","effort":"unspecified"}"#,
        )
        .unwrap();
        assert_eq!(unknown.tag().full(), "Unknown · unspecified");
        for name in ["Unknown", "Astra 6.3", "Sol 6.2", "Terra 6.1", "Helium"] {
            assert!(brand("", name).is_none());
        }
        assert_eq!(
            brand("google-ai-plan/gemini-helium#high", "Helium")
                .unwrap()
                .0,
            "google"
        );
    }

    #[test]
    fn a_setup_with_two_models_keeps_both() {
        let id = "openai/gpt-6.3-astra#medium";
        let pair = Tag::display("Astra 6.3 · medium → Terra 6.1 · xhigh", id);
        assert_eq!(
            pair.full(),
            "Astra 6.3 · medium → Terra 6.1 · xhigh · openai/gpt-6.3-astra#medium"
        );
        assert_eq!(
            pair.lines(),
            [["Astra", "6.3 M →"], ["Terra", "6.1 XH"]].map(|l| l.map(String::from))
        );
        // The parts arrive split when the effort has its own field.
        let split = Tag::new("Astra 6.3 · medium → Terra 6.1", "xhigh", id);
        assert_eq!(split.full(), pair.full());
        let alone = Tag::display("Astra 6.3 · medium", id);
        assert_ne!(alone.lines(), pair.lines());
        assert_ne!(alone.title(), pair.title());
        let known = pair.directing(Some("openai/gpt-6.1-terra#xhigh"));
        assert!(known.full().ends_with(" → openai/gpt-6.1-terra#xhigh"));
        assert_eq!(
            alone.directing(Some("other")).full(),
            format!("Astra 6.3 · medium · {id}")
        );
    }

    #[test]
    fn compact_effort_keeps_unknowns_and_exact_identity() {
        assert_eq!(
            [
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "unspecified",
                "custom"
            ]
            .map(level),
            ["L", "M", "H", "XH", "Max", "?", "custom"]
        );
        let id = "other/unusually-long-model-alias#custom";
        let tag = Tag::display("Sol · custom", id);
        assert_eq!(tag.full(), format!("Sol · custom · {id}"));
        assert_ne!(
            tag.full(),
            Tag::display("Sol · custom", "alternate/sol#custom").full()
        );
        assert!(brand(id, "Sol").is_none());
        assert_eq!(
            brand("openai/gpt-6.3-astra#high", "Astra").unwrap().0,
            "openai"
        );
        assert_eq!(
            brand("claude-agent/opus#medium", "Opus").unwrap().0,
            "claude-agent"
        );
    }
}
