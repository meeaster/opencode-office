use js_sys::futures::JsFuture;
use serde::{Deserialize, de::DeserializeOwned};
use wasm_bindgen::JsCast;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub total_cells: usize,
    pub covered_cells: usize,
    pub run_id: String,
    pub eval: String,
    models: Vec<Planned>,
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
    summary: Run,
    selected_panel: Option<String>,
    cases: Vec<CaseScores>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Variant {
    mean_score: Option<f64>,
    variant: String,
    checks: usize,
    passed: usize,
    wall_ms: Option<Stats>,
    costs: Option<Costs>,
}

#[derive(Deserialize)]
struct Cost {
    usd: Option<f64>,
    billing: Billing,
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
#[serde(rename_all = "camelCase")]
struct Costs {
    subject: Cost,
    judge: Cost,
    total: Cost,
}

impl Column {
    pub fn prices(&self) -> [String; 3] {
        let Some(costs) = &self.costs else {
            return std::array::from_fn(|_| "—".into());
        };

        [
            costs.subject.display(),
            costs.judge.display(),
            costs.total.display(),
        ]
    }

    pub fn billing(&self) -> Billing {
        self.costs
            .as_ref()
            .map_or(Billing::Unknown, |c| c.total.billing)
    }
}
#[derive(Deserialize)]
struct Stats {
    mean: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Planned {
    variant: String,
    display_name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaseScores {
    case_id: String,
    scores: Vec<Score>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Score {
    variant: String,
    mean_score: Option<f64>,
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
    fn page(self, unavailable: bool) -> Page {
        let run = &self.summary;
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
                model: run
                    .models
                    .iter()
                    .find(|m| &m.variant == id)
                    .map(|m| m.display_name.clone()),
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

        let means = variants
            .iter()
            .map(|v| v.and_then(|v| v.mean_score))
            .collect();
        let cells = run
            .cases
            .iter()
            .map(|case| {
                let row = self.cases.iter().find(|c| &c.case_id == case);
                run.variants
                    .iter()
                    .map(|id| row?.scores.iter().find(|v| &v.variant == id)?.mean_score)
                    .collect()
            })
            .collect();
        for v in self.variants {
            if let Some(i) = run.variants.iter().position(|id| id == &v.variant) {
                columns[i].costs = v.costs;
            }
        }
        Page::Run(
            self.summary,
            Results {
                columns,
                means,
                cells,
                selected: self.selected_panel,
                available: self.available_panels,
                unavailable,
            },
        )
    }
}

pub(super) async fn get<T: DeserializeOwned>(url: &str) -> Result<T, String> {
    request(url).await?.ok_or_else(|| "Not found.".to_owned())
}
async fn request<T: DeserializeOwned>(url: &str) -> Result<Option<T>, String> {
    let network = || "Cannot reach the eval server.".to_owned();
    let request = web_sys::window().ok_or_else(network)?.fetch_with_str(url);
    let response = JsFuture::from(request)
        .await
        .map_err(|_| network())?
        .dyn_into::<web_sys::Response>()
        .map_err(|_| network())?;
    if response.status() == 404 {
        return Ok(None);
    }
    if !response.ok() {
        return Err(format!("Request failed (HTTP {}).", response.status()));
    }
    let body = JsFuture::from(response.text().map_err(|_| network())?)
        .await
        .map_err(|_| network())?
        .as_string()
        .ok_or_else(network)?;
    serde_json::from_str(&body)
        .map(Some)
        .map_err(|_| "Unexpected evaluation data.".to_owned())
}

#[derive(Deserialize)]
pub struct Summary {
    pub decisions: Vec<crate::models::Verdict>,
    #[serde(rename = "referenceStatus")]
    pub reference_status: Option<Reference>,
    pub confidence: Confidence,
    pub leaning: Option<Leaning>,
    pub evidence: Counts,
    pub id: String,
    pub area: String,
    pub title: String,
    pub status: Status,
    pub headline: String,
    pub gaps: GapSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub runs: usize,
    pub trials: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapSummary {
    pub count: usize,
    pub est_usd: Option<f64>,
    pub billing: Billing,
}

#[derive(Deserialize)]
pub struct Question {
    #[serde(rename = "ruleVersion")]
    pub rule_version: usize,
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
    pub factor: Factor,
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
    pub quality: Option<crate::quality::Quality>,
    pub owner_decisions: Vec<crate::quality::Decision>,
    pub decision_history: Vec<crate::quality::Decision>,
    pub rule_history: Vec<crate::quality::Previous>,
    pub evidence: Vec<crate::questions::Evidence>,
    pub paired: Vec<crate::models::Paired>,
    pub role: Role,
    pub decisions: Vec<crate::models::Verdict>,
    #[serde(rename = "referenceStatus")]
    pub reference_status: Option<Reference>,
    pub confidence: Confidence,
    pub leaning: Option<Leaning>,
    pub next_increment: Option<Increment>,
    pub question: Question,
    pub status: Status,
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
    pub leaning: Option<Leaning>,
    pub text: String,
    pub result: Status,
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
    pub billing: Billing,
    pub judge_billing: Billing,
    pub partial: bool,
    pub judge_partial: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gap {
    pub text: String,
    pub est_usd: Option<f64>,
    pub billing: Billing,
}

pub enum Page {
    Room(crate::room::Room),
    Session(String, crate::session::Detail),
    Home(Vec<Summary>),
    Question(Answer),
    Evidence(Answer, String, crate::evals::Definition),
    Evals(Vec<crate::evals::Summary>),
    Machine(crate::machine::Machine),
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
        Some(("job", _)) => get("./api/machine").await.map(Page::Machine),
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
            get(&format!("./api/evals/{}", js_sys::encode_uri_component(id)))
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
            let url = format!("./api/runs/{}", js_sys::encode_uri_component(id));
            if matches!(panel, "" | "all") {
                return Ok(get::<Report>(&url).await?.page(false));
            }
            let filtered = format!("{url}?panel={}", js_sys::encode_uri_component(panel));
            match request::<Report>(&filtered).await? {
                Some(report) => Ok(report.page(false)),
                None => Ok(get::<Report>(&url).await?.page(true)),
            }
        }
        _ => match route {
            "room" => get("./api/room").await.map(Page::Room),
            "evals" => get("./api/evals").await.map(Page::Evals),
            "models" | "models/judge" => {
                let role = if route == "models" {
                    "reviewer"
                } else {
                    "judge"
                };
                let index = get(&format!("./api/models?role={role}")).await?;
                Ok(Page::Models(index, judge_audit(role).await?))
            }
            _ => get("./api/questions").await.map(Page::Home),
        },
    }
}
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Met,
    NotMet,
    Answered,
    Mixed,
    Insufficient,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Leaning {
    TowardMet,
    TowardNotMet,
    Mixed,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Factor {
    Stability,
    Coverage,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Reviewer,
    Judge,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Billing {
    Subscription,
    Api,
    Mixed,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Reference {
    Draft,
    Approved,
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
#[test]
fn report_uses_filtered_costs_and_planned_order_with_missing_scores() {
    use serde_json::json;
    let cost = json!({"usd":0.75,"billing":"api","partial":false});
    let other = json!({"usd":0.01,"billing":"api","partial":false});
    let report:Report=serde_json::from_value(json!({
        "summary":{"runId":"r","eval":"e","models":[
            {"variant":"a","displayName":"Example 1 · low"},
            {"variant":"b","displayName":"Example 2 · low"}],
            "cost":cost,"cases":["one"],"variants":["a","b"],
            "completedTrials":1,"totalTrials":2,"totalCells":2,"coveredCells":1},
        "availablePanels":["p"],"selectedPanel":"p",
        "variants":[{"variant":"b","meanScore":7.25,"checks":0,"passed":0,
            "costs":{"subject":other,"judge":cost,"total":cost,"byPanel":[{"panel":"p","judge":other,"total":other}]}}],
        "cases":[{"caseId":"one","scores":[{"variant":"b","meanScore":7.5}]}]
    })).unwrap();
    let Page::Run(_, results) = report.page(false) else {
        panic!("expected run")
    };
    assert_eq!(results.columns[0].model.as_deref(), Some("Example 1 · low"));
    assert_eq!(results.means, [None, Some(7.25)]);
    assert_eq!(results.cells[0], [None, Some(7.5)]);
    assert_eq!(results.columns[1].prices(), ["$0.01", "$0.75", "$0.75"]);
}
