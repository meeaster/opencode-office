mod description;
mod view;
use chrono::{DateTime, Utc};
use office_ui::{Api, Page, Ui, icons};
use rune::{El, Icon, TextEdit};
use serde::Deserialize;
use std::{any::Any, cell::Cell, collections::HashSet, rc::Rc};

pub fn page() -> Box<dyn Page> {
    Box::new(Atlassian::default())
}

#[derive(Deserialize)]
struct Issue {
    key: String,
    title: String,
    status: String,
    category: Option<String>,
    updated: Option<i64>,
    assigned: bool,
    created: bool,
    assignee: String,
    creator: String,
}
#[derive(Deserialize)]
struct Group {
    sprint: Option<String>,
    end: Option<i64>,
    issues: Vec<Issue>,
}
#[derive(Deserialize)]
struct Board {
    id: u32,
    name: String,
    groups: Vec<Group>,
}
#[derive(Deserialize)]
struct Snapshot {
    viewer: String,
    site: String,
    boards: Vec<Board>,
    #[serde(rename = "asOf")]
    as_of: DateTime<Utc>,
}
#[derive(Deserialize)]
struct Reference {
    key: String,
    title: Option<String>,
    status: Option<String>,
    relation: Option<String>,
}
#[derive(Deserialize)]
struct Comment {
    author: String,
    text: String,
    at: Option<i64>,
}
#[derive(Deserialize)]
struct Detail {
    #[serde(flatten)]
    issue: Issue,
    viewer: String,
    url: String,
    kind: Option<String>,
    priority: Option<String>,
    description: Vec<description::Node>,
    parent: Option<Reference>,
    links: Option<Vec<Reference>>,
    comments: Option<Vec<Comment>>,
}
#[derive(Deserialize)]
struct Checks {
    pending: Option<usize>,
    failed: Option<usize>,
    state: String,
}
#[derive(Deserialize)]
struct Pull {
    repo: String,
    number: u32,
    url: String,
    title: String,
    state: String,
    checks: Option<Checks>,
}
#[derive(Deserialize)]
struct Pulls {
    rows: Vec<Pull>,
    next: Option<String>,
}
#[derive(Deserialize)]
struct Related {
    value: Pulls,
    coverage: String,
    status: String,
}

#[derive(Default, Clone)]
struct Filters {
    backlog: bool,
    everyone: bool,
    board: Option<u32>,
    query: TextEdit,
    selected: [String; 2],
    record: bool,
    direct: Option<String>,
    offset: Rc<Cell<f32>>,
}
struct Section<'a> {
    board: &'a Board,
    group: &'a Group,
    issues: Vec<&'a Issue>,
}
#[derive(Default)]
struct List<'a> {
    sections: Vec<Section<'a>>,
    mine: usize,
    total: usize,
}

impl Filters {
    fn selected(&self) -> &str {
        &self.selected[self.backlog as usize]
    }
    fn list<'a>(&self, snapshot: &'a Snapshot) -> List<'a> {
        let term = self.query.text.trim().to_lowercase();
        let mut seen = HashSet::new();
        let mut list = List::default();
        for board in &snapshot.boards {
            if self.board.is_some_and(|id| id != board.id) {
                continue;
            }
            for group in &board.groups {
                let mut issues = Vec::new();
                for issue in &group.issues {
                    if !term.is_empty()
                        && !issue.key.to_lowercase().contains(&term)
                        && !issue.title.to_lowercase().contains(&term)
                    {
                        continue;
                    }
                    if !seen.insert(&issue.key) {
                        continue;
                    }
                    list.total += 1;
                    list.mine += usize::from(issue.assigned);
                    if self.backlog || self.everyone || issue.assigned {
                        issues.push(issue);
                    }
                }
                if !issues.is_empty() {
                    list.sections.push(Section {
                        board,
                        group,
                        issues,
                    });
                }
            }
        }
        list
    }
}

#[derive(Default)]
struct Atlassian {
    site: String,
    filters: Filters,
    snapshot: Option<Snapshot>,
    detail: Option<Detail>,
    problem: Option<String>,
    detail_error: Option<String>,
    related: Option<Result<Related, String>>,
    generation: u64,
    list_generation: u64,
    pending_list: Option<bool>,
    pending_detail: Option<bool>,
    picker: bool,
    focus: Option<String>,
    wide: Cell<bool>,
}

fn valid_key(key: &str) -> bool {
    let Some((prefix, n)) = key.split_once('-') else {
        return false;
    };
    (2..=32).contains(&prefix.len())
        && prefix.as_bytes()[0].is_ascii_uppercase()
        && prefix
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && (1..=12).contains(&n.len())
        && !n.starts_with('0')
        && n.bytes().all(|b| b.is_ascii_digit())
}

fn query(site: &str, key: &str, refresh: bool) -> String {
    format!(
        "site={}&key={key}{}",
        site.replace("://", "%3A%2F%2F"),
        if refresh { "&refresh=1" } else { "" }
    )
}

impl Atlassian {
    fn current(&self) -> &str {
        self.filters
            .direct
            .as_deref()
            .unwrap_or(self.filters.selected())
    }
    fn load(&mut self, refresh: bool) {
        self.generation += 1;
        self.list_generation += 1;
        self.problem = None;
        self.picker = false;
        self.pending_list = self.filters.direct.is_none().then_some(refresh);
        self.pending_detail = self.filters.direct.is_some().then_some(refresh);
    }
    fn select(&mut self, key: String, refresh: bool) {
        if self.filters.selected() != key {
            self.filters.selected[self.filters.backlog as usize] = key;
            self.detail = None;
            self.related = None;
        }
        self.generation += 1;
        self.detail_error = None;
        self.pending_detail = (!self.current().is_empty()
            && (self.filters.record || self.wide.get()))
        .then_some(refresh);
    }
    fn reconcile(&mut self, refresh: bool) {
        let Some(snapshot) = &self.snapshot else {
            return;
        };
        let list = self.filters.list(snapshot);
        let mut issues = list.sections.iter().flat_map(|s| s.issues.iter());
        let key = issues
            .clone()
            .find(|i| i.key == self.filters.selected())
            .or_else(|| issues.next())
            .map(|i| i.key.clone())
            .unwrap_or_default();
        if key.is_empty() {
            self.filters.record = false;
        }
        if !refresh && key == self.filters.selected() && self.detail.is_some() {
            return;
        }
        self.select(key, refresh);
    }
    fn filter(&mut self) {
        self.filters.record = false;
        self.filters.offset = Default::default();
        self.picker = false;
        if self.pending_list.is_none() && self.snapshot.is_some() {
            self.reconcile(false);
        }
    }
    fn fetch_list(&mut self, api: &mut Api, refresh: bool) {
        let path = if self.filters.backlog {
            "/backlog"
        } else {
            "/active"
        };
        let generation = self.list_generation;
        api.get(
            format!("{path}{}", if refresh { "?refresh=1" } else { "" }),
            move |p: &mut Self, reply, _| {
                if generation != p.list_generation {
                    return;
                }
                match reply.and_then(|v| {
                    serde_json::from_value::<Snapshot>(v)
                        .map_err(|_| "Invalid Jira response".to_owned())
                }) {
                    Ok(data) => {
                        if p.snapshot
                            .as_ref()
                            .is_some_and(|s| s.viewer != data.viewer || s.site != data.site)
                        {
                            p.filters.selected = Default::default();
                            p.detail = None;
                            p.related = None;
                        }
                        if p.filters
                            .board
                            .is_some_and(|id| !data.boards.iter().any(|b| b.id == id))
                        {
                            p.filters.board = None;
                        }
                        p.site = data.site.clone();
                        p.detail = None;
                        p.related = None;
                        p.snapshot = Some(data);
                        p.reconcile(refresh);
                    }
                    Err(e) => {
                        if e.starts_with("HTTP 401")
                            || e.starts_with("HTTP 403")
                            || e.contains("twg login")
                        {
                            p.snapshot = None;
                            p.detail = None;
                            p.related = None;
                        }
                        p.problem = Some(e);
                    }
                }
            },
        );
    }
    fn fetch_detail(&mut self, api: &mut Api, refresh: bool) {
        let generation = self.generation;
        let key = self.current().to_owned();
        let params = query(&self.site, &key, refresh);
        api.get(
            format!("/issue?{params}"),
            move |p: &mut Self, reply, api| {
                if generation != p.generation {
                    return;
                }
                let data = reply.and_then(|v| {
                    serde_json::from_value::<Detail>(v).map_err(|_| "Invalid Jira issue".to_owned())
                });
                let issue = match data {
                    Ok(d) if d.issue.key == key && d.url == format!("{}/browse/{key}", p.site) => d,
                    _ => {
                        p.detail = None;
                        p.related = None;
                        p.detail_error =
                            Some("Issue unavailable. Check Jira access and refresh.".into());
                        return;
                    }
                };
                if p.snapshot
                    .as_ref()
                    .is_some_and(|s| s.viewer != issue.viewer)
                {
                    p.snapshot = None;
                    p.detail = None;
                    p.related = None;
                    p.problem = Some("Jira account changed. Refresh to reload.".into());
                    return;
                }
                p.detail = Some(issue);
                p.detail_error = None;
                p.related = None;
                p.fetch_related(api, refresh, None);
            },
        );
    }
    fn fetch_related(&mut self, api: &mut Api, refresh: bool, next: Option<&str>) {
        let mut params = query(&self.site, self.current(), refresh);
        if let Some(token) = next {
            if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
                return;
            }
            params.push_str(&format!("&page={token}"));
        }
        let generation = self.generation;
        let append = next.is_some();
        api.get_from(
            "github",
            format!("/related?{params}"),
            move |p: &mut Self, reply, _| {
                if generation != p.generation {
                    return;
                }
                p.related = match reply {
                    Err(e)
                        if !append && (e.starts_with("HTTP 400") || e.starts_with("HTTP 404")) =>
                    {
                        None
                    }
                    Ok(v) => {
                        Some(serde_json::from_value(v).map_err(|_| "GitHub unavailable".into()))
                    }
                    Err(_) => Some(Err("GitHub unavailable".into())),
                };
            },
        );
    }
}

static TICKET: Icon = Icon {
    name: "ticket",
    view: 20.,
    body: r#"<path d="M2 4h16v4a2 2 0 0 0 0 4v4H2v-4a2 2 0 0 0 0-4Z M7 10l2 2 4-5" stroke="currentColor" fill="none" stroke-width="1.5"/>"#,
};
impl Page for Atlassian {
    fn title(&self) -> &'static str {
        "Atlassian"
    }
    fn icon(&self) -> &'static Icon {
        &TICKET
    }
    fn initialize(&mut self, api: &mut Api) {
        api.get("/config", |p: &mut Self, r, _| {
            if let Ok(v) = r {
                p.site = v["site"].as_str().unwrap_or_default().into()
            }
        });
    }
    fn accepts(&self, url: &str) -> bool {
        !self.site.is_empty()
            && url
                .strip_prefix(&format!("{}/browse/", self.site))
                .is_some_and(valid_key)
    }
    fn open(&mut self, url: &str, _: &mut Api) {
        if self.accepts(url) {
            self.filters = Filters {
                direct: url.rsplit('/').next().map(str::to_owned),
                ..Default::default()
            };
            self.snapshot = None;
            self.detail = None;
            self.related = None;
            self.detail_error = None;
            self.load(false);
        }
    }
    fn bookmark(&self) -> Box<dyn Any> {
        Box::new(self.filters.clone())
    }
    fn restore(&mut self, state: Box<dyn Any>, _: &mut Api) {
        if let Ok(filters) = state.downcast::<Filters>() {
            self.filters = *filters;
            self.snapshot = None;
            self.detail = None;
            self.related = None;
            self.detail_error = None;
            self.load(false);
        }
    }
    fn activate(&mut self, _: &mut Api) {
        if self.filters.direct.is_some() {
            self.filters = Default::default();
            self.detail = None;
            self.related = None;
        }
        self.load(false);
    }
    fn refresh(&mut self, _: &mut Api) {
        self.load(true);
    }
    fn idle(&mut self, api: &mut Api) {
        if let Some(refresh) = self.pending_list.take() {
            self.fetch_list(api, refresh);
        } else if let Some(refresh) = self.pending_detail.take() {
            self.fetch_detail(api, refresh);
        }
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn view(&self, ui: &Ui) -> El {
        self.render(ui)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn one_row_per_key_in_board_order_and_board_specific_context() {
        let issue = |key: &str, assigned: bool| {
            json!({
                "key":key,"title":"Offline maps","assigned":assigned,"created":true,
                "status":"To Do","assignee":"A","creator":"B"
            })
        };
        let snapshot:Snapshot=serde_json::from_value(json!({
            "viewer":"a","site":"https://example.atlassian.net","asOf":"2026-01-01T00:00:00Z",
            "boards":[
                {"id":1,"name":"First","groups":[{"sprint":"Current","issues":[issue("APP-8",true),issue("APP-2",false)]}]},
                {"id":2,"name":"Second","groups":[{"issues":[issue("APP-2",false),issue("APP-3",true)]}]}
            ]
        })).unwrap();
        let mut filters = Filters::default();
        let keys = |f: &Filters| {
            f.list(&snapshot)
                .sections
                .into_iter()
                .flat_map(|s| s.issues.into_iter().map(|i| &i.key))
                .collect::<Vec<_>>()
        };
        assert_eq!(keys(&filters), ["APP-8", "APP-3"]);
        filters.everyone = true;
        assert_eq!(keys(&filters), ["APP-8", "APP-2", "APP-3"]);
        filters.everyone = false;
        filters.backlog = true;
        filters.board = Some(2);
        filters.query = TextEdit::new("app-2");
        assert_eq!(keys(&filters), ["APP-2"]);
        assert_eq!(filters.list(&snapshot).sections[0].board.name, "Second");
        filters.query = TextEdit::new("OFFLINE");
        assert_eq!(keys(&filters), ["APP-2", "APP-3"]);
    }

    #[test]
    fn only_the_configured_site_and_canonical_keys_route_internally() {
        let mut p = Atlassian::default();
        let url = "https://example.atlassian.net/browse/APP-12";
        assert!(!p.accepts(url));
        p.site = "https://example.atlassian.net".into();
        assert!(p.accepts(url));
        for wrong in [
            url.replace("example", "other"),
            format!("{url}?q=x"),
            format!("{url}/"),
            url.replace("APP-12", "APP-012"),
        ] {
            assert!(!p.accepts(&wrong));
        }
    }
}
