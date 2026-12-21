use crate::{api, jobs, session};
use serde_json::{from_value, json};

#[test]
fn unknown_job_and_phase_do_not_hide_other_jobs() {
    let progress = json!({"planned":0,"done":0,"running":[]});
    let mut job = json!({
        "jobId":"example", "state":"future", "phase":"waiting", "reason":"worker_lost",
        "startedAt":0,"heartbeatAt":1,"elapsedS":1,"overrun":false,"basis":[],
        "backoffs":[],"sessions":[],"questions":[],"runIds":[],"cells":progress,"votes":progress,
        "limits":{"byKind":{"review":{"configured":4,"current":2,"running":3},
        "judge":{"configured":16,"current":16,"running":0}},"byProvider":{}}
    });
    let recent = job.clone();
    job["state"] = json!("running");
    job["phase"] = json!("grading");
    let jobs: jobs::Jobs = from_value(json!({"running":[job],"recent":[recent]})).unwrap();
    assert!(jobs.ticking());
}
#[test]
fn report_state_is_supplied_by_the_server() {
    let summary: api::Summary = from_value(json!({
        "id":"trial","area":"testing","title":"Example","headline":"Result","role":"reviewer",
        "verdict":{"status":"Too early","lean":"Leaning high","result":"insufficient"},"confidence":{"value":19}
    }))
    .unwrap();
    assert_eq!(summary.verdict.lean.as_deref(), Some("Leaning high"));
}

#[test]
fn session_status_can_evolve_without_losing_metrics() {
    let _: session::Detail = from_value(json!({
        "sessionId":"one","role":"judge","case":"case","serverId":"shared","wallMs":2300,
        "status":"future","steps":0,"context":{},"subagents":{"total":0},"children":[],
        "tools":[{"status":"future","error":false}],
        "metrics":{"tokens":{"input":1,"output":1,"reasoning":0,"cacheRead":0,"cacheWrite":0},
        "toolCalls":0,"estimatedCost":0,"reportedCost":0,"partial":false}
    }))
    .unwrap();
}
