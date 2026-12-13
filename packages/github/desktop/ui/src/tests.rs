use super::*;
use serde_json::json;

const PR: &str = "https://github.com/example/lib/pull/17";

#[test]
fn pagination_deduplicates_by_repository_and_rejects_checks_from_an_older_head() {
    let mut p = Github::default();
    let mut other = row();
    other["repo"] = json!("other/lib");
    other["url"] = json!("https://github.com/other/lib/pull/17");
    p.receive(
        0,
        Read::Queue,
        false,
        false,
        Ok(ok(json!({"rows":[row()],"next":"cursor"}))),
    );
    p.receive(
        0,
        Read::Queue,
        true,
        false,
        Ok(ok(json!({"rows":[row(),other]}))),
    );
    assert_eq!(p.desk.rows().len(), 2);
    p.select(PR.into(), false);
    let mut old = ok(json!({"row":row(),"contexts":[{"id":"1","name":"Linux","state":"SUCCESS"}]}));
    old["asOf"] = json!("2026-01-01T00:02:00Z");
    old["value"]["row"]["sha"] = json!("previous");
    p.receive(p.generation, Read::Detail(PR.into()), false, false, Ok(old));
    assert!(p.desk.detail.is_none());
    assert!(p.desk.problem.is_some());
    assert_eq!(p.desk.rows()[0].sha, "head-a");
}

#[test]
fn sso_hidden_count_accumulates_only_for_the_current_list() {
    let mut p = Github::default();
    for (append, hidden, expected) in [(false, 3, 3), (true, 2, 5), (false, 0, 0)] {
        let mut value = json!({"rows":[], "next":"cursor"});
        if hidden > 0 {
            value["ssoHidden"] = json!(hidden);
        }
        p.receive(0, Read::Queue, append, false, Ok(ok(value)));
        let list = p.desk.list.as_ref().unwrap();
        assert_eq!(list.value.sso_hidden, expected);
        assert!(!list.partial());
    }
}

#[test]
fn matching_names_across_pages_keep_distinct_runs_but_skip_repeated_nodes() {
    let mut p = Github::default();
    p.select(PR.into(), false);
    let check = |id: &str| json!({"id":id, "name":"Test", "state":"SUCCESS"});
    for (append, contexts) in [
        (false, vec![check("linux")]),
        (true, vec![check("linux"), check("mac")]),
    ] {
        p.receive(
            p.generation,
            Read::Detail(PR.into()),
            append,
            false,
            Ok(ok(json!({"row":row(), "contexts":contexts}))),
        );
    }
    let checks = p.desk.detail.unwrap().value.contexts.unwrap();
    assert_eq!(checks.len(), 2);
    assert_ne!(checks[0].key(), checks[1].key());
}

#[test]
fn runs_must_belong_to_the_pull_repository_and_duration_uses_the_snapshot() {
    let mut check: Check = serde_json::from_value(json!({
        "id":"1","name":"Test","state":"IN_PROGRESS","startedAt":"2026-01-01T23:59:30Z",
        "url":"https://github.com/example/lib/actions/runs/42"
    }))
    .unwrap();
    assert!(check.run_url("example/lib").is_some());
    assert!(check.run_url("other/lib").is_none());
    let snapshot = "2026-01-02T00:00:33Z".parse().unwrap();
    assert_eq!(check.duration(snapshot), "1m 03s");
    check.state = "SUCCESS".into();
    check.url = Some("https://github.com/example/lib/actions/runs/42/../login".into());
    assert_eq!(check.duration(snapshot), "—");
    assert!(check.run_url("example/lib").is_none());
}

fn row() -> Value {
    json!({"repo":"example/lib", "url":PR, "number":17,"author":"you","state":"open",
        "title":"[APP-17] Repair missing events", "sha":"head-a","updatedAt":"2026-01-01T00:01:00Z",
        "checks":null,"review":"APPROVED"})
}

fn ok(value: Value) -> Value {
    json!({"status":"ok","viewer":{"login":"you","epoch":"first"},"asOf":"2026-01-01T00:03:00Z",
        "coverage":"complete","value":value})
}

#[test]
fn accepts_only_canonical_resource_links() {
    let page = page();
    assert!(page.accepts(PR));
    assert!(page.accepts("https://github.com/a-1/.github/pull/1"));
    for bad in [
        "https://github.com/example/lib/issues/17",
        "https://github.com@elsewhere.example/example/lib/pull/17",
        "https://github.com/example/../pull/17",
        "https://github.com/example%2Flib/pull/17",
        "https://github.com/example/lib/pull/017",
        "https://github.com/example/lib/pull/0",
        "https://github.com/example/lib/pull/17/files",
        "https://github.com/example/lib/pull/17?x",
        "https://github.com/example/lib/pull/2147483648",
        "http://github.com/example/lib/pull/17",
    ] {
        assert!(!page.accepts(bad), "{bad}");
    }
}

#[test]
fn link_requires_both_title_prefix_and_provider_origin() {
    let mut jira = Jira {
        key: "APP-17".into(),
        site: "https://example.org".into(),
        url: "https://example.org/browse/APP-17".into(),
    };
    assert_eq!(jira.split(" [APP-17] Fix λ"), Some((" [", "] Fix λ")));
    assert_eq!(jira.split("APP-17: Fix"), Some(("", ": Fix")));
    assert!(jira.split("[APP-17]").is_some());
    for title in ["APP-173", "Other APP-17", "APP-17/else", "[APP-17]extra"] {
        assert!(jira.split(title).is_none());
    }
    assert_eq!(
        jira.path(),
        "/issue?key=APP-17&site=https%3A%2F%2Fexample.org"
    );
    jira.url = "https://example.org/browse/APP-18".into();
    assert!(jira.split("APP-17").is_none());
    jira.site = "https://example.org@elsewhere.example".into();
    jira.url = format!("{}/browse/APP-17", jira.site);
    assert!(jira.split("APP-17").is_none());
}

#[test]
fn wide_selects_once_compact_waits_and_filters_bind_cursor() {
    for wide in [false, true] {
        let mut p = Github::default();
        p.wide.set(wide);
        p.receive(
            0,
            Read::Queue,
            false,
            false,
            Ok(ok(json!({"rows":[row()]}))),
        );
        assert_eq!(p.desk.selected.as_deref(), wide.then_some(PR));
        assert_eq!(p.pending.is_some(), wide);
        p.filter(Filters {
            state: 1,
            repo: "example/lib".into(),
            q: "#17".into(),
        });
        assert!(p.desk.rows().is_empty());
        assert_eq!(
            Read::Queue.path(&p.desk.filters, Some("abc"), false),
            "/pulls?state=open&repo=example%2Flib&q=%2317&page=abc"
        );
    }
}

#[test]
fn rapid_reselection_discards_old_replies_but_logout_always_wins() {
    let mut p = Github::default();
    p.receive(
        0,
        Read::Queue,
        false,
        false,
        Ok(ok(json!({"rows":[row()]}))),
    );
    p.select(PR.into(), true);
    let first = p.generation;
    p.select("https://github.com/example/lib/pull/18".into(), true);
    p.select(PR.into(), true);
    let detail = ok(json!({"row":row(),"contexts":[]}));
    p.receive(
        first,
        Read::Detail(PR.into()),
        false,
        false,
        Ok(detail.clone()),
    );
    assert!(p.desk.detail.is_none());
    p.receive(
        p.generation,
        Read::Detail(PR.into()),
        false,
        false,
        Ok(detail),
    );
    assert!(p.desk.detail.is_some());
    p.receive(
        first,
        Read::Queue,
        false,
        false,
        Ok(json!({"status":"blocked","reason":"auth"})),
    );
    assert!(p.viewer.is_none() && p.desk.list.is_none() && p.desk.detail.is_none());
    assert!(p.pending.is_none());
}

#[test]
fn direct_foreign_pull_and_failed_preview_do_not_modify_authored_work() {
    let mut p = Github::default();
    let mut other = row();
    other["author"] = json!("someone-else");
    p.desk.direct = true;
    p.select(PR.into(), false);
    p.receive(
        p.generation,
        Read::Detail(PR.into()),
        false,
        false,
        Ok(ok(json!({"row":other,"contexts":[]}))),
    );
    let jira = Jira {
        key: "APP-17".into(),
        site: "https://example.org".into(),
        url: "https://example.org/browse/APP-17".into(),
    };
    p.receive(p.generation,Read::Preview(jira),false,false,Ok(json!({"key":"APP-18","url":"https://example.org/browse/APP-18","title":"Wrong issue","asOf":"2026-01-01T00:03:00Z"})));
    assert!(matches!(p.desk.preview, Preview::Failed));
    assert!(p.desk.list.is_none() && p.desk.detail.is_some());
}

#[test]
fn partial_and_transient_replies_preserve_only_the_right_head_and_account() {
    let mut p = Github::default();
    p.select(PR.into(), false);
    let mut detail = ok(
        json!({"row":row(),"contexts":[{"id":"1","name":"Windows","state":"FAILURE","required":true}]}),
    );
    detail["status"] = json!("partial");
    detail["unavailable"] = json!(["checks"]);
    let request = Read::Detail(PR.into());
    p.receive(
        p.generation,
        request.clone(),
        false,
        false,
        Ok(detail.clone()),
    );
    let original = p.desk.detail.as_ref().unwrap();
    assert!(original.missing("check"));
    assert_eq!(original.value.row.review(), "Approved");
    let check = &original.value.contexts.as_ref().unwrap()[0];
    assert_eq!(check.priority(), 0);
    p.desk.expanded = Some(check.key());
    p.receive(
        p.generation,
        request.clone(),
        false,
        true,
        Ok(json!({"status":"blocked","reason":"offline"})),
    );
    assert!(p.desk.detail.is_some() && p.desk.problem.is_some());
    detail["value"]["row"]["sha"] = json!("new-head");
    p.receive(
        p.generation,
        request.clone(),
        false,
        true,
        Ok(detail.clone()),
    );
    assert!(p.desk.expanded.is_none());
    detail["viewer"]["epoch"] = json!("second");
    p.receive(p.generation, request, false, true, Ok(detail));
    assert!(p.desk.detail.is_none() && p.viewer.is_none());
}
