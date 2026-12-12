# Native pages

Register a package-relative directory through `desktop.pages.add`. Make it a self-contained Cargo library with a unique package name. Desktop stages the crate in its generated workspace with a stable dependency alias. Keep `target` outside the package. The host supplies these direct dependencies:

```toml
[package]
name = "reports-page"
version = "0.1.0"
edition = "2024"

[dependencies]
office-ui.workspace = true
rune.workspace = true
rune-kit-core.workspace = true
serde_json.workspace = true
```

The entry is `src/lib.rs`. For the endpoint in [API](api.md):

```rust
use office_ui::{Api, Page, Ui};
use rune::{El, text};

pub fn page() -> Box<dyn Page> {
    Box::new(Reports::default())
}

#[derive(Default)]
struct Reports {
    name: Option<Result<String, String>>,
}

impl Page for Reports {
    fn title(&self) -> &'static str { "Reports" }

    fn refresh(&mut self, api: &mut Api) {
        api.get("/summary", |page: &mut Self, reply, _| {
            page.name = Some(reply.and_then(|data| {
                data["name"].as_str().map(str::to_owned)
                    .ok_or_else(|| "Missing office name".to_owned())
            }));
        });
    }

    fn view(&self, ui: &Ui) -> El {
        match &self.name {
            None => ui.empty("Loading reports", "Connecting to the office…"),
            Some(Err(message)) => ui.error(message),
            Some(Ok(name)) => ui.card().child(text(name.clone()).color(ui.kit.c.text_base)),
        }
    }
}
```

The shell owns navigation, title and Refresh. `Api` scopes each path to the contributor, reads the connection file and performs requests on a worker. Update the page in its completion callback. Keep `view` free of I/O. Keep interactions local; the client only reads data. See `app/ui/src/lib.rs` and `app/ui/src/client.rs` in Desktop for exact signatures.

Use `ui.width` for the available page width in logical points. The shell has already subtracted its sidebar and padding. Check the default 1080 × 720 window as well as a wider one. For a list and inspector, replace the list with the selected record and a named Back control when both panes would not fit.

Give interactive rows stable keys. A page can return a destination key once through `Page::take_focus` after navigation or a reply. Target a control visible in the new view. Do not move focus on background refresh.

Exercise both the selected and unselected cases: adding your entry to the generated Cargo manifest, and removing the package and confirming its crate and navigation entry disappear. Never edit the generated workspace as the source.


For a [live API](api.md), implement `fn live(&self) -> bool { true }`.
The shell calls `Page::changed(&mut self, keys: &std::collections::BTreeSet<String>, api: &mut Api)`
on the visible page when its previous requests have finished. The default
calls `refresh`. Override it to request only affected resources. Empty keys
mean a fresh snapshot (initial connection, reconnect or overflow). Keep the
same selection, pagination and scroll keys on updates. Ignore replies for
a view the user has left. For rapid navigation, remember the latest target
and start its request in `Page::idle` once the worker is free. Rune calls
this hook on visible, idle frames; keep it cheap and never poll for data.
