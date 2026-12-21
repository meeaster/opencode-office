//! One file of a saved patch, wrapped to the phone and built a screen at a time.
use super::{Build, change, pill};
use crate::{
    State, label,
    questions::{note, prose},
    rule,
};
use rune::{Align, El, GrowthSpec, TextStyle, col, row};
use rune_theme_opencode as oc;

// Shaping one minified line can stall the page. The rest is counted, not dropped silently.
const LONGEST: usize = 2000;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Added,
    Removed,
    Same,
    Section,
    Note,
}
#[derive(PartialEq, Debug)]
struct Line {
    kind: Kind,
    number: Option<usize>,
    text: String,
}

pub struct Patch {
    build: Build,
    path: String,
    lines: Vec<Line>,
    quote: Option<std::ops::Range<usize>>,
    quoted: bool,
}

fn hunk(row: &str) -> Option<(usize, usize, &str)> {
    let (range, context) = row.strip_prefix("@@ -")?.split_once(" @@")?;
    let (old, new) = range.split_once(" +")?;
    let start = |side: &str| side.split(',').next()?.parse().ok();
    Some((start(old)?, start(new)?, context.trim()))
}
fn lines(text: &str) -> Vec<Line> {
    let mut out = vec![];
    let mut at = None;
    for row in text.lines() {
        if let Some((old, new, context)) = hunk(row) {
            at = Some((old, new));
            out.push(Line {
                kind: Kind::Section,
                number: Some(new.max(1)),
                text: context.into(),
            });
            continue;
        }
        let Some((old, new)) = &mut at else {
            // Mode changes and renames have no hunks, and still are the change.
            if ["old mode", "new mode", "rename ", "similarity "]
                .iter()
                .any(|p| row.starts_with(p))
            {
                out.push(Line {
                    kind: Kind::Note,
                    number: None,
                    text: row.into(),
                });
            }
            continue;
        };
        let (kind, number) = match row.as_bytes().first() {
            Some(b'+') => (Kind::Added, Some(*new)),
            Some(b'-') => (Kind::Removed, Some(*old)),
            Some(b'\\') => (Kind::Note, None),
            _ => (Kind::Same, Some(*new)),
        };
        *old += usize::from(matches!(kind, Kind::Removed | Kind::Same));
        *new += usize::from(matches!(kind, Kind::Added | Kind::Same));
        let text = row.get(1..).unwrap_or_default();
        out.push(Line {
            kind,
            number,
            text: text.into(),
        });
    }
    out
}
fn find(lines: &[Line], quote: &str) -> Option<std::ops::Range<usize>> {
    let wanted: Vec<_> = quote.lines().map(str::trim).collect();
    let first = wanted.iter().position(|l| !l.is_empty())?;
    let wanted = wanted[first..].join("\n");
    let wanted: Vec<_> = wanted.trim_end().lines().collect();
    (0..lines.len()).find_map(|i| {
        let rows = lines.get(i..i + wanted.len())?;
        rows.iter()
            .zip(&wanted)
            .all(|(line, want)| line.kind != Kind::Section && line.text.contains(want))
            .then_some(i..i + wanted.len())
    })
}
fn shown(text: &str) -> (String, usize) {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(LONGEST).collect();
    (head.replace('\t', "  "), chars.count())
}

impl Patch {
    pub fn new(build: Build, path: &str, quote: Option<&str>) -> Self {
        let text = build
            .files
            .items
            .iter()
            .find(|f| f.path.as_deref() == Some(path))
            .and_then(|f| f.text.as_deref())
            .unwrap_or_default();
        let lines = lines(text);
        Self {
            quote: quote.and_then(|q| find(&lines, q)),
            quoted: quote.is_some(),
            path: path.into(),
            lines,
            build,
        }
    }
    /// The row to bring into view on arrival from a judge's quote.
    pub fn target(&self) -> Option<String> {
        self.quote.as_ref().map(|q| key(q.start))
    }
    pub fn view(&self, mut page: El, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let (folder, name) = split(&self.path);
        page = page.child(
            label(name, 20., 640., c.text_strong)
                .w_full()
                .wrap_anywhere()
                .pt(16.),
        );
        if !folder.is_empty() {
            page = page.child(note(folder, dark).w_full().wrap_anywhere().pt(3.));
        }
        page = page.child(pill(&self.build, dark).pt(4.));
        let Some(file) = self
            .build
            .files
            .items
            .iter()
            .find(|f| f.path.as_deref() == Some(self.path.as_str()))
        else {
            return page.child(prose("Not in the saved patch.", dark));
        };
        page = page.child(note(change(file), dark).pb(8.));
        if self.quoted && self.quote.is_none() {
            page = page.child(prose("Quote not found.", dark));
        }
        if self.lines.is_empty() {
            return page.child(prose("No text to show.", dark));
        }
        page.child(rule(dark)).child(
            col()
                .key("patch-lines")
                .w_full()
                .growth(GrowthSpec::default())
                .virtual_rows(
                    self.lines.len(),
                    21.,
                    |_: &State, i| key(i).into(),
                    move |s: &State, i| match &s.data {
                        Some(crate::api::Page::Patch(p)) => p.line(i, dark),
                        _ => row(),
                    },
                ),
        )
    }
    fn line(&self, i: usize, dark: bool) -> El {
        let c = &oc::kit(dark).c;
        let Some(line) = self.lines.get(i) else {
            return row();
        };
        let code = |text: String, color| {
            label(text, 12.5, 450., color)
                .font(TextStyle::new(12.5, 450.).mono().lh(19.))
                .wrap_anywhere()
        };
        let number = line.number.map(|n| n.to_string()).unwrap_or_default();
        if matches!(line.kind, Kind::Section | Kind::Note) {
            let text = match (&line.kind, line.text.as_str()) {
                (Kind::Section, "") => format!("Line {number}"),
                (Kind::Section, context) => format!("Line {number} · {context}"),
                (_, text) => text.to_owned(),
            };
            return row()
                .w_full()
                .px(6.)
                .py(5.)
                .fill(c.layer_01)
                .child(note(shown(&text).0, dark).w_full().wrap_anywhere());
        }
        let (sign, word, tint) = match line.kind {
            Kind::Added => ("+", "Added", Some(c.success.fg)),
            Kind::Removed => ("−", "Removed", Some(c.danger.fg)),
            _ => ("", "Unchanged", None),
        };
        let (text, rest) = shown(&line.text);
        let quoted = self.quote.as_ref().is_some_and(|q| q.contains(&i));
        let mut body = col().w(0.).grow(1.);
        // Tint alone would hide the quote from anyone who can't tell the colours apart.
        if self.quote.as_ref().is_some_and(|q| q.start == i) {
            body = body.child(label("Quoted", 12., 620., c.text_strong));
        }
        body = body.child(code(text, c.text_strong).w_full());
        if rest > 0 {
            body = body.child(note(format!("{rest} more characters on this line"), dark).wrap());
        }
        let ground = tint.map_or(c.bg_base, |t| {
            c.bg_base.mix(t, if dark { 0.045 } else { 0.12 })
        });
        row()
            .role("group")
            .label(format!(
                "{}{word}, line {number}",
                if quoted { "Quoted. " } else { "" }
            ))
            .w_full()
            .items_start()
            .gap(5.)
            .py(1.)
            .fill(if quoted {
                ground.mix(c.warning.fg, if dark { 0.1 } else { 0.24 })
            } else {
                ground
            })
            .child(
                label(number, 11., 450., c.text_base)
                    .font(TextStyle::new(11., 450.).mono().lh(19.))
                    .w(31.)
                    .align(Align::End),
            )
            .child(code(sign.into(), tint.unwrap_or(c.text_base)).w(9.))
            .child(body)
    }
}
fn key(i: usize) -> String {
    format!("patch-line-{i}")
}
pub fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

#[cfg(test)]
mod tests {
    use super::*;
    const DIFF: &str = "diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -8,3 +8,4 @@ fn go\n same\n-old\n+new one\n+\tnew two\n last\n\\ No newline at end of file";

    #[test]
    fn numbers_follow_each_side_of_the_patch() {
        let rows: Vec<_> = lines(DIFF)
            .into_iter()
            .map(|l| (l.kind, l.number, l.text))
            .collect();
        let row = |kind, n, text: &str| (kind, n, text.to_owned());
        assert_eq!(
            rows,
            [
                row(Kind::Section, Some(8), "fn go"),
                row(Kind::Same, Some(8), "same"),
                row(Kind::Removed, Some(9), "old"),
                row(Kind::Added, Some(9), "new one"),
                row(Kind::Added, Some(10), "\tnew two"),
                row(Kind::Same, Some(11), "last"),
                row(Kind::Note, None, " No newline at end of file"),
            ]
        );
    }
    #[test]
    fn quotes_are_found_across_lines_or_reported_missing() {
        let rows = lines(DIFF);
        assert_eq!(find(&rows, "new one\n  new two\n"), Some(3..5));
        assert_eq!(find(&rows, "one"), Some(3..4));
        assert_eq!(find(&rows, "fn go"), None);
        assert_eq!(find(&rows, " \n"), None);
    }
    #[test]
    fn a_huge_line_says_how_much_is_left() {
        let (text, rest) = shown(&"é".repeat(LONGEST + 7));
        assert_eq!((text.chars().count(), rest), (LONGEST, 7));
    }
}
