use super::*;

fn pid(v: &Value) -> String {
    v["pid"]
        .as_u64()
        .map_or_else(|| field(v, "error").into(), |n| format!("PID {n}"))
}
impl OpenCode {
    pub(super) fn session_row(ui: &Ui, item: &Value) -> El {
        let k = ui.kit;
        let id = field(item, "id");
        let name = field(item, "title");
        let directory = field(item, "directory");
        record(
            ui,
            id,
            format!("{name}, {directory}, running"),
            Detail::Session(id.into()),
        )
        .child(
            col()
                .grow(1.)
                .shrink()
                .gap(4.)
                .child(strong(k, name))
                .child(note(k, directory)),
        )
    }
    fn diagnosis(&self) -> String {
        let d = &self.data;
        match field(d, "state") {
            "verified" => "Server responding".into(),
            "registration" => "Registered process does not match the managed service".into(),
            "mismatch" => "A different process answered".into(),
            "changed" => "Process changed during the check".into(),
            "recheck" => "Could not confirm the process on recheck".into(),
            "unverified" => format!("OpenCode API · {}", field(&d["api"], "error")),
            "unknown" => "Managed service status unknown".into(),
            "inactive" => "Managed service stopped".into(),
            "configuration" => "Cannot verify the local service configuration".into(),
            state => format!("Managed service · {state}"),
        }
    }
    pub(super) fn server(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let d = &self.data;
        let service = &d["service"];
        let api = &d["api"];
        let verified = d["state"] == "verified";
        let header = flow()
            .child(heading(k, self.diagnosis()))
            .child(status(k, if verified { "PID verified" } else { "Unverified" }));
        let connection = stack()
            .child(flow().child(title(k, "Connection")).child(spacer()).child(link(
                ui,
                "oc:checks",
                "Check details",
                open(ui, "oc:checks", Detail::Checks),
            )))
            .child(fact(k, "Desktop API", "Connected"))
            .child(fact(
                k,
                "Managed service",
                if service["pid"].is_number() {
                    pid(service)
                } else {
                    capital(field(service, "state"))
                },
            ))
            .child(fact(k, "OpenCode API", pid(api)))
            .child(fact(k, "Local address", field(d, "address")));
        let comparison = if !verified || !d["installed"].is_string() {
            "Not compared"
        } else if d["installed"] == api["version"] {
            "match"
        } else {
            "versions differ"
        };
        let version = panel(k)
            .child(
                flow()
                    .child(title(k, "Version"))
                    .child(spacer())
                    .child(status(k, comparison)),
            )
            .child(fact(k, "Serving", field(api, "version")))
            .child(fact(k, "Installed", field(d, "installed")));
        let mut page = stack()
            .gap(22.)
            .child(header)
            .child(pair(ui, connection, version))
            .child(rule(k));
        if !verified {
            return page
                .child(title(k, "Activity unavailable"))
                .child(note(k, "Session and automation data are hidden until the local API and managed service report the same process. Refresh to check again."))
                .child(fact(k, "Expected unit", field(d, "unit")));
        }
        if let Some(error) = d["sessions"]["error"].as_str() {
            return page.child(ui.error(&format!("Active sessions unavailable · {error}")));
        }
        let sessions = self.sessions();
        page = page.child(
            flow()
                .child(title(k, format!("Active sessions   {}", sessions.len())))
                .child(spacer())
                .child(note(k, "Root sessions on this server")),
        );
        if sessions.is_empty() {
            return page.child(note(k, "No active sessions."));
        }
        let mut list = col().w_full();
        for item in sessions {
            let id = field(item, "id");
            let mut n = 5;
            while n < id.len()
                && sessions
                    .iter()
                    .any(|v| v["id"] != id && field(v, "id").ends_with(&id[id.len() - n..]))
            {
                n += 1;
            }
            let short = &id[id.len().saturating_sub(n)..];
            let mut line = Self::session_row(ui, item).child(mono(k, format!("…{short}")).w(100.));
            if ui.width >= 600. {
                line = line.child(status(k, "running").w(100.));
            }
            list = list.child(line.child(icon(&icons::CHEVRON_RIGHT, 16.).color(k.c.icon_muted)));
        }
        page.child(list)
    }
    pub(super) fn checks(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let d = &self.data;
        let service = &d["service"];
        let api = &d["api"];
        let desktop = stack()
            .child(title(k, "Desktop to WSL"))
            .child(fact(k, "Desktop API", "Connected"))
            .child(fact(k, "Office", field(d, "office")))
            .child(fact(k, "OpenCode address", field(d, "address")))
            .child(fact(
                k,
                "GET /api/info",
                if api["pid"].is_number() {
                    "HTTP 200"
                } else {
                    field(api, "error")
                },
            ));
        let mut process = panel(k)
            .child(title(k, "Process identity"))
            .child(fact(k, "Service", pid(service)))
            .child(fact(k, "API response", pid(api)))
            .child(fact(k, "Comparison", capital(field(d, "state"))));
        if let Some(pid) = api["registered"].as_u64() {
            process = process.child(fact(k, "Registered PID", pid.to_string()));
        }
        stack()
            .child(flow().child(self.back(ui)).child(heading(k, "Connection details")))
            .child(note(k, self.diagnosis()))
            .child(pair(ui, desktop, process))
            .child(rule(k))
            .child(title(k, "Managed service"))
            .child(fact(k, "User unit", field(d, "unit")))
            .child(fact(k, "State", capital(field(service, "state"))))
            .child(fact(k, "Startup", capital(field(service, "startup"))))
            .child(fact(k, "Serving version", field(api, "version")))
            .child(fact(k, "Installed version", field(d, "installed")))
            .child(rule(k))
            .child(note(
                k,
                "This checks the local process, not remote access or model availability.",
            ))
    }
    pub(super) fn session(&self, ui: &Ui, id: &str) -> El {
        let k = ui.kit;
        let page = stack().child(flow().child(self.back(ui)).child(heading(k, "Session details")));
        let Some(item) = self.sessions().iter().find(|v| v["id"] == id) else {
            return page.child(fact(k, "Session ID", id)).child(note(
                k,
                self.data["sessions"]["error"]
                    .as_str()
                    .unwrap_or("No longer active. The outcome is unknown."),
            ));
        };
        page.child(flow().child(title(k, field(item, "title"))).child(status(k, "running")))
            .child(fact(k, "Session ID", id))
            .child(fact(k, "Directory", field(item, "directory")))
            .child(fact(k, "Created (UTC)", field(item, "created")))
            .child(fact(k, "Selected model", field(item, "model")))
    }
}
