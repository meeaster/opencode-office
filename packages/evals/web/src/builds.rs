//! Feature builds: checks first, then what judges preferred, then the work itself.
use crate::{
    State, Tag,
    api::{Answer, Billing},
    audits::{badge, mark},
    evals::{case_name, entry},
    label, link,
    questions::{arrow, chevron, cost_label, heading, history, line, money, note, prose, toggle},
    rule, run_date, run_link, title,
};
use rune::{El, TextStyle, col, row};
use rune_theme_opencode as oc;

mod data;
use data::{Answering, Check, Cost, Entry, File, Model, Roles, Standing};
pub use data::{Build, Builds, Rows, Soft};
mod build;
use build::change;
pub use build::detail;
mod lenses;
pub use lenses::{lens, picks, problem, problems};
mod patch;
pub use patch::Patch;

#[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(default)]
pub struct Open {
    /// The one open check, lens or judge.
    section: Option<String>,
    files: bool,
    request: bool,
    details: bool,
    former: bool,
}

// More files than this push the run details off the page.
const FILES: usize = 8;
// More tiles than this don't fit beside the price at 320 px.
const MARKS: usize = 6;

fn text<'a>(value: &'a Soft<String>, missing: &'a str) -> &'a str {
    value.as_deref().unwrap_or(missing)
}
fn count(value: &Soft<u64>) -> String {
    value.map_or_else(|| "—".into(), |n| n.to_string())
}
fn plural(n: u64, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}
fn of(part: &Soft<u64>, total: &Soft<u64>) -> String {
    format!("{}/{}", count(part), count(total))
}
fn duration(ms: Option<f64>) -> String {
    let Some(ms) = ms.filter(|ms| *ms >= 0.) else {
        return "—".into();
    };
    let seconds = (ms / 1000.).round() as u64;
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m {:02}s", seconds / 60, seconds % 60),
        _ => format!("{}h {:02}m", seconds / 3600, seconds / 60 % 60),
    }
}
fn dollars(usd: Option<f64>, partial: bool) -> String {
    let star = if usd.is_some() && partial { "*" } else { "" };
    format!("{}{star}", money(usd))
}
fn encode(text: &str) -> String {
    js_sys::encode_uri_component(text).into()
}
fn strong(text: impl Into<String>, dark: bool) -> El {
    label(text, 14., 580., oc::kit(dark).c.text_strong)
}

fn code(text: &str, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    row().w_full().py(5.).child(
        row()
            .w_full()
            .radius(5.)
            .px(8.)
            .py(6.)
            .fill(c.layer_01)
            .child(
                label(text.replace('\t', "  "), 12.5, 450., c.text_strong)
                    .font(TextStyle::new(12.5, 450.).mono().lh(19.))
                    .w_full()
                    .wrap_anywhere(),
            ),
    )
}

fn spaced_rule(above: f32, dark: bool) -> El {
    col().w_full().pt(above).child(rule(dark))
}
/// Glyphs differ in width. One column keeps the words beside them aligned.
fn status(key: &str, dark: bool) -> El {
    row().w(22.).center().child(mark(key, dark))
}
fn outcome(value: &str) -> (&'static str, &'static str) {
    match value {
        "passed" => ("verified", "Passed"),
        "failed" => ("wrong", "Failed"),
        "unresolved" => ("awaiting", "Unresolved"),
        _ => ("mixed", "Result unknown"),
    }
}
fn why(code: &str) -> String {
    match code {
        "build_failed" => "Stopped with an error",
        "build_timed_out" => "Ran out of time",
        "build_interrupted" => "Interrupted",
        "quota_exhausted" => "Usage limit reached",
        "no_change" => "Changed nothing",
        "patch_unavailable" => "Patch not saved",
        "patch_invalid" => "Patch doesn’t apply",
        "wrong_model" => "Different model",
        "mixed_models" => "Mixed models",
        "not_checked" => "Not checked",
        "stale_checks" => "Checks changed since",
        "mentions_checks" => "Names the checks",
        "essential_failed" => "Essential check failed",
        "essential_did_not_run" => "Essential check did not run",
        "changed_request" => "Request changed since",
        "no_build_record" => "No build record",
        other => return crate::id_name(other),
    }
    .into()
}
fn reasons(codes: &Rows<Soft<String>>) -> String {
    codes
        .items
        .iter()
        .map(|code| why(text(code, "reason unreadable")))
        .collect::<Vec<_>>()
        .join(" · ")
}
fn ended(code: Option<&str>) -> String {
    match code {
        Some("finished") => "Finished".into(),
        Some("failed") => "Stopped with an error".into(),
        Some("timed_out") => "Ran out of time".into(),
        Some("interrupted") => "Interrupted".into(),
        Some("quota_exhausted") => "Usage limit reached".into(),
        Some(other) => crate::id_name(other),
        None => "Not recorded".into(),
    }
}
/// What to say when the model that answered isn't known to be the one requested.
fn identity(model: &Soft<Answering>) -> Option<&'static str> {
    match model.as_ref().and_then(|m| m.status.as_deref()) {
        Some("match") => None,
        Some("mismatch") => Some("Different model"),
        Some("mixed") => Some("Mixed models"),
        _ => Some("Model unknown"),
    }
}
fn answered(model: &Soft<Answering>) -> String {
    model.as_ref().map_or_else(String::new, |m| {
        m.answered
            .items
            .iter()
            .map(|a| {
                let name = text(&a.model, "unknown");
                a.responses
                    .map_or_else(|| name.into(), |n| format!("{name} ({n})"))
            })
            .collect::<Vec<_>>()
            .join(", ")
    })
}
fn model_flag(model: &Soft<Answering>, dark: bool) -> Option<El> {
    identity(model).map(|problem| badge("overstated", problem, dark))
}
fn tag(name: &Soft<String>, id: Option<&str>) -> Tag {
    Tag::display(text(name, "Unknown model"), id.unwrap_or_default())
}
fn builder(roles: &Soft<Roles>) -> Option<&str> {
    roles.as_ref()?.builder.as_ref()?.requested.as_deref()
}
impl Build {
    fn tag(&self) -> Tag {
        tag(&self.display_name, requested(&self.model)).directing(builder(&self.roles))
    }
}
fn requested(model: &Soft<Answering>) -> Option<&str> {
    model.as_ref()?.requested.as_ref()?.model.as_deref()
}
fn pill(build: &Build, dark: bool) -> El {
    row().w_full().center_y().child(build.tag().button(dark))
}
fn spent(build: &Build) -> String {
    let price = build.cost.as_ref().map_or_else(
        || "—".into(),
        |c| dollars(*c.usd, c.partial.unwrap_or_default()),
    );
    format!(
        "Rep {} · {price} · {}",
        count(&build.rep),
        duration(*build.wall_ms)
    )
}

impl Standing {
    /// Builds nobody could judge are named, so a low count never passes for failures.
    fn rest(&self) -> Vec<String> {
        [(&self.failed, "failed"), (&self.unresolved, "unresolved")]
            .into_iter()
            .filter_map(|(n, word)| n.filter(|n| *n > 0).map(|n| format!("{n} {word}")))
            .collect()
    }
}
fn passed(standing: &Soft<Standing>) -> String {
    standing
        .as_ref()
        .map_or_else(|| "—".into(), |b| of(&b.passed, &b.total))
}
impl Entry {
    fn older(&self) -> bool {
        self.older_version.unwrap_or_default()
    }
    fn route(&self) -> Option<String> {
        Some(format!(
            "build/{}/{}",
            self.run_id.as_ref()?,
            self.trial_key.as_ref()?
        ))
    }
    fn case(&self) -> String {
        case_name(text(&self.case_id, "unknown request"))
    }
    /// The mark carries the outcome. Words say only what it can't.
    fn view(&self, name: &str, side: &str, s: &State, dark: bool) -> El {
        let (key, word) = outcome(text(&self.outcome, ""));
        let mut notes: Vec<String> = vec![];
        let codes = &self.reasons.items;
        notes.extend(
            codes
                .iter()
                .map(|code| why(text(code, "reason unreadable"))),
        );
        if codes.is_empty() && key != "verified" {
            notes.push(word.into());
        }
        if let Some(problem) = identity(&self.model)
            && !notes.iter().any(|n| n == problem)
        {
            notes.push(problem.into());
        }
        let notes = notes.join(" · ");
        let mut words = col().w(0.).grow(1.).gap(3.).child(
            line()
                .gap(6.)
                .child(strong(name, dark).shrink().wrap_anywhere())
                .child(note(side, dark)),
        );
        if !notes.is_empty() {
            words = words.child(note(&notes, dark).w_full().wrap());
        }
        let spoken = [
            name,
            text(&self.display_name, "Unknown model"),
            word,
            side,
            &notes,
        ]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
        let body = row()
            .w_full()
            .center_y()
            .gap(7.)
            .min_h(46.)
            .py(8.)
            .child(status(key, dark))
            .child(words);
        match self.route() {
            Some(route) => link(&spoken, s.with_question(route)).child(body.child(arrow(dark))),
            None => body.child(note("No link", dark)),
        }
    }
}

impl Builds {
    fn of<'a>(&'a self, key: Option<&'a str>) -> impl Iterator<Item = &'a Entry> {
        self.entries.items.iter().filter(move |e| match key {
            Some(key) => e.key.as_deref() == Some(key),
            // Builds whose model isn't listed still need a way in.
            None => !self
                .models
                .items
                .iter()
                .any(|m| m.key.is_some() && *m.key == *e.key),
        })
    }
    /// Results by request, in the same places for every model.
    fn by_request(&self, builds: &[&Entry]) -> Vec<Vec<Option<&'static str>>> {
        let mut requests: Vec<_> = self.counted().map(|e| e.case_id.as_deref()).collect();
        requests.sort_unstable();
        requests.dedup();
        let own = |model: Option<&str>, request| {
            self.counted()
                .filter(|e| e.key.as_deref() == model && e.case_id.as_deref() == request)
                .count()
        };
        requests
            .into_iter()
            .map(|request| {
                let models = self.models.items.iter();
                let width = models.map(|m| own(m.key.as_deref(), request)).max();
                let mut cells: Vec<_> = builds
                    .iter()
                    .filter(|e| e.case_id.as_deref() == request)
                    .map(|e| (*e.rep, outcome(text(&e.outcome, "")).0))
                    .collect();
                cells.sort_by_key(|(rep, _)| *rep);
                let mut cells: Vec<_> = cells.into_iter().map(|(_, key)| Some(key)).collect();
                cells.resize(cells.len().max(width.unwrap_or_default()), None);
                cells
            })
            .collect()
    }
    fn counted(&self) -> impl Iterator<Item = &Entry> {
        self.entries.items.iter().filter(|e| !e.older())
    }
    fn model(&self, key: Option<&str>) -> Option<&Model> {
        self.models
            .items
            .iter()
            .find(|m| key.is_some() && m.key.as_deref() == key)
    }
    fn model_tag(&self, name: &Soft<String>, key: Option<&str>) -> Tag {
        let id = self.of(key).find_map(|e| requested(&e.model));
        let directs = self.of(key).find_map(|e| builder(&e.roles));
        tag(name, id.filter(|_| key.is_some())).directing(directs.filter(|_| key.is_some()))
    }
    /// The setup's ID, when its models and efforts match another's.
    fn twin<'a>(&self, m: &'a Model) -> Option<&'a str> {
        let same = |x: &&Model| *x.display_name == *m.display_name;
        let key = m.key.as_deref()?;
        (self.models.items.iter().filter(same).count() > 1).then_some(key)
    }
}

fn unreadable(what: &str, dark: bool) -> El {
    row()
        .py(8.)
        .child(badge("overstated", &format!("Couldn’t read {what}"), dark))
}

pub fn question(mut page: El, a: &Answer, b: &Soft<Builds>, s: &State, w: f32, dark: bool) -> El {
    let Some(b) = b.as_ref() else {
        return page
            .child(prose(&a.headline, dark).pt(12.))
            .child(unreadable("the build results", dark));
    };
    if let Some(problem) = b.problem.as_deref() {
        page = page
            .child(
                row()
                    .pt(8.)
                    .child(badge("overstated", "Setup problem", dark)),
            )
            .child(prose(problem, dark));
    }
    page = page.child(heading("Checks passed", dark)).child(rule(dark));
    if !b.models.readable || !b.entries.readable {
        page = page.child(unreadable("some build results", dark));
    }
    for m in &b.models.items {
        page = page.child(model_row(a, b, m, dark)).child(rule(dark));
    }
    let others = b.of(None).count();
    if others > 0 {
        page = page.child(entry(
            &plural(others as u64, "other build"),
            format!("builds/{}/", a.question.id),
            "",
            "",
            dark,
        ));
    }
    let costs: Vec<_> = b
        .models
        .items
        .iter()
        .filter_map(|m| m.cost.as_ref())
        .collect();
    if !costs.is_empty() {
        let text = format!("Per build · {}", basis(costs.iter().copied()));
        page = priced(page, "cost", &text, &costs, s, dark);
    }
    if !b.lenses.readable || !b.judges.readable {
        page = page.child(unreadable("the reviews", dark));
    } else if b.checks.as_ref().is_none_or(|c| *c.passed != Some(0)) {
        page = page
            .child(heading("Reviews", dark).pb(0.))
            .child(b.profile(a, s, w, dark));
    }
    page = page.child(row().h(14.));
    if let Some(missing) = a.missing.as_deref().filter(|m| !m.is_empty()) {
        let items: Vec<_> = missing.lines().collect();
        page = page.child(rule(dark)).child(
            toggle(
                &format!("Still missing · {}", items.len()),
                s.coverage,
                dark,
            )
            .on_press(|s: &mut State| s.coverage = !s.coverage),
        );
        if s.coverage {
            for item in items {
                page = page.child(prose(item, dark));
            }
            page = page.child(row().h(10.));
        }
    }
    page = page.child(rule(dark)).child(
        toggle("How it’s judged", s.criteria, dark)
            .on_press(|s: &mut State| s.criteria = !s.criteria),
    );
    if s.criteria {
        let how = "Hidden checks come first. Judges then score each lens of the builds that pass.";
        page = page
            .child(prose(how, dark))
            .child(prose(&a.question.decision, dark));
        page = history(page, a, dark);
    }
    page = page
        .child(rule(dark))
        .child(toggle("Source runs", s.gaps, dark).on_press(|s: &mut State| s.gaps = !s.gaps));
    if s.gaps {
        let mut cases: Vec<_> = b
            .entries
            .items
            .iter()
            .filter_map(|e| e.case_id.as_deref())
            .collect();
        cases.sort_unstable();
        cases.dedup();
        for id in cases {
            page = page.child(entry(
                &case_name(id),
                format!("case/{}/{id}", a.question.selector.eval),
                "",
                "Request",
                dark,
            ));
        }
        for id in a.runs.iter().rev() {
            page = page.child(run_link(id, None, dark));
        }
    }
    page
}
fn cost_notes<'a>(costs: &[&'a Cost]) -> Vec<&'a str> {
    let mut all = vec![];
    for text in costs
        .iter()
        .flat_map(|c| &c.notes.items)
        .filter_map(|n| n.as_deref())
    {
        if !all.contains(&text) {
            all.push(text);
        }
    }
    all
}
/// How prices are meant. What they leave out or assume is one tap away.
fn priced(mut page: El, key: &str, text: &str, costs: &[&Cost], s: &State, dark: bool) -> El {
    let notes = cost_notes(costs);
    let words = note(text, dark).wrap();
    if notes.is_empty() {
        return page.child(words.w_full().pt(8.));
    }
    let open = s.build.section.as_deref() == Some(key);
    let key = key.to_owned();
    page = page.child(
        col()
            .role("button")
            .focusable(true)
            .label(text)
            .expanded(open)
            .w_full()
            .on_press(move |s: &mut State| s.build.section = (!open).then(|| key.clone()))
            .child(
                line()
                    .min_h(44.)
                    .gap(6.)
                    .child(words.shrink())
                    .child(chevron(open, dark)),
            ),
    );
    if open {
        for text in notes {
            page = page.child(prose(text, dark));
        }
    }
    page
}
fn basis<'a>(costs: impl Iterator<Item = &'a Cost>) -> String {
    let mut partial = false;
    let mut missing = false;
    let mode = cost_label(costs.map(|c| {
        partial |= c.partial.unwrap_or_default();
        missing |= c.usd.is_none();
        c.billing.unwrap_or(Billing::Unknown)
    }));
    format!(
        "{mode}{}{}",
        if partial { " · *\u{a0}partial" } else { "" },
        if missing { " · —\u{a0}unknown" } else { "" }
    )
}
fn model_row(a: &Answer, b: &Builds, m: &Model, dark: bool) -> El {
    let c = &oc::kit(dark).c;
    let key = m.key.as_deref();
    let tag = b.model_tag(&m.display_name, key);
    let builds: Vec<_> = b.of(key).filter(|e| key.is_some() && !e.older()).collect();
    let price = m.cost.as_ref().map_or_else(
        || "—".into(),
        |x| dollars(*x.usd_per_build, x.partial.unwrap_or_default()),
    );
    let spent = format!("{price} · {}", duration(*m.wall_ms_per_build));
    let rest = m.builds.as_ref().map(Standing::rest).unwrap_or_default();
    // One substituted model can explain a whole row, so it shows before a tap.
    let mut flags: Vec<(&str, u64)> = vec![];
    for problem in builds.iter().filter_map(|e| identity(&e.model)) {
        match flags.iter_mut().find(|(name, _)| *name == problem) {
            Some((_, n)) => *n += 1,
            None => flags.push((problem, 1)),
        }
    }
    let flags: Vec<_> = flags
        .into_iter()
        .map(|(problem, n)| format!("{problem} · {n}"))
        .collect();
    let older: Vec<_> = m
        .older_versions
        .items
        .iter()
        .map(|v| {
            format!(
                "older version not counted, {}: {} passed",
                text(&v.display_name, "unknown"),
                passed(&v.builds)
            )
        })
        .collect();
    let result = passed(&m.builds);
    let twin = b.twin(m);
    let spoken = format!(
        "{}{}: {} · per build {spent}",
        tag.full(),
        twin.map_or_else(String::new, |key| format!(" · {key}")),
        std::iter::once(format!("{result} builds passed"))
            .chain(rest.iter().cloned())
            .chain(flags.iter().cloned())
            .chain(older.iter().cloned())
            .collect::<Vec<_>>()
            .join(", ")
    );
    let few = builds.len() <= MARKS;
    let strip = if few {
        crate::marks::results(&b.by_request(&builds), dark)
    } else {
        row()
    };
    let mut body = col()
        .w(0.)
        .grow(1.)
        .gap(6.)
        .child(
            line()
                .gap(6.)
                .child(row().shrink().child(tag.mark(dark)))
                .child(label(result, 17., 640., c.text_strong)),
        )
        .child(line().gap(6.).child(strip).child(strong(spent, dark)));
    if let Some(key) = twin {
        body = body.child(note(key, dark).w_full().wrap_anywhere());
    }
    // The strip already says this while there's room for one tile per build.
    if !few && !rest.is_empty() {
        body = body.child(note(rest.join(" · "), dark).w_full().wrap());
    }
    if !flags.is_empty() {
        let mut all = row().w_full().flex_wrap().gap(6.);
        for flag in &flags {
            all = all.child(badge("overstated", flag, dark).shrink());
        }
        body = body.child(all);
    }
    let body = row()
        .w_full()
        .center_y()
        .gap(6.)
        .py(13.)
        .child(body)
        .child(arrow(dark));
    match key {
        Some(key) => link(&spoken, format!("builds/{}/{key}", a.question.id)).child(body),
        None => body,
    }
}

/// Every build of one model, grouped by request.
pub fn list(mut page: El, a: &Answer, key: &str, s: &State, dark: bool) -> El {
    let Some(b) = a.builds.as_ref().and_then(|b| b.as_ref()) else {
        return page.child(heading("Builds unavailable", dark));
    };
    let key = (!key.is_empty()).then_some(key);
    let model = b.model(key);
    page = match model {
        Some(m) => page.child(b.model_tag(&m.display_name, key).button(dark).pt(12.)),
        None => page.child(heading("Other builds", dark)),
    };
    if let Some(m) = model {
        let mut parts = vec![format!("{} passed", passed(&m.builds))];
        parts.extend(m.builds.as_ref().map(Standing::rest).unwrap_or_default());
        page = page.child(
            label(parts.join(" · "), 17., 620., oc::kit(dark).c.text_strong)
                .w_full()
                .wrap()
                .pt(6.),
        );
    }
    let mut entries: Vec<_> = b.of(key).collect();
    entries.sort_by_key(|e| (e.older(), e.case(), *e.rep));
    if entries.is_empty() {
        page = page.child(prose("No builds yet.", dark));
    }
    let mut group = None;
    for e in entries {
        let name = if e.older() {
            "Older versions · not counted".into()
        } else {
            e.case()
        };
        if group.as_ref() != Some(&name) {
            page = page.child(heading(&name, dark)).child(rule(dark));
            group = Some(name);
        }
        let price = e.cost.as_ref().map_or_else(
            || "—".into(),
            |x| dollars(*x.usd, x.partial.unwrap_or_default()),
        );
        let mut name = format!("Rep {}", count(&e.rep));
        if e.older() {
            let version = text(&e.display_name, "Unknown version");
            name = format!("{version} · {} · {name}", e.case());
        }
        let spent = format!("{price} · {}", duration(*e.wall_ms));
        page = page.child(e.view(&name, &spent, s, dark)).child(rule(dark));
    }
    let costs: Vec<_> = b.of(key).filter_map(|e| e.cost.as_ref()).collect();
    if !costs.is_empty() {
        let text = basis(costs.iter().copied());
        page = priced(page, "cost", &text, &costs, s, dark);
    }
    page
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn unexpected_values_stay_local_and_never_read_as_zero() {
        let b: Builds = from_value(json!({
            "checks": 7, "models": [
                {"key":"a","displayName":"A · medium","builds":{"total":4,"passed":"many","failed":null},"cost":{"usd":"free","billing":"barter"}},
                "nonsense"],
            "entries": [{"id":"r/t","runId":"r","trialKey":"t","outcome":"teleported","reasons":[3,"new_reason"],"model":null,"wallMs":-1}, null]
        }))
        .unwrap();
        assert_eq!((b.models.items.len(), b.entries.items.len()), (2, 2));
        assert_eq!(passed(&b.models.items[0].builds), "—/4");
        let e = &b.entries.items[0];
        assert_eq!(e.route().as_deref(), Some("build/r/t"));
        assert_eq!(outcome(text(&e.outcome, "")).1, "Result unknown");
        assert_eq!(reasons(&e.reasons), "Reason unreadable · New reason");
        assert_eq!(identity(&e.model), Some("Model unknown"));
        assert_eq!(duration(*e.wall_ms), "—");
        assert!(b.entries.items[1].route().is_none());
        assert!(b.checks.is_none());
    }
    #[test]
    fn what_prices_leave_out_is_said_once() {
        let costs: Vec<Cost> = from_value(json!([
            {"usd": 1, "partial": true, "notes": ["Cut off.", "Assumed."]},
            {"usd": 2, "notes": ["Assumed.", 7]}, {"usd": 3}]))
        .unwrap();
        let all: Vec<_> = costs.iter().collect();
        assert_eq!(cost_notes(&all), ["Cut off.", "Assumed."]);
    }
    #[test]
    fn builds_without_a_listed_model_are_still_reachable() {
        let b: Builds = from_value(json!({
            "models":[{"key":"a"}],
            "entries":[{"id":"1","key":"a"},{"id":"2","key":"b"},{"id":"3"}]
        }))
        .unwrap();
        assert_eq!((b.of(Some("a")).count(), b.of(None).count()), (1, 2));
    }
    #[test]
    fn a_passing_older_version_is_listed_but_kept_apart() {
        let b: Builds = from_value(json!({
            "models":[{"key":"o","olderVersions":[{"displayName":"O 1","builds":{"total":1,"passed":1}}]}],
            "entries":[{"id":"1","key":"o","outcome":"passed","olderVersion":true},{"id":"2","key":"o"}]
        }))
        .unwrap();
        let older: Vec<_> = b.of(Some("o")).map(Entry::older).collect();
        assert_eq!(older, [true, false]);
        assert_eq!(
            passed(&b.models.items[0].older_versions.items[0].builds),
            "1/1"
        );
    }
    #[test]
    fn result_tiles_line_up_when_a_model_has_fewer_builds() {
        let b: Builds = from_value(json!({
            "models":[{"key":"a"},{"key":"b"}],
            "entries":[
                {"key":"a","caseId":"x","rep":2,"outcome":"failed"},
                {"key":"a","caseId":"x","rep":1,"outcome":"passed"},
                {"key":"b","caseId":"x","rep":1,"outcome":"passed"},
                {"key":"b","caseId":"y","rep":1,"outcome":"unresolved"},
                {"key":"b","caseId":"y","rep":2,"outcome":"passed","olderVersion":true}]
        }))
        .unwrap();
        let tiles = |key| b.by_request(&b.of(Some(key)).filter(|e| !e.older()).collect::<Vec<_>>());
        assert_eq!(
            tiles("a"),
            [vec![Some("verified"), Some("wrong")], vec![None]]
        );
        assert_eq!(
            tiles("b"),
            [vec![Some("verified"), None], vec![Some("awaiting")]]
        );
    }
    #[test]
    fn times_read_in_the_largest_useful_unit() {
        let times = [59_400., 60_000., 754_000., 3_720_000.].map(|ms| duration(Some(ms)));
        assert_eq!(times, ["59s", "1m 00s", "12m 34s", "1h 02m"]);
    }
}
