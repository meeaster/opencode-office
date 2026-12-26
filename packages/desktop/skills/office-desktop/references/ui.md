# Native pages

Register the crate directory under `office.desktop.pages.<id>` in the [contributing module](api.md). Make it a self-contained Cargo library with a unique package name. Desktop stages the crate in its generated workspace with a dependency alias. Keep `target` outside the package. The host supplies these direct dependencies:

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

The shell owns navigation, title and Refresh. `Api::get` scopes each path to the contributor, reads the connection file and performs requests on a worker. Update the page in its completion callback. Keep `view` free of I/O. See `app/ui/src/lib.rs` and `app/ui/src/client.rs` in Desktop for exact signatures.

If a page needs routing metadata before its first visit, implement `Page::initialize(&mut self, api: &mut Api)`. The shell calls it once for every selected package page when constructing the panels. Request only the local configuration needed by `accepts`; load content on activation. An initialization request can still be in flight at activation, so schedule the next read in `idle`.

At startup for non-live pages and on sidebar selection, the shell calls `Page::activate`. It defaults to `refresh` when idle. Override it for ordinary reads when manual **Refresh** should revalidate cached data.

Use `ui.width` for the available page width in logical points. The shell has already subtracted its sidebar and padding. Check the default 1080 × 720 window as well as a wider one. For a list and inspector, replace the list with the selected record and a named Back control when both panes would not fit.

Give interactive rows stable keys. A page can return a destination key once through `Page::take_focus` after navigation or a reply. Target a control visible in the new view. Do not move focus on background refresh.

Exercise both the selected and unselected cases: adding your entry to the generated Cargo manifest, and removing the package and confirming its crate and navigation entry disappear. Never edit the generated workspace as the source.

## Resource links and previews

Build a canonical HTTPS URL from validated data. Pass `ui.open(url)` to a button for in-window navigation with browser fallback, or `ui.browser(url)` for an explicit external link. Both return a Rune press handler. The destination implements:

- `Page::accepts(&self, url: &str) -> bool`: match the exact configured site and resource format locally, without I/O. Only a unique match routes internally.
- `Page::open(&mut self, url: &str, api: &mut Api)`: select the resource and load it with normal access checks. This replaces activation for the hop.

For inline links, use `ui.links(text, links, current_url)` with a vector of `rune::Link::new(byte_range, https_url)`. Style the ranges with Rune spans. They navigate like `ui.open`, except links to the current resource open the original in the browser.

For a preview, gate the action with `ui.supports("reports", &url)`: it checks that this specific package is the unique destination. On press, use `api.get_from::<Self>("reports", "/summary", done)`. It uses the caller's worker, callback and busy state and the same authenticated GET as `get`, with the target package's prefix. Pass a package-relative path and URL-encode query values. Handle a missing or failed API in the source view.

The shell records the source page's `bookmark(&self) -> Box<dyn std::any::Any>` before a hop. Header Back (`resource:back`) calls `restore(&mut self, state: Box<dyn std::any::Any>, api: &mut Api)` on that page. Save enough to restore filters and selection even if a later hop opened a different resource on the same page. Check account changes before restoring sensitive state. The last 32 bookmarks live only in memory; the sidebar starts a new history.

Give the source control a stable key so Back can focus and reveal it. For exact reading position, include each viewport's `on_scroll_offset` value in the bookmark and apply it by stable key with `tx.scroll_to_instant` in `on_mount_handler`. Rune discards scroll state when a page unmounts.

## Live pages

For a [live API](api.md), implement `fn live(&self) -> bool { true }`.
The shell calls `Page::changed(&mut self, keys: &std::collections::BTreeSet<String>, api: &mut Api)`
on the visible page when its previous requests have finished. The default
calls `refresh`. Override it to request only affected resources. Empty keys
mean a fresh snapshot (initial connection, reconnect or overflow). Keep the
same selection, pagination and scroll keys on updates. Ignore replies for
a view the user has left. For rapid navigation, remember the latest target
and start its request in `Page::idle` once the worker is free. Rune calls
this hook on visible, idle frames; keep it cheap and never poll for data.
