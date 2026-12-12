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

The shell owns navigation, title and Refresh. `Api` scopes each path to the contributor, reads the connection file and performs requests on a worker. Update the page in its completion callback. Keep `view` free of I/O. Keep interactions local; the client only reads data. Poll with `Page::poll_after` only while waiting for changing data. See `app/ui/src/lib.rs` and `app/ui/src/client.rs` in Desktop for exact signatures.

Exercise both the selected and unselected cases: adding your entry to the generated Cargo manifest, and removing the package and confirming its crate and navigation entry disappear. Never edit the generated workspace as the source.
