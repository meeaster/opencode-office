use super::*;
use rune::Align;
use rune_kit_core::Link;

pub(super) fn cost(c: &Value) -> String {
    let total = money(&c["total"]);
    if c["coverage"] == "partial" && c["total"].is_number() { format!("{total} partial") } else { total }
}

pub(super) fn model(item: &Value) -> String {
    let m = &item["model"];
    let (Some(provider), Some(id)) = (m["provider"].as_str(), m["id"].as_str()) else {
        return "Unknown model".into();
    };
    match m["effort"].as_str() {
        Some(effort) => format!("{provider} / {id} · {effort}"),
        None => format!("{provider} / {id}"),
    }
}

pub(super) fn agent_name(item: &Value) -> String {
    let kind = item["type"].as_str().unwrap_or("Unknown execution");
    match item["role"].as_str() {
        Some(role) if role != kind => format!("{role} · {kind}"),
        _ => kind.into(),
    }
}

pub(super) fn fact(k: &Kit, label: &str, value: impl Into<String>) -> El {
    row().w_full().gap(12.).child(note(k, label).max_w_frac(0.48)).child(
        text(value.into())
            .grow(1.)
            .shrink()
            .align(Align::End)
            .wrap_anywhere()
            .selectable(true)
            .font(k.ty.body)
            .color(k.c.text_strong),
    )
}

pub(super) fn token_rows(k: &Kit, tokens: &Value) -> El {
    if !tokens.is_object() {
        return note(k, "Token usage unavailable");
    }
    col()
        .w_full()
        .gap(12.)
        .child(fact(k, "Input", number(tokens.get("input"))))
        .child(fact(k, "Output", number(tokens.get("output"))))
        .child(fact(k, "Reasoning", number(tokens.get("reasoning"))))
        .child(fact(k, "Cache read", number(tokens.get("cacheRead"))))
        .child(fact(k, "Cache write", number(tokens.get("cacheWrite"))))
}

pub(super) fn cost_rows(k: &Kit, c: &Value) -> El {
    if !c.is_object() {
        return note(k, "Cost breakdown unavailable");
    }
    col()
        .w_full()
        .gap(12.)
        .child(fact(k, "Reported", money(&c["reported"])))
        .child(fact(k, "Estimated", money(&c["estimated"])))
        .child(fact(k, "Unpriced requests", number(c.get("unpricedRequests"))))
}

pub(super) fn bar(k: &Kit, fraction: f32) -> El {
    let share = if fraction.is_finite() { fraction.clamp(0., 1.) } else { 0. };
    row()
        .w_full()
        .shrink()
        .h(14.)
        .radius(4.)
        .clip_rounded(4.)
        .fill(k.c.border_muted)
        .child(el().w_frac(share).h_full().fill(k.c.icon_accent))
}

pub(super) fn record(ui: &Ui, key: String, label: &str, selected: bool) -> El {
    let c = &ui.kit.c;
    let item = link(ui, key, label).checked(selected).padding(10.).gap(6.);
    if selected {
        item.radius(8.).fill(c.text_accent.alpha(0.14)).border(1., c.text_accent)
    } else {
        item.border_sides([0., 0., 1., 0.], c.border_muted)
    }
}

pub(super) fn jump(
    ui: &Ui,
    key: impl Into<String>,
    label: impl Into<String>,
    tab: &'static str,
    selected: Option<String>,
    scope: Option<String>,
) -> El {
    Link::new(label)
        .font(ui.kit.ty.ui_medium)
        .trailing_icon(&icons::CHEVRON_RIGHT)
        .on_press(ui.action(move |s: &mut Workflows, _| s.show(tab, selected.clone(), scope.clone())))
        .build(ui.kit)
        .key(key.into())
}

pub(super) fn drill(ui: &Ui, label: &str) -> El {
    Button::new(label)
        .leading_with(|c| icon(&icons::ARROW_LEFT, 16.).color(c))
        .variant(ButtonVariant::GhostMuted)
        .on_press(ui.action(|s: &mut Workflows, _| s.select(None)))
        .build(ui.kit)
        .key("inspector:back")
}
