//! Small charts that replace words. The row around each one gives its spoken name.
use crate::audits;
use rune::{El, el, row};
use rune_theme_opencode as oc;

/// One tile per result, in columns that line up between rows. Keys are those of
/// [`audits::mark`]. A gap separates groups, and `None` holds a missing result's place.
pub fn results<'a>(groups: &[Vec<Option<&'a str>>], dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let mut out = row().center_y().gap(10.);
    for group in groups {
        let mut tiles = row().center_y().gap(3.);
        for key in group {
            tiles = tiles.child(match key {
                Some(key) => {
                    let ink = audits::tone(key, dark);
                    row()
                        .w(24.)
                        .h(24.)
                        .center()
                        .radius(5.)
                        .fill(c.bg_base.mix(ink, if dark { 0.055 } else { 0.12 }))
                        .child(audits::mark(key, dark))
                }
                None => el().w(24.).h(24.),
            });
        }
        out = out.child(tiles);
    }
    out
}
