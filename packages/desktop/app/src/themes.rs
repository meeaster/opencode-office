//! Neutral, ink and primary seed Rune's palette; four status hues tint its states.
//! Legacy seeds tint OpenCode's background and borrow its ink. Rune derives the
//! remaining tokens; secondary accents, interactive/diff colors and CSS overrides
//! aren't applied.

use rune::{Color, color::hex};
use rune_kit_core::{Kit, PaletteSeed, StateColors, legible, legible_on_all};
use serde_json::Value;
use std::{fs, io::ErrorKind, path::Path};

pub struct Theme {
    pub id: String,
    pub name: String,
    light: Kit,
    dark: Kit,
}

impl Theme {
    pub fn kit(&self, dark: bool) -> &Kit {
        if dark { &self.dark } else { &self.light }
    }
}

pub fn load(dir: &Path) -> (Vec<Theme>, Vec<String>) {
    let (mut themes, mut errors) = load_external(dir);
    if !themes.iter().any(|theme| theme.id == "dracula") {
        match parse(include_str!("dracula.json")) {
            Ok(theme) => themes.insert(0, theme),
            Err(e) => errors.push(format!("bundled dracula.json: {e}")),
        }
    }
    (themes, errors)
}

fn load_external(dir: &Path) -> (Vec<Theme>, Vec<String>) {
    let mut themes = Vec::new();
    let mut errors = Vec::new();
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return (themes, errors),
        Err(e) => return (themes, vec![format!("{}: {e}", dir.display())]),
    };
    let mut paths = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                if path.extension().is_some_and(|ext| ext == "json") && !path.is_dir() {
                    paths.push(path);
                }
            }
            Err(e) => errors.push(format!("{}: {e}", dir.display())),
        }
    }
    paths.sort();
    for path in paths {
        match fs::read_to_string(&path)
            .map_err(|e| e.to_string())
            .and_then(|s| parse(&s))
        {
            Ok(theme) if theme.id == "opencode" || themes.iter().any(|t| t.id == theme.id) => {
                errors.push(format!(
                    "{}: duplicate theme id '{}'",
                    path.display(),
                    theme.id
                ));
            }
            Ok(theme) => themes.push(theme),
            Err(e) => errors.push(format!("{}: {e}", path.display())),
        }
    }
    (themes, errors)
}

fn parse(source: &str) -> Result<Theme, String> {
    let json: Value = serde_json::from_str(source).map_err(|e| e.to_string())?;
    let id = json["id"].as_str().unwrap_or_default();
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("expected theme id matching [a-z0-9-]+".into());
    }
    let name = json["name"].as_str().unwrap_or_default().trim();
    if name.is_empty() {
        return Err("expected a theme name".into());
    }
    Ok(Theme {
        id: id.into(),
        name: name.into(),
        light: variant(&json["light"], false).map_err(|e| format!("light: {e}"))?,
        dark: variant(&json["dark"], true).map_err(|e| format!("dark: {e}"))?,
    })
}

fn variant(value: &Value, dark: bool) -> Result<Kit, String> {
    let (colors, legacy) = match (value.get("palette"), value.get("seeds")) {
        (Some(p), None) => (p, false),
        (None, Some(s)) => (s, true),
        _ => return Err("expected either palette or seeds".into()),
    };
    let color = |key: &str, base: Color| -> Result<Color, String> {
        let raw = colors[key].as_str().unwrap_or_default();
        let c = parse_hex(raw).ok_or_else(|| format!("expected a hex color for {key}"))?;
        Ok(if c.a == 1.0 {
            c
        } else {
            base.mix(c.alpha(1.0), c.a)
        })
    };
    let default = rune_theme_opencode::kit(dark);
    let neutral = color("neutral", default.c.bg_base)?;
    let (bg, ink) = if legacy {
        (default.c.bg_base.mix(neutral, 0.08), default.c.text_base)
    } else {
        (neutral, color("ink", neutral)?)
    };
    let fg = legible(ink, bg, 4.5);
    if (fg.luminance() > bg.luminance()) != dark {
        return Err("neutral and ink have the wrong light/dark contrast".into());
    }
    let mut kit = Kit::from_palette(PaletteSeed {
        bg,
        fg,
        accent: color("primary", bg)?,
    });
    kit.ty = default.ty;
    let layer = kit.c.layer_01;
    let state = |key| -> Result<StateColors, String> {
        let hue = color(key, bg)?;
        let fill = bg.mix(hue, if dark { 0.05 } else { 0.12 });
        let surfaces = [bg, layer, fill];
        Ok(StateColors {
            bg: fill,
            fg: legible_on_all(hue, &surfaces, 4.5),
            icon: legible_on_all(hue, &surfaces, 3.0),
            border: bg.mix(hue, 0.35),
        })
    };
    kit.c.success = state("success")?;
    kit.c.warning = state("warning")?;
    kit.c.danger = state("error")?;
    kit.c.info = state("info")?;
    kit.c.icon_accent = legible_on_all(kit.c.bg_accent, &[bg, layer], 3.0);
    Ok(kit.legible_text())
}

fn parse_hex(raw: &str) -> Option<Color> {
    // Rune accepts #rgb, #rrggbb and #rrggbbaa; Desktop also accepts #rgba.
    if raw.len() == 5 && raw.starts_with('#') && raw.is_ascii() {
        let digits: String = raw[1..].chars().flat_map(|c| [c, c]).collect();
        return hex(&format!("#{digits}"));
    }
    hex(raw)
}
