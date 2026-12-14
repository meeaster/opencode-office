use chrono::{DateTime, Local, Utc};
use serde::Deserialize;
use std::fmt::Write;

pub type Time = DateTime<Utc>;

pub fn stamp(time: Time) -> String {
    time.with_timezone(&Local)
        .format("%b %-d, %H:%M")
        .to_string()
}

pub fn age(time: Time, as_of: Time) -> String {
    let seconds = (as_of - time).num_seconds();
    match seconds {
        ..60 => "now".into(),
        60..3600 => format!("{}m", seconds / 60),
        3600..86400 => format!("{}h", seconds / 3600),
        _ => format!("{}d", seconds / 86400),
    }
}

pub fn encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            write!(out, "%{b:02X}").unwrap();
        }
    }
    out
}

fn label(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub fn repository(repo: &str) -> bool {
    repo.split_once('/').is_some_and(|(owner, name)| {
        label(owner, 39)
            && (1..=100).contains(&name.len())
            && !matches!(name, "." | "..")
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    })
}

fn positive(v: &str) -> bool {
    !v.starts_with('0') && v.bytes().all(|b| b.is_ascii_digit()) && v.parse::<u64>().is_ok()
}

pub fn number(v: &str) -> bool {
    positive(v) && v.parse::<i32>().is_ok()
}

pub fn pull_url(url: &str) -> Option<(&str, &str)> {
    let (repo, n) = url
        .strip_prefix("https://github.com/")?
        .split_once("/pull/")?;
    (repository(repo) && number(n)).then_some((repo, n))
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct Viewer {
    pub login: String,
    pub epoch: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot<T> {
    pub viewer: Viewer,
    pub as_of: Time,
    pub value: T,
    pub coverage: String,
    pub status: String,
    pub unavailable: Option<Vec<String>>,
}

impl<T> Snapshot<T> {
    pub fn partial(&self) -> bool {
        self.status == "partial"
    }

    pub fn missing(&self, part: &str) -> bool {
        self.unavailable
            .iter()
            .flatten()
            .any(|s| s.to_lowercase().contains(part))
    }

    pub fn limitation(&self) -> Option<String> {
        if self.partial() {
            let parts = self.unavailable.as_deref().unwrap_or_default().join(", ");
            Some(if parts.is_empty() {
                "Some GitHub data is unavailable. Refresh to try again.".into()
            } else {
                format!("Unavailable: {parts}. Refresh to try again.")
            })
        } else if !matches!(self.coverage.as_str(), "" | "complete" | "full" | "all") {
            Some(self.coverage.clone())
        } else {
            None
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pulls {
    pub rows: Vec<Row>,
    pub next: Option<String>,
    #[serde(default)]
    pub sso_hidden: usize,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub repo: String,
    pub number: u32,
    pub title: String,
    pub url: String,
    pub author: Option<String>,
    pub private: Option<bool>,
    pub state: String,
    pub updated_at: Time,
    pub review: Option<String>,
    pub sha: String,
    pub checks: Option<Checks>,
    pub jira: Option<Jira>,
    #[serde(default)]
    pub issues: Vec<Jira>,
}

impl Row {
    pub fn valid(&self) -> bool {
        pull_url(&self.url).is_some_and(|(repo, n)| {
            repo.eq_ignore_ascii_case(&self.repo) && n == self.number.to_string()
        })
    }

    pub fn name(&self) -> String {
        format!("{} #{}", self.repo, self.number)
    }

    pub fn review(&self) -> &'static str {
        match self.review.as_deref() {
            Some("APPROVED") => "Approved",
            Some("CHANGES_REQUESTED") => "Changes requested",
            Some("REVIEW_REQUIRED") => "Review required",
            None => "No decision",
            _ => "Unknown",
        }
    }
}

#[derive(Clone, Deserialize)]
pub struct Checks {
    pub state: String,
    pub total: Option<u32>,
    pub passed: Option<u32>,
    pub failed: Option<u32>,
    pub pending: Option<u32>,
}

#[derive(Clone, Deserialize)]
pub struct Jira {
    pub key: String,
    pub site: String,
    pub url: String,
}

impl Jira {
    pub fn split<'a>(&self, title: &'a str) -> Option<(&'a str, &'a str)> {
        let (prefix, n) = self.key.split_once('-')?;
        let host = self.site.strip_prefix("https://")?;
        let host = match host.split_once(':') {
            Some((name, port)) if positive(port) && port.parse::<u16>().is_ok() => name,
            _ => host,
        };
        if host.len() > 253
            || !host.contains('.')
            || !host.split('.').all(|s| label(s, 63))
            || !host
                .rsplit('.')
                .next()?
                .starts_with(|c: char| c.is_ascii_alphabetic())
            || self.url != format!("{}/browse/{}", self.site, self.key)
            || !(2..=32).contains(&prefix.len())
            || !prefix.as_bytes()[0].is_ascii_uppercase()
            || !prefix
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            || !positive(n)
            || n.len() > 12
        {
            return None;
        }
        let trimmed = title.trim_start();
        let bracket = trimmed.starts_with('[');
        let after = trimmed
            .strip_prefix('[')
            .unwrap_or(trimmed)
            .strip_prefix(&self.key)?;
        let rest = if bracket {
            after.strip_prefix(']')?
        } else {
            after
        };
        if !rest.is_empty() && !rest.starts_with(':') && !rest.starts_with(char::is_whitespace) {
            return None;
        }
        Some((&title[..title.len() - after.len() - self.key.len()], after))
    }

    pub fn path(&self) -> String {
        format!(
            "/issue?key={}&site={}",
            encode(&self.key),
            encode(&self.site)
        )
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub key: String,
    pub title: String,
    pub status: Option<String>,
    pub assignee: Option<String>,
    pub as_of: Time,
    pub url: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pull {
    pub row: Row,
    pub head: Option<String>,
    pub base: Option<String>,
    pub changed_files: Option<u64>,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub mergeable: Option<String>,
    pub merge_state_status: Option<String>,
    pub is_in_merge_queue: Option<bool>,
    pub closed_at: Option<Time>,
    pub merged_at: Option<Time>,
    pub merged_by: Option<String>,
    pub reviews: Option<Vec<Review>>,
    pub requested: Option<Vec<String>>,
    pub contexts: Option<Vec<Check>>,
    pub next: Option<String>,
}

#[derive(Clone, Deserialize)]
pub struct Review {
    pub login: String,
    pub state: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub id: String,
    pub name: String,
    pub state: String,
    pub workflow: Option<String>,
    pub run: Option<u64>,
    pub attempt: Option<u64>,
    pub started_at: Option<Time>,
    pub completed_at: Option<Time>,
    pub url: Option<String>,
    pub required: Option<bool>,
}

impl Check {
    pub fn key(&self) -> String {
        format!("gh:check:{}", self.id)
    }
    pub fn run_url(&self, repo: &str) -> Option<&str> {
        let url = self.url.as_deref()?;
        let path = url.strip_prefix(&format!("https://github.com/{repo}/actions/runs/"))?;
        let (id, tail) = path.split_once('/').unwrap_or((path, ""));
        (positive(id)
            && (tail.is_empty()
                || tail.strip_prefix("job/").is_some_and(positive)
                || tail.strip_prefix("attempts/").is_some_and(positive)))
        .then_some(url)
    }

    pub fn duration(&self, as_of: Time) -> String {
        let Some(start) = self.started_at else {
            return "—".into();
        };
        let end = match self.completed_at {
            Some(end) => end,
            None if self.state == "IN_PROGRESS" => as_of,
            _ => return "—".into(),
        };
        match (end - start).num_seconds() {
            ..0 => "—".into(),
            n @ 0..60 => format!("{n}s"),
            n => format!("{}m {:02}s", n / 60, n % 60),
        }
    }

    pub fn priority(&self) -> u8 {
        match self.state.as_str() {
            "FAILURE" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => 0,
            "IN_PROGRESS" | "PENDING" | "WAITING" | "QUEUED" | "REQUESTED" | "EXPECTED" => 1,
            "SUCCESS" => 3,
            _ => 2,
        }
    }
}

#[derive(Clone, Deserialize)]
pub struct Contributions {
    pub start: Time,
    pub end: Time,
    pub days: Vec<Day>,
    pub repos: Vec<Repo>,
}

#[derive(Clone, Deserialize)]
pub struct Day {
    pub date: chrono::NaiveDate,
    pub count: Option<u32>,
}

#[derive(Clone, Deserialize)]
pub struct Repo {
    pub repo: String,
    pub commits: Option<u32>,
    pub issues: Option<u32>,
    pub pulls: Option<u32>,
    pub reviews: Option<u32>,
    pub items: Vec<Item>,
}

#[derive(Clone, Deserialize)]
pub struct Item {
    pub title: String,
    pub url: Option<String>,
    pub date: String,
    pub kind: String,
}
