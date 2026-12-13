use super::*;
use serde_json::json;

fn summary(id: &str) -> Value {
    json!({"sessionID":id,"estimate":{"total":24,"owners":[],"lifecycle":[]},"measurements":{"available":false}})
}

#[test]
fn a_late_reply_cannot_replace_the_session_even_after_switching_back() {
    let mut c = Context::default();
    c.accept(
        0,
        Request::Sessions,
        Ok(json!({"sessions":[{"id":"ses_a"},{"id":"ses_b"}]})),
    );
    assert_eq!(c.pending(), Some(Request::Summary));
    c.select("ses_b".into());
    c.select("ses_a".into());
    c.accept(0, Request::Summary, Ok(summary("ses_a")));
    c.accept(1, Request::Summary, Err("HTTP 404: missing".into()));
    assert!(c.error.is_none() && c.summary.is_null());
    c.accept(c.revision, Request::Summary, Ok(summary("ses_a")));
    assert_eq!(c.pending(), None);
    assert_eq!(c.summary["sessionID"], "ses_a");
}

#[test]
fn a_missing_selection_never_silently_opens_another_session() {
    let mut c = Context {
        session: "ses_gone".into(),
        ..Context::default()
    };
    c.reset();
    c.accept(
        c.revision,
        Request::Sessions,
        Ok(json!({"sessions":[{"id":"ses_other"}]})),
    );
    assert!(c.picker && c.error.is_some());
    assert_eq!(c.pending(), None);
}

#[test]
fn inspection_is_scoped_to_one_occurrence_and_rejects_changed_evidence() {
    let mut c = Context {
        sessions: json!([{"id":"ses_a"}]),
        session: "ses_a".into(),
        summary: summary("ses_a"),
        ..Context::default()
    };
    assert_eq!(c.pending(), None);
    c.inspector = Some(Inspector::new(
        "ctx:inspect".into(),
        Some(("guide".into(), "local".into())),
    ));
    let item = json!({"id":"s1","owner":"guide","scope":"local","section":"system","text":"available"});
    c.accept(
        0,
        Request::Index,
        Ok(json!({"sessionID":"ses_a","system":[
        {"id":"s0","owner":"guide","scope":"global","section":"system","text":"available"},item],
        "tools":[],"firstTurn":{"state":"empty","contributions":[]}})),
    );
    assert_eq!(c.pending(), Some(Request::Text("s1".into())));
    let mut changed = item;
    changed["owner"] = json!("another");
    c.accept(
        0,
        Request::Text("s1".into()),
        Ok(json!({
            "sessionID": "ses_a",
            "contribution": changed,
            "availability": "available",
            "text": "discard me"
        })),
    );
    assert!(c.error.is_some());
    assert!(c.inspector.as_ref().unwrap().body.is_none());
    assert_eq!(c.pending(), None);
}

#[test]
fn unavailable_and_empty_parts_do_not_trigger_detail_requests() {
    for state in ["empty", "unavailable"] {
        let mut i = Inspector::new("ctx:inspect".into(), None);
        assert!(i.load(json!({"system":[{"id":"s0","section":"system","text":state}],"tools":[]})));
        assert!(i.pending().is_none());
    }
}
