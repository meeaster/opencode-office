use super::*;

#[derive(Default, Debug, PartialEq)]
struct Changes {
    snapshot: bool,
    directory: BTreeSet<String>,
    documents: bool,
    files: Vec<String>,
}

fn run_id(file: &str) -> Option<&str> {
    file.strip_suffix(".json")?.split_once('_').map(|(_, id)| id)
}

impl Workflows {
    pub(super) fn rail_visible(&self) -> bool {
        !self.id.is_empty() && self.run.is_none() && !self.compact.get()
    }

    fn changes(&self, keys: &BTreeSet<String>) -> Changes {
        let mut changes = Changes::default();
        for key in keys {
            let (id, part) = key.split_once('/').unwrap_or((key, ""));
            if part != "documents" {
                changes.directory.insert(id.to_owned());
            }
            if self.id != id {
                continue;
            }
            match part {
                "" | "runs" => changes.snapshot = true,
                "documents" => changes.documents = self.run.is_none(),
                _ => {
                    if let Some(file) = part.strip_prefix("runs/") {
                        match &self.run {
                            Some(run) if run_id(file) == Some(run) => changes.files.push(file.to_owned()),
                            None => changes.files.push(file.to_owned()),
                            _ => {}
                        }
                    }
                }
            }
        }
        changes
    }

    pub(super) fn apply_changes(&mut self, keys: &BTreeSet<String>, api: &mut Api) {
        if keys.is_empty() || self.deferred {
            self.refresh(api);
            return;
        }
        let mut changes = self.changes(keys);
        let current = changes.snapshot || changes.documents || !changes.files.is_empty();
        let catalog = self.id.is_empty() && !changes.directory.is_empty();
        if (current || catalog) && (self.data.is_null() || self.error.is_some()) {
            self.refresh(api);
            return;
        }
        if !self.id.is_empty() && !self.rail_visible() {
            self.rail_dirty |= !changes.directory.is_empty();
        } else {
            if !changes.files.is_empty() && !changes.snapshot {
                changes.directory.remove(&self.id);
            }
            if !changes.directory.is_empty() {
                self.reload_directory(api, changes.directory);
            }
        }
        if changes.snapshot {
            self.load(api, None);
        } else if self.run.is_some() {
            if let Some(file) = changes.files.first() {
                self.load(api, Some(file));
            }
        } else if changes.documents || !changes.files.is_empty() {
            let path = self.path();
            let mut params: Vec<_> = changes.files.iter().map(|file| format!("file={file}")).collect();
            if changes.documents {
                params.push("documents".to_owned());
            }
            api.get::<Self>(format!("{path}?{}", params.join("&")), move |s, reply, _| {
                if s.deferred || path != s.path() {
                    return;
                }
                match reply {
                    Ok(mut data) => {
                        if changes.documents {
                            for key in ["name", "description", "approval", "readme", "journal", "config"] {
                                s.data[key] = data[key].take();
                            }
                        }
                        if !changes.files.is_empty() {
                            s.merge_history(&changes.files, &mut data);
                        }
                        s.update_heading();
                    }
                    Err(error) => s.error = Some(error),
                }
            });
        }
    }

    fn merge_history(&mut self, files: &[String], data: &mut Value) {
        let Some(runs) = self.data["runs"].as_array_mut() else { return };
        let ids: BTreeSet<_> = files.iter().filter_map(|file| run_id(file)).collect();
        runs.retain(|row| !ids.contains(field(row, "runId")));
        if let Some(updated) = data["runs"].as_array_mut() {
            for run in updated.drain(..) {
                fn key(v: &Value) -> (&str, &str) {
                    (field(v, "startedAt"), field(v, "runId"))
                }
                let pos = runs.partition_point(|other| key(other) > key(&run));
                runs.insert(pos, run);
            }
        }
    }

    pub(super) fn update_heading(&mut self) {
        self.workflow_name = field(&self.data, "name").to_owned();
        if let Some(item) = self.directory["workflows"]
            .as_array_mut()
            .and_then(|items| items.iter_mut().find(|w| w["id"] == self.id))
        {
            for key in ["name", "description", "approval"] {
                item[key] = self.data[key].clone();
            }
            item["latest"] = self.data["runs"][0].clone();
        }
    }

    pub(super) fn reload_directory(&mut self, api: &mut Api, ids: BTreeSet<String>) {
        self.rail_dirty = false;
        let params: Vec<_> = ids.iter().map(|id| format!("id={id}")).collect();
        api.get::<Self>(format!("/?{}", params.join("&")), move |s, reply, _| {
            let target = if s.id.is_empty() { &mut s.data } else { &mut s.directory };
            match reply {
                Ok(mut data) => {
                    if ids.is_empty() {
                        *target = data;
                    } else if let Some(items) = target["workflows"].as_array_mut() {
                        items.retain(|v| !ids.contains(field(v, "id")));
                        if let Some(updated) = data["workflows"].as_array_mut() {
                            items.append(updated);
                            items.sort_by(|a, b| field(a, "id").cmp(field(b, "id")));
                        }
                    }
                }
                Err(error) => s.error = Some(error),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn open_run_ignores_other_runs_documents_and_workflows() {
        let page = Workflows { id: "release".into(), run: Some("a_1".into()), ..Default::default() };
        let mut keys = BTreeSet::from([
            "other/runs/time_a_1.json".into(),
            "release/documents".into(),
            "release/runs/time_a_2.json".into(),
        ]);
        let changes = page.changes(&keys);
        assert!(!changes.snapshot && !changes.documents && changes.files.is_empty());
        assert!(!page.rail_visible());
        keys.insert("release/runs/time_a_1.json".into());
        assert_eq!(page.changes(&keys).files, ["time_a_1.json"]);
        keys.insert("release/runs".into());
        assert!(page.changes(&keys).snapshot);
    }

    #[test]
    fn history_merges_updates_additions_and_deletions_without_navigating() {
        let mut page = Workflows {
            id: "release".into(),
            data: json!({"runs":[
                {"runId":"old","startedAt":"2"},
                {"runId":"keep","startedAt":"1"},
                {"runId":"deleted","startedAt":"0"}
            ]}),
            offset: PAGE_SIZE,
            selected: Some("old".into()),
            tab: "Journal",
            ..Default::default()
        };
        let keys = BTreeSet::from([
            "release/documents".into(),
            "release/runs/time_deleted.json".into(),
            "release/runs/time_old.json".into(),
            "release/runs/time_added.json".into(),
        ]);
        let changes = page.changes(&keys);
        assert!(!changes.snapshot && changes.documents);
        page.merge_history(
            &changes.files,
            &mut json!({"runs":[
                {"runId":"old","startedAt":"2","status":"completed"},
                {"runId":"added","startedAt":"3"}
            ]}),
        );
        assert_eq!(
            page.data["runs"],
            json!([
                {"runId":"added","startedAt":"3"},
                {"runId":"old","startedAt":"2","status":"completed"},
                {"runId":"keep","startedAt":"1"}
            ])
        );
        assert_eq!(page.offset, PAGE_SIZE);
        assert_eq!(page.selected.as_deref(), Some("old"));
        assert_eq!(page.tab, "Journal");
    }
}
