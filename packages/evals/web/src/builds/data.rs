//! The feature-build JSON. Every value is optional and an unexpected one reads as
//! missing, so one bad field can't take down the page or pass for a zero.
use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use serde_json::Value;
use std::ops::Deref;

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
        models: Rows<Model>,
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
    }
    Cost { usd: Number, usd_per_build: Number, billing: Soft<crate::api::Billing>, partial: Flag, }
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
    }
    Answering {
        requested: Soft<Identity>,
        answered: Rows<Answered>,
        auxiliary: Rows<Answered>,
        status: Text,
    }
    Identity { model: Text, display_name: Text, }
    Answered { model: Text, responses: Count, purpose: Text, }
    Version { display_name: Text, builds: Soft<Standing>, }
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
        request: Text,
        checks: Rows<Check>,
        files: Rows<File>,
        patch_unavailable: Text,
    }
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
