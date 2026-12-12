# Design system

Start from the Kit passed in by the shell. It already reflects the user's current appearance and theme. Use its type roles, surface and border colors, text hierarchy, status colors, spacing and radii. A package should never construct another theme or choose light and dark independently.

Use Rune Kit controls before drawing controls. Give actions stable keys for scripted input, accessible labels and keyboard focus. Mark the current selection in both appearance and accessibility state. Pair each color cue with words; a failed run must still read as failed in a monochrome theme.

A page shares the window with the host's navigation. Give its content the remaining width. Keep the title and primary action easy to find. Make long lists and details scroll; check narrow widths, long unbroken paths, empty and disconnected states. Keep work in flight visible and prevent duplicate submissions. Never block the UI thread on a network request.

If the office has `references/rune/`, start with `crates/rune-kit/README.md` and `examples/kit-gallery/` for controls, `crates/rune/README.md` for layout, background work and headless input. Verify signatures at the revision Desktop builds; `dev` can be ahead. `rune-kit-core` has optional widget features. Prefer one already enabled over expanding the dependency graph for every office.
