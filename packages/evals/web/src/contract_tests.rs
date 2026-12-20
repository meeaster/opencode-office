use crate::{api, jobs, quality, session};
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
fn new_status_is_distinct_from_insufficient_evidence() {
    let summaries: Vec<api::Summary> = from_value(json!([{
        "id":"trial","area":"testing","title":"Example","headline":"Result","status":"new_status",
        "evidence":{"runs":0,"trials":0},"decisions":[],"leaning":"later","gaps":{"count":0,"billing":"sponsored"},
        "confidence":{"value":0,"limitedBy":{"criterionId":"one","factor":"other"}}
    }]))
    .unwrap();
    assert_eq!(summaries[0].status, api::Status::Unknown);
    assert_eq!(summaries[0].gaps.billing, api::Billing::Unknown);
}

#[test]
fn preference_and_owner_choice_are_independent() {
    let side = json!({"share":0.5,"interval95":[0.1,0.9],"differences":{"meaningful":1,"critical":0},"seriousFalseAlarms":0});
    let _: quality::Quality = from_value(json!({"winner":null,"groups":[{
        "id":"group","armKey":"x","againstKey":"y","arm":side,"against":side,"none":0,"total":2,
        "rating":{"result":"insufficient","confidence":{"value":12}},
        "pairs":[{"caseId":"case","left":"x1","right":"y1","complete":false,"votes":[{
            "judge":{"model":"provider/model#high"},"unblind":{"A":"y1","B":"x1"},
            "preferred":"arm","whatsDifferent":"One finding","reasons":"Supported"
        }]}]
    }]}))
    .unwrap();
    let _: quality::Decision = from_value(json!({"version":2,"group":"overall",
        "ownerDecision":{"setting":"work","choice":"y","at":"2026-01-01T00:00:00Z","note":"Lower cost"}
    })).unwrap();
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
