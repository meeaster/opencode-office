mod activity;
mod inspector;
mod model;
mod queue;
#[cfg(test)]
mod tests;
mod view;

use model::*;
use office_ui::{Api, Page, Reply, Ui, icons};
use rune::{El, Icon, TextEdit};
use serde_json::Value;
use std::{any::Any, cell::Cell, rc::Rc};

pub fn page() -> Box<dyn Page> {
    Box::new(Github::default())
}

#[derive(Clone, Default, PartialEq, Eq)]
struct Filters {
    state: usize,
    repo: String,
    q: String,
}

const STATES: [&str; 5] = ["All", "Open", "Draft", "Merged", "Closed"];

#[derive(Clone)]
enum Read {
    Queue,
    Detail(String),
    Activity,
    Preview(Jira),
}

impl Read {
    fn path(&self, filters: &Filters, page: Option<&str>, refresh: bool) -> String {
        let mut path = match self {
            Self::Queue => {
                let mut path = format!("/pulls?state={}", STATES[filters.state].to_lowercase());
                if !filters.repo.is_empty() {
                    path.push_str(&format!("&repo={}", encode(&filters.repo)));
                }
                if !filters.q.is_empty() {
                    path.push_str(&format!("&q={}", encode(&filters.q)));
                }
                path
            }
            Self::Detail(url) => {
                let (repo, number) = pull_url(url).expect("validated pull request");
                format!("/pull?repo={}&number={number}", encode(repo))
            }
            Self::Activity => "/contributions".into(),
            Self::Preview(jira) => return jira.path(),
        };
        if let Some(page) = page {
            path.push_str(&format!("&page={}", encode(page)));
        }
        if refresh {
            path.push_str(if path.contains('?') {
                "&refresh=1"
            } else {
                "?refresh=1"
            });
        }
        path
    }
}

#[derive(Clone, Default)]
enum Preview {
    #[default]
    Closed,
    Loading,
    Failed,
    Ready(Issue),
}

#[derive(Clone, Default)]
struct Desk {
    filters: Filters,
    query: TextEdit,
    repo_edit: Option<TextEdit>,
    suggestions: Vec<String>,
    validation: Option<&'static str>,
    list: Option<Snapshot<Pulls>>,
    selected: Option<String>,
    detail: Option<Snapshot<Pull>>,
    expanded: Option<String>,
    preview: Preview,
    preview_url: String,
    vanished: bool,
    record: bool,
    direct: bool,
    contributions: bool,
    activity: Option<Snapshot<Contributions>>,
    repository: Option<String>,
    problem: Option<String>,
    list_y: Rc<Cell<f32>>,
    detail_y: Rc<Cell<f32>>,
    activity_y: Rc<Cell<f32>>,
}

#[derive(Default)]
struct Github {
    desk: Desk,
    viewer: Option<Viewer>,
    generation: u64,
    pending: Option<(Read, Option<String>, bool)>,
    wide: Cell<bool>,
    focus: Option<String>,
}

impl Github {
    fn cancel(&mut self) {
        self.generation += 1;
        self.pending = None;
        if matches!(self.desk.preview, Preview::Loading) {
            self.desk.preview = Preview::Closed;
        }
    }

    fn schedule(&mut self, read: Read, next: Option<String>, refresh: bool) {
        self.cancel();
        if let Read::Preview(jira) = &read {
            self.desk.preview_url = jira.url.clone();
            self.desk.preview = Preview::Loading;
        } else {
            self.desk.problem = None;
        }
        self.pending = Some((read, next, refresh));
    }

    fn load(&mut self, api: &mut Api, refresh: bool) {
        let read = if self.desk.contributions {
            Read::Activity
        } else if let Some(url) = &self.desk.selected
            && (self.desk.direct || (!self.wide.get() && self.desk.record))
        {
            Read::Detail(url.clone())
        } else {
            Read::Queue
        };
        self.schedule(read, None, refresh);
        self.idle(api);
    }

    fn select(&mut self, url: String, compact: bool) {
        if self.desk.selected.as_ref() != Some(&url) {
            self.desk.reset_record();
            self.desk.selected = Some(url.clone());
        }
        self.desk.vanished = false;
        self.desk.record = true;
        if compact {
            self.focus = Some("gh:back".into());
        }
        self.schedule(Read::Detail(url), None, false);
    }

    fn filter(&mut self, filters: Filters) {
        self.desk.filters = filters;
        self.desk.query = TextEdit::new(&self.desk.filters.q);
        self.desk.validation = None;
        self.desk.repo_edit = None;
        self.desk.list = None;
        self.desk.list_y = Default::default();
        self.desk.reset_record();
        self.desk.vanished = false;
        self.schedule(Read::Queue, None, false);
    }

    fn sign_out(&mut self, problem: String) {
        self.cancel();
        self.desk = Desk {
            problem: Some(problem),
            ..Default::default()
        };
        self.viewer = None;
        self.focus = None;
    }

    fn receive(&mut self, generation: u64, read: Read, append: bool, refresh: bool, reply: Reply) {
        if let Read::Preview(jira) = read {
            if generation == self.generation {
                self.desk.preview = reply
                    .ok()
                    .and_then(|v| serde_json::from_value::<Issue>(v).ok())
                    .filter(|issue| issue.key == jira.key && issue.url == jira.url)
                    .map_or(Preview::Failed, Preview::Ready);
            }
            return;
        }
        let data = match reply {
            Err(e) if e.starts_with("HTTP 401") || e.starts_with("HTTP 403") => {
                self.sign_out(
                    "Office Desktop denied access. Check the Office connection and refresh.".into(),
                );
                return;
            }
            Err(e) => {
                if generation != self.generation {
                    return;
                }
                if e.starts_with("HTTP 404") && matches!(read, Read::Detail(_)) {
                    self.desk.vanish();
                }
                let problem = if e.starts_with("HTTP 400") {
                    "GitHub couldn’t use this search or page. Check the filters, then refresh."
                } else if e.starts_with("HTTP 404") {
                    "This record or page is no longer available. Refresh to try again."
                } else {
                    "Can’t reach Office Desktop. Check your connection and refresh."
                };
                self.desk.problem = Some(problem.into());
                return;
            }
            Ok(v) => v,
        };
        let reason = data["reason"].as_str().unwrap_or_default();
        if data["status"] == "blocked" && matches!(reason, "auth" | "changed" | "tool") {
            self.sign_out(blocked(reason, &data));
            return;
        }
        let viewer = serde_json::from_value::<Viewer>(data["viewer"].clone()).ok();
        if let (Some(old), Some(current)) = (&self.viewer, &viewer)
            && old != current
        {
            self.sign_out(blocked("changed", &data));
            return;
        }
        if generation != self.generation {
            return;
        }
        if data["status"] == "blocked" {
            if !matches!(reason, "offline" | "limited" | "timeout")
                && matches!(read, Read::Detail(_))
            {
                self.desk.vanish();
            }
            self.desk.problem = Some(blocked(reason, &data));
            return;
        }
        let valid = viewer
            .as_ref()
            .is_some_and(|v| !v.login.is_empty() && !v.epoch.is_empty())
            && matches!(data["status"].as_str(), Some("ok" | "partial"));
        if !valid {
            self.sign_out("Couldn’t verify the GitHub account. Refresh to try again.".into());
            return;
        }
        self.viewer = viewer;
        let result = match read {
            Read::Queue => self.accept_list(data, append, refresh),
            Read::Detail(url) => self.accept_detail(data, &url, append),
            Read::Activity => serde_json::from_value::<Snapshot<Contributions>>(data)
                .ok()
                .map(|activity| {
                    if !activity
                        .value
                        .repos
                        .iter()
                        .any(|r| self.desk.repository.as_ref() == Some(&r.repo))
                    {
                        self.desk.repository = None;
                    }
                    self.desk.activity = Some(activity);
                }),
            Read::Preview(_) => unreachable!(),
        };
        if result.is_none() {
            self.desk.problem =
                Some("Couldn’t verify the GitHub response. Refresh to try again.".into());
        }
    }

    fn accept_list(&mut self, data: Value, append: bool, refresh: bool) -> Option<()> {
        let mut list: Snapshot<Pulls> = serde_json::from_value(data).ok()?;
        if !list.value.rows.iter().all(|row| {
            row.valid()
                && row
                    .author
                    .as_ref()
                    .is_none_or(|a| a.eq_ignore_ascii_case(&list.viewer.login))
        }) {
            return None;
        }
        let d = &mut self.desk;
        if append {
            let old = d.list.as_ref()?;
            let mut rows = old.value.rows.clone();
            for row in list.value.rows {
                if !rows.iter().any(|prev| prev.url == row.url) {
                    rows.push(row);
                }
            }
            list.value.rows = rows;
            list.value.sso_hidden += old.value.sso_hidden;
            list.as_of = old.as_of.min(list.as_of);
            if old.partial() {
                list.status = "partial".into();
            }
        }
        list.value
            .rows
            .sort_by_key(|row| std::cmp::Reverse(row.updated_at));
        for row in &list.value.rows {
            if !d.suggestions.contains(&row.repo) {
                d.suggestions.push(row.repo.clone());
            }
        }
        if d.suggestions.len() > 100 {
            d.suggestions.drain(..d.suggestions.len() - 100);
        }
        let selected = list
            .value
            .rows
            .iter()
            .find(|row| d.selected.as_ref() == Some(&row.url));
        if selected.is_none() && d.selected.is_some() {
            d.reset_record();
            d.vanished = true;
        }
        if let Some(row) = selected
            && d.detail
                .as_ref()
                .is_some_and(|detail| detail.value.row.sha != row.sha)
        {
            d.detail = None;
            d.expanded = None;
            d.preview = Preview::Closed;
        }
        d.list = Some(list);
        if !append && self.wide.get() {
            if let Some(url) = d.selected.clone() {
                self.schedule(Read::Detail(url), None, refresh);
            } else {
                self.auto_select();
            }
        }
        Some(())
    }

    fn auto_select(&mut self) {
        if self.desk.selected.is_none()
            && !self.desk.vanished
            && !self.desk.contributions
            && self.desk.problem.is_none()
            && let Some(first) = self.desk.rows().first()
        {
            let url = first.url.clone();
            self.desk.selected = Some(url.clone());
            self.schedule(Read::Detail(url), None, false);
        }
    }

    fn accept_detail(&mut self, data: Value, url: &str, append: bool) -> Option<()> {
        let mut detail: Snapshot<Pull> = serde_json::from_value(data).ok()?;
        let d = &mut self.desk;
        let row = &detail.value.row;
        if !row.valid() || !row.url.eq_ignore_ascii_case(url) || d.selected.as_deref() != Some(url)
        {
            return None;
        }
        if !d.direct
            && row
                .author
                .as_ref()
                .is_some_and(|a| !a.eq_ignore_ascii_case(&detail.viewer.login))
        {
            d.vanish();
            return None;
        }
        if let Some(old) = &d.detail {
            if old.value.row.sha != row.sha {
                d.expanded = None;
                if append {
                    self.schedule(Read::Detail(url.into()), None, false);
                    self.desk.detail = None;
                    return Some(());
                }
            } else if append {
                let mut checks = old.value.contexts.clone().unwrap_or_default();
                let mut seen: std::collections::HashSet<_> =
                    checks.iter().map(Check::key).collect();
                for check in detail.value.contexts.take().unwrap_or_default() {
                    if seen.insert(check.key()) {
                        checks.push(check);
                    }
                }
                detail.value.contexts = Some(checks);
                detail.as_of = old.as_of.min(detail.as_of);
                if old.partial() {
                    detail.status = "partial".into();
                }
            }
            if !row.issues.iter().any(|j| j.url == d.preview_url) {
                d.preview = Preview::Closed;
            }
        }
        if let Some(checks) = &mut detail.value.contexts {
            checks.sort_by(|a, b| a.priority().cmp(&b.priority()).then(a.name.cmp(&b.name)));
        }
        if !detail
            .value
            .contexts
            .iter()
            .flatten()
            .any(|c| d.expanded.as_ref() == Some(&c.key()))
        {
            d.expanded = None;
        }
        if !d.direct
            && let Some(list) = &mut d.list
            && let Some(item) = list.value.rows.iter_mut().find(|r| r.url == url)
        {
            if item.sha != row.sha && detail.as_of < list.as_of {
                d.detail = None;
                d.problem = Some(
                    "Checks belong to a previous commit. Refresh to load the current head.".into(),
                );
                return Some(());
            }
            if d.filters.state != 0 && !STATES[d.filters.state].eq_ignore_ascii_case(&row.state) {
                d.vanish();
                return Some(());
            }
            if detail.as_of >= list.as_of {
                *item = row.clone();
            }
        }
        d.detail = Some(detail);
        Some(())
    }
}

impl Desk {
    fn rows(&self) -> &[Row] {
        self.list.as_ref().map_or(&[], |s| &s.value.rows)
    }
    fn reset_record(&mut self) {
        self.selected = None;
        self.detail = None;
        self.detail_y = Default::default();
        self.expanded = None;
        self.preview = Preview::Closed;
        self.record = false;
    }
    fn vanish(&mut self) {
        let retry = self.direct.then(|| self.selected.clone()).flatten();
        if let Some(list) = &mut self.list {
            list.value
                .rows
                .retain(|r| self.selected.as_ref() != Some(&r.url));
        }
        self.reset_record();
        self.selected = retry;
        self.vanished = true;
    }
}

fn blocked(reason: &str, value: &Value) -> String {
    let msg = match reason {
        "auth" => {
            "GitHub CLI needs your attention. Check the active account in WSL with gh auth status --hostname github.com, then refresh."
        }
        "changed" => "The active GitHub account changed. Refresh to load its pull requests.",
        "tool" => "Office couldn’t find a ready GitHub CLI. Check Office tools, then refresh.",
        "offline" => "Couldn’t reach GitHub. Refresh when connected.",
        "timeout" => "GitHub took too long to respond. Refresh to try again.",
        "limited" => "GitHub rate limit reached.",
        _ => "GitHub data is unavailable. Refresh to try again.",
    };
    if let Ok(t) = serde_json::from_value::<Time>(value["retryAt"].clone()) {
        format!("{msg} Refresh after {}.", stamp(t))
    } else {
        msg.into()
    }
}

impl Page for Github {
    fn title(&self) -> &'static str {
        "GitHub"
    }
    fn icon(&self) -> &'static Icon {
        &icons::GITHUB
    }
    fn take_focus(&mut self) -> Option<String> {
        self.focus.take()
    }
    fn accepts(&self, url: &str) -> bool {
        pull_url(url).is_some()
    }
    fn open(&mut self, url: &str, api: &mut Api) {
        if !self.accepts(url) {
            return;
        }
        self.desk = Desk {
            selected: Some(url.into()),
            direct: true,
            record: true,
            ..Default::default()
        };
        self.focus = None;
        self.load(api, false);
    }
    fn bookmark(&self) -> Box<dyn Any> {
        Box::new((self.viewer.clone(), self.desk.clone()))
    }
    fn restore(&mut self, state: Box<dyn Any>, api: &mut Api) {
        self.cancel();
        if let Ok(saved) = state.downcast::<(Option<Viewer>, Desk)>()
            && saved.0 == self.viewer
            && self.viewer.is_some()
        {
            self.desk = saved.1;
            self.focus = None;
        } else {
            self.desk = Desk::default();
            self.load(api, false);
        }
    }
    fn refresh(&mut self, api: &mut Api) {
        self.load(api, true);
    }
    fn activate(&mut self, api: &mut Api) {
        if self.desk.direct {
            self.desk = Desk::default();
        }
        self.load(api, false);
    }
    fn idle(&mut self, api: &mut Api) {
        if api.busy() {
            return;
        }
        let Some((read, page, refresh)) = self.pending.take() else {
            return;
        };
        let path = read.path(&self.desk.filters, page.as_deref(), refresh);
        let generation = self.generation;
        let preview = matches!(read, Read::Preview(_));
        let done = move |this: &mut Self, reply, _: &mut Api| {
            this.receive(generation, read, page.is_some(), refresh, reply)
        };
        if preview {
            api.get_from::<Self>("atlassian", path, done);
        } else {
            api.get::<Self>(path, done);
        }
    }
    fn view(&self, ui: &Ui) -> El {
        self.render(ui)
    }
}
