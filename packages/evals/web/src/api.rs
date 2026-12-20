use js_sys::futures::JsFuture;
use serde::{Deserialize, de::DeserializeOwned};
use std::collections::HashMap;
use wasm_bindgen::JsCast;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub run_id: String,
    pub eval: String,
    pub panels: Vec<String>,
    #[serde(skip)]
    pub cost: crate::evals::Spend,
    pub cases: Vec<String>,
    pub variants: Vec<String>,
    pub completed_trials: usize,
    pub total_trials: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    available_panels: Vec<String>,
    variants: Vec<Variant>,
    grades: Vec<Grade>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Variant {
    display_name: Option<String>,
    variant: String,
    checks: usize,
    passed: usize,
    wall_ms: Option<Stats>,
    costs: Option<Costs>,
}

#[derive(Deserialize)]
struct Cost {
    usd: Option<f64>,
    billing: String,
    partial: bool,
}

impl Cost {
    fn display(&self) -> String {
        let Some(usd) = self.usd else {
            return "—".into();
        };
        let suffix = if self.partial { "*" } else { "" };
        let amount = if usd > 0. && usd < 0.005 {
            "<$0.01".into()
        } else {
            format!("${usd:.2}")
        };
        format!("{amount}{suffix}")
    }
}

#[derive(Deserialize)]
struct PanelCost {
    panel: String,
    judge: Cost,
    total: Cost,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Costs {
    subject: Cost,
    judge: Cost,
    total: Cost,
    by_panel: Vec<PanelCost>,
}

impl Column {
    pub fn prices(&self, panel: Option<&str>) -> [String; 3] {
        let Some(costs) = &self.costs else {
            return std::array::from_fn(|_| "—".into());
        };
        let selected = panel.and_then(|p| costs.by_panel.iter().find(|c| c.panel == p));
        [
            costs.subject.display(),
            selected.map_or(&costs.judge, |s| &s.judge).display(),
            selected.map_or(&costs.total, |s| &s.total).display(),
        ]
    }

    pub fn billing(&self) -> &str {
        self.costs
            .as_ref()
            .map_or("unknown", |c| c.total.billing.as_str())
    }
}
#[derive(Deserialize)]
struct Stats {
    mean: f64,
}
#[derive(Deserialize)]
struct Grade {
    judge: Judge,
    scores: Vec<Vote>,
}
#[derive(Deserialize)]
struct Judge {
    model: String,
    agent: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vote {
    trial_key: String,
    score: f64,
}

#[derive(Deserialize)]
pub struct Audit {
    pub judges: Vec<Calibration>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Calibration {
    pub model: String,
    pub invalid_rate: Option<f64>,
    pub invalid: usize,
    pub requests: usize,
    pub display_name: String,
    pub mean_score: Option<f64>,
    pub leniency_delta: Option<f64>,
    pub mean_peer_mae: Option<f64>,
}

pub struct Column {
    pub model: Option<String>,
    pub name: String,
    pub checks: String,
    pub time: String,
    costs: Option<Costs>,
}
pub struct Results {
    pub columns: Vec<Column>,
    pub means: Vec<Option<f64>>,
    pub cells: Vec<Vec<Option<f64>>>,
    pub selected: Option<String>,
    pub available: Vec<String>,
    pub unavailable: bool,
}

pub fn short<'a>(eval: &str, id: &'a str) -> &'a str {
    id.strip_prefix(eval)
        .and_then(|rest| rest.strip_prefix('-'))
        .unwrap_or(id)
}

impl Report {
    fn results(self, run: &Run, selected: Option<String>, unavailable: bool) -> Results {
        let variants: Vec<_> = run
            .variants
            .iter()
            .map(|id| self.variants.iter().find(|v| &v.variant == id))
            .collect();
        let mut columns: Vec<_> = run
            .variants
            .iter()
            .zip(&variants)
            .map(|(id, v)| Column {
                model: v.and_then(|v| v.display_name.clone()),
                costs: None,
                name: short(&run.eval, id).to_string(),
                checks: v
                    .filter(|v| v.checks > 0)
                    .map_or_else(|| "—".into(), |v| format!("{}/{}", v.passed, v.checks)),
                time: v
                    .and_then(|v| v.wall_ms.as_ref())
                    .map_or_else(|| "—".into(), |s| format!("{:.1}s", s.mean / 1000.)),
            })
            .collect();

        // The report already filters to the requested roster. Grade.panel only records
        // where a vote originated; a judge can belong to several panels.
        let mut draws = HashMap::new();
        for grade in &self.grades {
            for vote in &grade.scores {
                let key = (&vote.trial_key, &grade.judge.model, &grade.judge.agent);
                let entry = draws.entry(key).or_insert((0., 0u32));
                entry.0 += vote.score;
                entry.1 += 1;
            }
        }
        let mut votes = HashMap::new();
        let mut totals = HashMap::new();
        for ((trial, _, _), (sum, n)) in draws {
            let mut ids = trial.split("__");
            if let (Some(case), Some(variant)) = (ids.next(), ids.next()) {
                let score = sum / f64::from(n);
                for entry in [
                    votes.entry((case, variant)).or_insert((0., 0u32)),
                    totals.entry(variant).or_insert((0., 0u32)),
                ] {
                    entry.0 += score;
                    entry.1 += 1;
                }
            }
        }
        let mean = |(sum, n): &(f64, u32)| sum / f64::from(*n);
        let cells = run
            .cases
            .iter()
            .map(|case| {
                run.variants
                    .iter()
                    .map(|v| votes.get(&(case.as_str(), v.as_str())).map(mean))
                    .collect()
            })
            .collect();
        let means = run
            .variants
            .iter()
            .map(|v| totals.get(v.as_str()).map(mean))
            .collect();
        for v in self.variants {
            if let Some(i) = run.variants.iter().position(|id| id == &v.variant) {
                columns[i].costs = v.costs;
            }
        }
        Results {
            columns,
            means,
            cells,
            selected,
            available: self.available_panels,
            unavailable,
        }
    }
}

pub(super) async fn get<T: DeserializeOwned>(url: &str) -> Result<T, String> {
    let network = || "Cannot reach the eval server.".to_owned();
    let request = web_sys::window().ok_or_else(network)?.fetch_with_str(url);
    let response = JsFuture::from(request)
        .await
        .map_err(|_| network())?
        .dyn_into::<web_sys::Response>()
        .map_err(|_| network())?;
    if !response.ok() {
        return Err(format!("Request failed (HTTP {}).", response.status()));
    }
    let body = JsFuture::from(response.text().map_err(|_| network())?)
        .await
        .map_err(|_| network())?
        .as_string()
        .ok_or_else(network)?;
    serde_json::from_str(&body).map_err(|_| "Unexpected evaluation data.".to_owned())
}

#[derive(Deserialize)]
pub struct Summary {
    pub decisions: Vec<crate::models::Verdict>,
    #[serde(rename = "referenceStatus")]
    pub reference_status: Option<String>,
    pub confidence: Confidence,
    pub leaning: Option<String>,
    #[serde(skip)]
    pub detail: Option<Answer>,
    pub id: String,
    pub area: String,
    pub title: String,
    pub status: String,
    pub headline: String,
    pub gaps: GapSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapSummary {
    pub count: usize,
    pub est_usd: Option<f64>,
    pub billing: String,
}

#[derive(Deserialize)]
pub struct Question {
    pub id: String,
    pub title: String,
    pub decision: String,
    pub selector: Selector,
    pub compare: Compare,
}

#[derive(Deserialize)]
pub struct Selector {
    pub eval: String,
    pub panel: Panels,
}
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Panels {
    Single(String),
    Multiple(Vec<String>),
}
impl Panels {
    pub fn first(&self) -> Option<&str> {
        match self {
            Panels::Single(id) => Some(id),
            Panels::Multiple(ids) => ids.first().map(String::as_str),
        }
    }
}
#[derive(Deserialize)]
pub struct Compare {
    pub by: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Confidence {
    pub value: f64,
    pub limited_by: Limit,
    #[serde(default)]
    pub history: Vec<Point>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    pub criterion_id: String,
    pub factor: String,
}
#[derive(Deserialize)]
pub struct Point {
    pub confidence: f64,
}
#[derive(Deserialize)]
pub struct Rating {
    pub value: f64,
    pub reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Increment {
    pub cells: usize,
    pub est_usd: Option<f64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub model: String,
    pub display_name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub evidence: Vec<crate::questions::Evidence>,
    pub paired: Vec<crate::models::Paired>,
    pub role: String,
    pub decisions: Vec<crate::models::Verdict>,
    #[serde(rename = "referenceStatus")]
    pub reference_status: Option<String>,
    pub confidence: Confidence,
    pub leaning: Option<String>,
    pub next_increment: Option<Increment>,
    pub question: Question,
    pub status: String,
    pub headline: String,
    pub conclusion: Option<String>,
    pub criteria: Vec<Criterion>,
    pub arms: Vec<Arm>,
    pub gaps: Vec<Gap>,
    pub runs: Vec<String>,
}
#[derive(Deserialize)]
pub struct Criterion {
    pub id: String,
    pub confidence: Option<Rating>,
    pub leaning: Option<String>,
    pub text: String,
    pub result: String,
    pub detail: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Arm {
    pub key: String,
    pub display_name: String,
    pub models: Vec<Model>,
    pub n: usize,
    pub score: Option<f64>,
    pub defect_recall: Option<f64>,
    pub false_alarms_per_clean: Option<f64>,
    pub cost_per_trial: Option<f64>,
    pub judge_cost_per_trial: Option<f64>,
    pub billing: String,
    pub judge_billing: String,
    pub partial: bool,
    pub judge_partial: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gap {
    pub text: String,
    pub est_usd: Option<f64>,
    pub billing: String,
}

pub enum Page {
    Room(crate::room::Room),
    Session(String, crate::session::Detail),
    Home(Vec<Summary>),
    Question(Answer),
    Evidence(Answer, String, crate::evals::Definition),
    Evals(Vec<crate::evals::Definition>),
    Eval(crate::evals::Definition),
    Run(Run, Results),
    Models(crate::models::Index, Option<Audit>),
    Profile(crate::models::Profile, Option<Audit>),
}

async fn answer(id: &str) -> Result<Answer, String> {
    let id_path = js_sys::encode_uri_component(id);
    get(&format!("./api/questions/{id_path}")).await
}

async fn judge_audit(role: &str) -> Result<Option<Audit>, String> {
    if role == "judge" {
        Ok(Some(get("./api/audit").await?))
    } else {
        Ok(None)
    }
}
pub async fn load(route: &str, panel: &str) -> Result<Page, String> {
    match route.split_once('/') {
        Some(("job", _)) => get("./api/room").await.map(Page::Room),
        Some(("session", tail)) => {
            let (job, sid) = tail.split_once('/').ok_or("Unknown session")?;
            let detail = get(&format!(
                "./api/jobs/{}/sessions/{}",
                js_sys::encode_uri_component(job),
                js_sys::encode_uri_component(sid)
            ))
            .await?;
            Ok(Page::Session(job.into(), detail))
        }
        Some(("model", tail)) => {
            let (role, id) = tail.split_once('/').ok_or("Unknown profile")?;
            if !matches!(role, "reviewer" | "judge")
                || id.is_empty()
                || id.contains('/')
                || matches!(id, "." | "..")
            {
                return Err("Unknown profile".into());
            }
            let profile = get(&format!("./api/models/{id}?role={role}")).await?;
            Ok(Page::Profile(profile, judge_audit(role).await?))
        }
        Some(("eval" | "case", tail)) => {
            let id = tail.split('/').next().unwrap_or_default();
            let case = route.starts_with("case/");
            crate::evals::load(
                id,
                case || tail.ends_with("/history"),
                case || !tail.contains('/') || tail.ends_with("/cases"),
            )
            .await
            .map(Page::Eval)
        }
        Some(("evidence", path)) => {
            let (id, case) = path.split_once('/').ok_or("Unknown case")?;
            let answer = answer(id).await?;
            let definition = get(&format!(
                "./api/evals/{}",
                js_sys::encode_uri_component(&answer.question.selector.eval)
            ))
            .await?;
            Ok(Page::Evidence(answer, case.into(), definition))
        }
        Some(("question", id)) => answer(id).await.map(Page::Question),
        Some(("run", id)) => {
            let runs: Vec<Run> = get("./api/runs").await?;
            let run = runs
                .into_iter()
                .find(|r| r.run_id == id)
                .ok_or("Run no longer available.")?;
            let id = js_sys::encode_uri_component(id);
            let defs: Vec<crate::evals::Summary> = get("./api/evals").await?;
            let default = defs
                .iter()
                .find(|d| d.id == run.eval)
                .and_then(|d| d.default_judge_panel.as_deref());
            let requested = match panel {
                "" => default,
                "all" => None,
                p => Some(p),
            };
            let selected = requested.filter(|p| run.panels.iter().any(|id| id == p));
            let query = selected.map_or_else(String::new, |p| {
                format!("?panel={}", js_sys::encode_uri_component(p))
            });
            let report: Report = get(&format!("./api/runs/{id}{query}")).await?;
            let results = report.results(&run, selected.map(str::to_owned), requested != selected);
            Ok(Page::Run(run, results))
        }
        _ => match route {
            "room" => get("./api/room").await.map(Page::Room),
            "evals" => crate::evals::index().await.map(Page::Evals),
            "models" | "models/judge" | "judges" => {
                let role = if route == "models" {
                    "reviewer"
                } else {
                    "judge"
                };
                let index = get(&format!("./api/models?role={role}")).await?;
                Ok(Page::Models(index, judge_audit(role).await?))
            }
            _ => {
                let mut items: Vec<Summary> = get("./api/questions").await?;
                // Summary headlines can contain model keys without their display names.
                for item in &mut items {
                    if item.status == "insufficient" && item.decisions.is_empty() {
                        item.detail = answer(&item.id).await.ok();
                    }
                }
                Ok(Page::Home(items))
            }
        },
    }
}
