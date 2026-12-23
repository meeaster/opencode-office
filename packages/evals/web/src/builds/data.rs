//! The feature-build JSON. Every value is optional and an unexpected one reads as
//! missing, so one bad field can't take down the page or pass for a zero.
use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use serde_json::Value;
use std::ops::Deref;

#[derive(Clone)]
pub struct Soft<T>(Option<T>);
impl<T> Default for Soft<T> {
    fn default() -> Self {
        Self(None)
    }
}
impl<T> Deref for Soft<T> {
    type Target = Option<T>;
    fn deref(&self) -> &Option<T> {
        &self.0
    }
}
impl<'de, T: DeserializeOwned> Deserialize<'de> for Soft<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Self(serde_json::from_value(Value::deserialize(d)?).ok()))
    }
}

/// A list that keeps a blank row for each item it can't read.
pub struct Rows<T> {
    pub items: Vec<T>,
    pub readable: bool,
}
impl<T> Default for Rows<T> {
    fn default() -> Self {
        Self {
            items: vec![],
            readable: false,
        }
    }
}
impl<'de, T: DeserializeOwned + Default> Deserialize<'de> for Rows<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let Value::Array(items) = Value::deserialize(d)? else {
            return Ok(Self::default());
        };
        Ok(Self {
            items: items
                .into_iter()
                .map(|v| serde_json::from_value(v).unwrap_or_default())
                .collect(),
            readable: true,
        })
    }
}

type Text = Soft<String>;
type Count = Soft<u64>;
type Number = Soft<f64>;
type Flag = Soft<bool>;

macro_rules! model {
    ($($(#[$meta:meta])* $name:ident { $($field:ident: $kind:ty,)* })*) => {$(
        $(#[$meta])*
        #[derive(Deserialize, Default)]
        #[serde(default, rename_all = "camelCase")]
        pub struct $name { $(pub $field: $kind,)* }
    )*};
}
model! {
    Builds {
        problem: Text,
        checks: Soft<Standing>,
        lenses: Rows<Lens>,
        judges: Rows<Judge>,
        models: Rows<Model>,
        sessions: Rows<Session>,
        judging: Soft<Judging>,
        entries: Rows<Entry>,
    }
    Standing { total: Count, passed: Count, failed: Count, unresolved: Count, }
    Model {
        key: Text,
        display_name: Text,
        builds: Soft<Standing>,
        older_versions: Rows<Version>,
        cost: Soft<Cost>,
        wall_ms_per_build: Number,
        lenses: Rows<LensScores>,
        merge_picks: Rows<Pick>,
        problems: Soft<Problems>,
    }
    /// `notes` say what the price leaves out or assumes.
    Cost {
        usd: Number,
        usd_per_build: Number,
        billing: Soft<crate::api::Billing>,
        partial: Flag,
        notes: Rows<Text>,
    }
    Entry {
        id: Text,
        run_id: Text,
        trial_key: Text,
        case_id: Text,
        rep: Count,
        key: Text,
        display_name: Text,
        older_version: Flag,
        outcome: Text,
        reasons: Rows<Text>,
        end: Text,
        model: Soft<Answering>,
        cost: Soft<Cost>,
        wall_ms: Number,
        roles: Soft<Roles>,
        reviews: Rows<Review>,
    }
    /// Who built, when another model directed.
    Roles { builder: Soft<Role>, }
    Role { requested: Text, }
    Answering {
        requested: Soft<Identity>,
        answered: Rows<Answered>,
        auxiliary: Rows<Answered>,
        status: Text,
    }
    Identity { model: Text, display_name: Text, }
    Answered { model: Text, responses: Count, purpose: Text, }
    Version { display_name: Text, builds: Soft<Standing>, }
    Lens { id: Text, name: Text, asks: Text, anchors: Rows<Text>, }
    #[derive(Clone)]
    Judge { id: Text, model: Text, display_name: Text, current: Flag, no_score: Text, }
    LensScores { lens: Text, judges: Rows<JudgeScores>, disagreements: Count, }
    JudgeScores {
        judge: Text,
        same_family: Flag,
        mean: Number,
        cant_tell: Count,
        unproven: Count,
        scores: Rows<Scored>,
    }
    Scored { score: Number, support: Text, }
    Pick { judge: Text, picked: Count, sessions: Count, }
    Problems { proven: Count, }
    Judging { cost: Soft<Cost>, }
    Session {
        id: Text,
        case_id: Text,
        round: Text,
        judge: Text,
        status: Text,
        builds: Rows<Candidate>,
        merge: Soft<Merge>,
        last_failure: Text,
        unused: Soft<Unused>,
        refused: Soft<Refusal>,
        model_unknown: Flag,
        cost: Soft<Cost>,
    }
    Candidate { label: Text, build: Text, display_name: Text, }
    Merge { build: Text, reason: Text, }
    /// What a judge had written in a session that doesn't count.
    Unused { merge: Soft<Merge>, text: Text, }
    Refusal { detail: Text, }
    Review {
        session: Text,
        judge: Soft<Judge>,
        model_unknown: Flag,
        same_family: Flag,
        scores: Rows<LensScore>,
        problems: Rows<Problem>,
    }
    LensScore { lens: Text, score: Number, reason: Text, cites: Rows<Cite>, support: Text, }
    Problem {
        id: Text,
        lens: Text,
        title: Text,
        who: Text,
        likelihood: Text,
        cost: Text,
        path: Text,
        quote: Text,
        quote_found: Flag,
        status: Text,
        detail: Text,
        reproduction: Soft<Reproduction>,
    }
    Reproduction { command: Text, files: Rows<File>, shows: Soft<Shows>, runs: Rows<Rerun>, }
    Shows { output: Text, slower_than_ms: Number, size: Text, }
    Rerun { on: Text, showed: Flag, timed_out: Flag, output: Text, }

    /// `GET /api/runs/<run>/builds/<trial>`
    Build {
        run_id: Text,
        trial_key: Text,
        case_id: Text,
        rep: Count,
        display_name: Text,
        outcome: Text,
        reasons: Rows<Text>,
        end: Text,
        model: Soft<Answering>,
        cost: Soft<Cost>,
        wall_ms: Number,
        roles: Soft<Roles>,
        request: Text,
        checks: Rows<Check>,
        mentions: Rows<Mention>,
        files: Rows<File>,
        patch_unavailable: Text,
        lenses: Rows<Lens>,
        judges: Rows<Judge>,
        reviews: Rows<Review>,
    }
    Mention { path: Text, line: Count, text: Text, }
    Check {
        id: Text,
        behavior: Text,
        essential: Flag,
        status: Text,
        reason: Text,
        tests: Soft<Tests>,
        failures: Rows<Text>,
        output: Text,
    }
    Tests { expected: Count, ran: Count, failed: Count, }
    File {
        path: Text,
        status: Text,
        added: Count,
        removed: Count,
        binary: Flag,
        text: Text,
    }
}

/// Code a judge quoted, from the build or from the unmodified start.
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Cite {
    #[serde(rename = "in")]
    pub at: Text,
    pub path: Text,
    pub quote: Text,
    pub verified: Flag,
}
