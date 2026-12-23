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
    #[serde(default)]
    questions: Option<Vec<crate::review::Contribution>>,
    simulation: Option<crate::review::Simulation>,
    #[serde(default)]
    builds: bool,
    trials: Vec<crate::review::Trial>,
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
    #[serde(default)]
    model: String,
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
    pub valid: usize,
    pub development: crate::audits::Development,
    pub tendencies: crate::audits::Tendencies,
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
    pub model_id: String,
    pub model: Option<String>,
    pub name: String,
    pub checks: String,
    pub time: String,
    costs: Option<Costs>,
}
pub struct Results {
    pub questions: Option<Vec<crate::review::Contribution>>,
    pub simulation: Option<crate::review::Simulation>,
    pub trials: Vec<crate::review::Trial>,
    pub builds: bool,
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
                model_id: run.model_id(id).to_owned(),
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
                questions: self.questions,
                simulation: self.simulation,
                trials: self.trials,
                builds: self.builds,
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
    let network = || "Cannot reach the Office Evals server.".to_owned();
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
    pub role: Role,
    pub confidence: Confidence,
    pub verdict: crate::questions::Verdict,
    pub id: String,
    pub area: String,
    pub title: String,
    pub headline: String,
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
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    #[serde(default)]
    pub model: String,
    pub display_name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriorRule {
    pub version: usize,
    pub at: String,
    pub rule: String,
    pub status: String,
    pub criteria: Vec<PriorCriterion>,
}
#[derive(Deserialize)]
pub struct PriorCriterion {
    pub text: String,
    pub result: String,
    pub detail: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    #[serde(default)]
    pub version_notes: crate::builds::Rows<crate::builds::Soft<String>>,
    #[serde(default)]
    pub cost_notes: crate::builds::Rows<crate::builds::Soft<String>>,
    #[serde(default)]
    pub older_versions: crate::builds::Rows<serde::de::IgnoredAny>,
    pub builds: Option<crate::builds::Soft<crate::builds::Builds>>,
    pub assessments: Option<crate::quality::Assessments>,
    pub explanation: Option<crate::quality::Explanation>,
    pub rule_history: Vec<PriorRule>,
    pub quality: Option<crate::quality::Quality>,
    pub evidence: Vec<crate::questions::Evidence>,
    pub by_judge: Option<Vec<crate::quality::Scorer>>,
    pub comparisons: Vec<crate::questions::Comparison>,
    pub confidence: Confidence,
    pub verdict: crate::questions::Verdict,
    pub missing: Option<String>,
    pub question: Question,
    pub headline: String,
    pub criteria: Vec<Criterion>,
    pub targets: crate::questions::Targets,
    pub paired_grades: Option<usize>,
    pub arms: Vec<Arm>,
    pub runs: Vec<String>,
}
#[derive(Deserialize)]
pub struct Criterion {
    pub target: Option<crate::questions::Target>,
    pub result: String,
    pub text: String,
    pub detail: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Arm {
    pub score: Option<f64>,
    pub display_name: String,
    pub measure_rows: Option<Vec<crate::quality::Measure>>,
    pub models: Vec<Model>,
    pub cost_per_trial: Option<f64>,
    pub wall_ms_per_trial: Option<f64>,
    pub billing: Billing,
    pub partial: bool,
}

pub enum Page {
    Audits(crate::audits::Index),
    AuditReport(crate::audits::Report),
    Changes(Vec<crate::audits::Day>),
    Baseline(Option<crate::audits::Baseline>),
    Room(crate::room::Room),
    Session(String, crate::session::Detail),
    Home(Vec<Summary>),
    Question(Answer),
    JudgeAudit(Audit),
    Report(Answer, String),
    Matchup(Answer, String),
    Evidence(Answer, String, crate::evals::Definition),
    Evals(Vec<crate::evals::Summary>),
    Machine(crate::machine::Machine),
    Eval(crate::evals::Definition),
    Run(Run, Results),
    Review(crate::review::Review),
    Builds(Answer, String),
    Build(crate::builds::Build),
    Patch(crate::builds::Patch),
    Lens(Answer, String),
    Picks(Answer),
    Problems(Answer),
    Problem(crate::builds::Build, String, String),
    Models(crate::models::Index, Option<Audit>, Vec<Summary>),
    Profile(crate::models::Profile, Option<Audit>),
}

async fn answer(id: &str) -> Result<Answer, String> {
    let id_path = js_sys::encode_uri_component(id);
    get(&format!("./api/questions/{id_path}")).await
}

/// The question a page is about. Judges score a build separately for each question.
pub fn question(route: &str) -> Option<&str> {
    let (path, query) = route.split_once('?').unwrap_or((route, ""));
    let id = query.strip_prefix("question=").or_else(|| {
        let (page, rest) = path.split_once('/')?;
        matches!(
            page,
            "question"
                | "builds"
                | "lens"
                | "picks"
                | "problems"
                | "evidence"
                | "report"
                | "matchup"
        )
        .then(|| rest.split('/').next())?
    })?;
    (!id.is_empty()).then_some(id)
}
async fn build(
    run: &str,
    key: &str,
    question: Option<&str>,
) -> Result<crate::builds::Build, String> {
    let url = format!(
        "./api/runs/{}/builds/{}",
        js_sys::encode_uri_component(run),
        js_sys::encode_uri_component(key)
    );
    match question {
        Some(id) => {
            let id = js_sys::encode_uri_component(id);
            get(&format!("{url}?question={id}")).await
        }
        None => get(&url).await,
    }
}
fn decode(text: &str) -> Result<String, String> {
    js_sys::decode_uri_component(text)
        .map(String::from)
        .map_err(|_| "Unknown file".into())
}

async fn judge_audit(role: &str) -> Result<Option<Audit>, String> {
    if role == "judge" {
        Ok(Some(get("./api/audit").await?))
    } else {
        Ok(None)
    }
}
pub async fn load(route: &str, panel: &str) -> Result<Page, String> {
    let asking = question(route);
    let route = route.split('?').next().unwrap_or_default();
    match route.split_once('/') {
        Some(("audit-report", id)) => get(&format!(
            "./api/audits/{}",
            js_sys::encode_uri_component(id)
        ))
        .await
        .map(Page::AuditReport),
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
        Some(("report", path)) => {
            let (id, section) = path.split_once('/').ok_or("Unknown report")?;
            Ok(Page::Report(answer(id).await?, section.into()))
        }
        Some(("matchup", path)) => {
            let (id, group) = path.split_once('/').ok_or("Unknown matchup")?;
            Ok(Page::Matchup(answer(id).await?, group.into()))
        }
        Some(("builds", path)) => {
            let (id, key) = path.split_once('/').ok_or("Unknown model")?;
            Ok(Page::Builds(answer(id).await?, key.into()))
        }
        Some(("build", path)) => {
            let (run, key) = path.split_once('/').ok_or("Unknown build")?;
            build(run, key, asking).await.map(Page::Build)
        }
        Some(("lens", path)) => {
            let (id, lens) = path.split_once('/').ok_or("Unknown lens")?;
            Ok(Page::Lens(answer(id).await?, decode(lens)?))
        }
        Some(("picks", id)) => answer(id).await.map(Page::Picks),
        Some(("problems", id)) => answer(id).await.map(Page::Problems),
        Some(("problem", path)) => {
            let parts: Vec<_> = path.split('/').collect();
            let [run, key, session, id] = parts[..] else {
                return Err("Unknown problem".into());
            };
            Ok(Page::Problem(
                build(run, key, asking).await?,
                decode(session)?,
                decode(id)?,
            ))
        }
        Some(("patch", path)) => {
            let mut parts = path.split('/');
            let [Some(run), Some(key), Some(file)] = [parts.next(), parts.next(), parts.next()]
            else {
                return Err("Unknown file".into());
            };
            let quote = parts.next().map(decode).transpose()?;
            let quote = quote.as_deref().filter(|q| !q.is_empty());
            let build = build(run, key, asking).await?;
            Ok(Page::Patch(crate::builds::Patch::new(
                build,
                &decode(file)?,
                quote,
            )))
        }
        Some(("question", id)) => answer(id).await.map(Page::Question),
        Some(("review", path)) => {
            let (run, key) = path.split_once('/').ok_or("Unknown review")?;
            get(&format!(
                "./api/runs/{}/trials/{}",
                js_sys::encode_uri_component(run),
                js_sys::encode_uri_component(key)
            ))
            .await
            .map(Page::Review)
        }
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
            "audits" => get("./api/audits").await.map(Page::Audits),
            "changes" => get("./api/changes").await.map(Page::Changes),
            "baseline" => get("./api/judge-baseline").await.map(Page::Baseline),
            "audit" => get("./api/audit").await.map(Page::JudgeAudit),
            "room" => get("./api/room").await.map(Page::Room),
            "evals" => get("./api/evals").await.map(Page::Evals),
            "models" | "models/judge" => {
                let role = if route == "models" {
                    "reviewer"
                } else {
                    "judge"
                };
                let index = get(&format!("./api/models?role={role}")).await?;
                let questions = if role == "judge" {
                    get("./api/questions").await?
                } else {
                    Vec::new()
                };
                Ok(Page::Models(index, judge_audit(role).await?, questions))
            }
            _ => get("./api/questions").await.map(Page::Home),
        },
    }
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
fn pages_about_a_question_name_it() {
    for (route, id) in [
        ("question/a", Some("a")),
        ("builds/a/sol-medium", Some("a")),
        ("lens/a/tests", Some("a")),
        ("build/r/t?question=a", Some("a")),
        ("patch/r/t/src%2Fa.ts/if%20(a%3Fb)?question=a", Some("a")),
        ("problem/r/t/s/1?question=a", Some("a")),
        ("build/r/t", None),
        ("build/r/t?question=", None),
        ("run/r?panel=p", None),
        ("job/a", None),
        ("questions", None),
        ("", None),
    ] {
        assert_eq!(question(route), id, "{route}");
    }
}
#[cfg(test)]
#[test]
fn report_uses_filtered_costs_and_planned_order_with_missing_scores() {
    use serde_json::json;
    let cost = json!({"usd":0.75,"billing":"api","partial":false});
    let other = json!({"usd":0.01,"billing":"api","partial":false});
    let report:Report=serde_json::from_value(json!({
        "summary":{"runId":"r","eval":"e","models":[
            {"variant":"a","model":"test/example-1#low","displayName":"Example 1 · low"},
            {"variant":"b","displayName":"Example 2 · low"}],
            "cost":cost,"cases":["one"],"variants":["a","b"],
            "completedTrials":1,"totalTrials":2,"totalCells":2,"coveredCells":1},
        "trials":[],"availablePanels":["p"],"selectedPanel":"p",
        "variants":[{"variant":"b","meanScore":7.25,"checks":0,"passed":0,
            "costs":{"subject":other,"judge":cost,"total":cost,"byPanel":[{"panel":"p","judge":other,"total":other}]}}],
        "cases":[{"caseId":"one","scores":[{"variant":"b","meanScore":7.5}]}]
    })).unwrap();
    let Page::Run(_, results) = report.page(false) else {
        panic!("expected run")
    };
    assert_eq!(results.columns[0].model.as_deref(), Some("Example 1 · low"));
    assert_eq!(results.columns[0].model_id, "test/example-1#low");
    assert_eq!(results.means, [None, Some(7.25)]);
    assert_eq!(results.cells[0], [None, Some(7.5)]);
    assert_eq!(results.columns[1].prices(), ["$0.01", "$0.75", "$0.75"]);
}

impl Run {
    pub fn setup_tag(&self, variant: &str) -> Option<crate::Tag> {
        self.models
            .iter()
            .find(|m| m.variant == variant)
            .map(|m| crate::Tag::display(&m.display_name, &m.model))
    }
    pub fn model_id(&self, variant: &str) -> &str {
        self.models
            .iter()
            .find(|m| m.variant == variant)
            .map_or("", |m| m.model.as_str())
    }
}
