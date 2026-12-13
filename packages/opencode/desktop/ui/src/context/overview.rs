use super::*;

fn signed(v: &Value) -> String {
    if v.as_i64().is_some_and(|x| x > 0) {
        format!("+{}", number(v))
    } else {
        number(v)
    }
}

fn columns(ui: &Ui, left: El, right: El, inset: f32) -> El {
    if ui.width < 690. {
        return stack().child(left).child(right);
    }
    let width = (ui.width - inset - 30.) / 2.;
    row()
        .w_full()
        .gap(30.)
        .child(left.w(width))
        .child(right.grow(1.).shrink())
}

fn line(k: &Kit, label: &str, value: String) -> El {
    row()
        .w_full()
        .items_center()
        .gap(8.)
        .py(6.)
        .child(note(k, label).grow(1.))
        .child(mono(k, value).color(k.c.text_base))
}

fn meter(k: &Kit, used: f64, trigger: Option<f64>) -> El {
    let (track, ink, mark) = (k.c.border_base, k.c.text_accent, k.c.text_strong);
    rune::canvas_with(move |[width, _], _| {
        let fill = width * used.clamp(0., 1.) as f32;
        let mut bar = rune::Shape::new().rounded_rect([0., 3., width, 7.], 3.5, track);
        if fill > 0. {
            bar = bar.rounded_rect([0., 3., fill, 7.], 3.5, ink);
        }
        if let Some(t) = trigger.filter(|t| (0.0..=1.0).contains(t)) {
            let x = (width * t as f32 - 1.).clamp(0., (width - 2.).max(0.));
            bar = bar.rect([x, 0., 2., 13.], mark);
        }
        bar
    })
    .w_full()
    .h(13.)
}

fn measured(ui: &Ui, m: &Value) -> El {
    let k = ui.kit;
    let mut card = ui.card().gap(9.);
    if m["available"] != true {
        return card
            .child(title(k, "Latest prompt"))
            .child(note(k, "No measured steps. Provider counts are unavailable."));
    }
    let steps = &m["steps"];
    let window = &m["window"];
    let provider = &m["provider"];
    let truncated = steps["truncated"] == true;
    let period = match m["compactions"].as_u64() {
        Some(0) => "No compactions".into(),
        Some(n) => format!("Active period · {n} compaction{}", if n == 1 { "" } else { "s" }),
        None => "Compactions unknown".into(),
    };
    card = card.child(
        flow()
            .child(title(k, "Latest prompt"))
            .child(spacer())
            .child(note(
                k,
                format!(
                    "Provider counts · {}{} steps · {period}",
                    if truncated { "last " } else { "" },
                    number(&steps["count"])
                ),
            )),
    );
    let limit = window["limit"].as_f64().filter(|n| *n > 0.);
    let ratio = m["latestPrompt"].as_f64().zip(limit).map(|(u, l)| u / l);
    let percentage = ratio.map(|r| format!(" · {:.0}%", 100. * r)).unwrap_or_default();
    let mut usage = flow()
        .gap(5.)
        .child(strong(k, number(&m["latestPrompt"])).font(TextStyle::new(26., 600.)))
        .child(note(
            k,
            format!("/ {} tokens{percentage}", number(&window["limit"])),
        ));
    let trigger = window["compactionTrigger"].as_f64();
    if trigger.is_some() {
        usage = usage.child(spacer()).child(mono(
            k,
            format!("Compaction at {}", number(&window["compactionTrigger"])),
        ));
    }
    card = card.child(usage);
    if let Some(r) = ratio {
        card = card.child(meter(k, r, trigger.zip(limit).map(|(t, l)| t / l)));
    }
    let growth = &m["growth"];
    let mut left = col().gap(2.);
    if growth.is_object() {
        left = left
            .child(strong(
                k,
                format!(
                    "Growth since {}   {}",
                    if truncated {
                        "first reported step"
                    } else {
                        "step 1"
                    },
                    signed(&growth["total"])
                ),
            ))
            .child(note(k, "Largest increases by each step’s main source"));
        for driver in rows(&growth["drivers"]).iter().take(5) {
            left = left.child(line(
                k,
                &capital(field(driver, "source")),
                signed(&driver["tokens"]),
            ));
        }
    } else {
        left = left
            .child(strong(k, "Prompt growth"))
            .child(note(k, "Growth needs at least two measured steps."));
    }
    let mut right = col().gap(2.).child(strong(
        k,
        format!(
            "All steps   {} prompt tokens",
            number(&provider["cumulativePrompt"])
        ),
    ));
    if let Some(r) = provider["readShare"].as_f64() {
        right = right.child(note(k, format!("{:.0}% read from cache", 100. * r)));
    }
    for (label, key) in [
        ("Cache reads", "cacheRead"),
        ("Cache writes", "cacheWrite"),
        ("Uncached input", "uncachedInput"),
    ] {
        right = right.child(line(k, label, number(&provider[key])));
    }
    card.child(columns(ui, left, right, 38.).pt(6.))
}

pub(super) fn view(ui: &Ui, data: &Value) -> El {
    let k = ui.kit;
    let m = &data["measurements"];
    let estimate = &data["estimate"];
    let mut heading = flow().child(title(
        k,
        format!("Initial context   ~{} tokens", number(&estimate["total"])),
    ));
    if m["available"] == true {
        let first = if m["steps"]["truncated"] == true {
            "First reported step"
        } else {
            "Step 1"
        };
        heading = heading.child(spacer()).child(mono(
            k,
            format!(
                "{first} measured {} incl. user input",
                number(&m["steps"]["first"])
            ),
        ));
    }
    let mut content = col().gap(3.).child(strong(k, "By content"));
    for item in rows(&estimate["lifecycle"]) {
        content = content.child(line(k, field(item, "name"), number(&item["tokens"])));
    }
    let mut owners = col().gap(3.).child(strong(k, "By owner"));
    for item in rows(&estimate["owners"]) {
        let owner = field(item, "owner");
        let scope = field(item, "scope");
        let key = format!("ctx:owner:{scope}:{owner}");
        let label = if owner == scope {
            capital(owner)
        } else {
            format!("{owner} · {scope}")
        };
        owners = owners.child(
            choice(
                k,
                key.clone(),
                format!("Inspect {label}"),
                false,
                Context::inspect(ui, key, Some((owner.to_owned(), scope.to_owned()))),
            )
            .padding(0.)
            .py(6.)
            .child(
                row()
                    .w_full()
                    .items_center()
                    .gap(6.)
                    .child(note(k, label).color(k.c.text_accent).grow(1.))
                    .child(mono(k, number(&item["tokens"])).color(k.c.text_base))
                    .child(icon(&icons::CHEVRON_RIGHT, 14.).color(k.c.text_accent)),
            ),
        );
    }
    let inv = &data["inventory"];
    let mut initial=col().w_full().gap(10.).child(heading)
        .child(note(k,"Estimate from stored instructions and current definitions. Excludes the first user turn."))
        .child(columns(ui,content,owners,0.)).child(rule(k))
        .child(note(k,format!("{} of {} skills advertised   ·   {} of {} Code Mode tool schemas shown   ·   Ownership reflects the current installation.",
            number(&inv["skills"]["advertised"]),number(&inv["skills"]["registered"]),number(&inv["codeMode"]["shown"]),number(&inv["codeMode"]["tools"]))));
    for drift in rows(&data["instructions"]["drift"])
        .iter()
        .filter_map(Value::as_str)
    {
        initial = initial.child(note(k, format!("Changed instructions · {drift}")).color(k.c.warning.fg));
    }
    if let Some(listing) = estimate["skills"]["listing"].as_i64() {
        initial = initial.child(note(
            k,
            format!(
                "Skill listings ~{} tokens initially · Loaded skill bodies ~{} in history",
                group(listing),
                number(&estimate["skills"]["loadedBodies"])
            ),
        ));
    }
    if let Some(reason) = data["firstTurn"]["reason"].as_str() {
        initial = initial.child(note(
            k,
            format!("First turn {} · {reason}", field(&data["firstTurn"], "state")),
        ));
    }
    stack().gap(22.).child(measured(ui, m)).child(initial)
}
