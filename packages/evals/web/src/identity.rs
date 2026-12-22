use crate::{State, label};
use rune::{El, icon, row};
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
}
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
        Self {
            name: name.into(),
            effort: effort.into(),
            id: id.into(),
        }
    }
    pub fn display(display: &str, id: &str) -> Self {
        let (name, effort) = display
            .rsplit_once(" · ")
            .unwrap_or_else(|| (display, id.rsplit_once('#').map_or("", |x| x.1)));
        Self::new(name, effort, id)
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
    pub fn full(&self) -> String {
        let mut text = self.name.clone();
        for part in [&self.effort, &self.id] {
            if !part.is_empty() {
                text.push_str(" · ");
                text.push_str(part);
            }
        }
        text
    }
    pub fn width(&self) -> f32 {
        (46. + (self.name.chars().count() + level(&self.effort).chars().count()) as f32 * 7.4)
            .clamp(88., 170.)
    }
    pub fn short(&self) -> &str {
        &self.name
    }
    /// A narrow column header: provider mark, then name, then version and effort.
    pub fn column(&self, w: f32, dark: bool) -> El {
        let found = brand(&self.id, &self.name);
        let ink = found.map_or(oc::kit(dark).c.text_strong, |(_, hue)| {
            rune::oklch_mapped(if dark { 0.84 } else { 0.42 }, 0.105, hue)
        });
        let (first, rest) = self.name.split_once(' ').unwrap_or((&self.name, ""));
        let rest = format!("{rest} {}", level(&self.effort));
        let mut out = rune::col().w(w).center().gap(1.);
        if let Some(mark) = found.and_then(|(provider, _)| oc::provider_icons::named(provider)) {
            out = out.child(icon(mark, 15.).color(ink));
        }
        for (text, weight) in [(first, 620.), (rest.trim(), 500.)] {
            out = out.child(label(text, 11.5, weight, ink).max_w(w).truncate_fade());
        }
        out
    }
    // Inside another control its action owns the detail; never nest buttons.
    pub fn mark(&self, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let mut tag = row().center_y().gap(4.).px(5.).py(3.).radius(6.).shrink();
        let ink = if let Some((provider, hue)) = brand(&self.id, &self.name) {
            let ink = rune::oklch_mapped(if dark { 0.84 } else { 0.42 }, 0.105, hue);
            if let Some(mark) = oc::provider_icons::named(provider) {
                tag = tag.child(icon(mark, 16.).color(ink));
            }
            ink
        } else {
            c.text_strong
        };
        tag = tag
            .fill(c.bg_base.mix(ink, if dark { 0.055 } else { 0.12 }))
            .child(label(&self.name, 13., 600., ink).shrink().truncate_fade());
        if !self.effort.is_empty() {
            tag = tag.child(
                row()
                    .radius(3.)
                    .px(3.)
                    .fill(c.bg_base.mix(ink, if dark { 0.105 } else { 0.22 }))
                    .child(
                        label(level(&self.effort), 12., 650., ink)
                            .shrink()
                            .truncate_fade(),
                    )
                    .max_w(76.),
            );
        }
        tag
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
