use super::*;
use rune_kit_core::Markdown;
use rune_kit_core::syntax::{Highlighter, SyntaxTheme};

fn config_json(k: &Kit, config: &Value) -> El {
    let source = format!("{config:#}");
    let spans = Highlighter::builtin().shared_spans(Some("json"), &source, &SyntaxTheme::from_kit(k), 0);
    prose(k, source).font(k.ty.mono).spans_shared(spans).selectable(true)
}

fn markdown(k: &Kit, source: &str) -> El {
    Markdown::new(source).tasks_read_only().selectable(true).wrap_anywhere(true).build(k)
}

fn heading(k: &Kit, label: &str, file: &str) -> El {
    row()
        .w_full()
        .items_center()
        .gap(12.)
        .child(col().grow(1.).shrink().child(markdown(k, label)))
        .child(note(k, file).font(k.ty.mono))
}

impl Workflows {
    pub(super) fn document(&self, ui: &Ui) -> El {
        let k = ui.kit;
        let mut body = scroll(format!("document:{}:{}", self.id, self.tab));
        let config = &self.data["config"];
        if self.tab == "Config" {
            if config.is_null() {
                return body.child(note(k, "No config.json for this workflow."));
            }
            return body
                .child(heading(k, "# Current configuration", "config.json"))
                .child(prose(k, "This file reflects the workflow’s current settings. Earlier runs may have used a different revision."))
                .child(
                    col().w_full().padding(18.).radius(12.).fill(k.c.layer_01)
                        .child(config_json(k, config)),
                )
                .child(note(k, "Values under common credential keys appear as [redacted]."));
        }

        let journal = self.data["journal"].as_str().filter(|s| !s.trim().is_empty());
        let (source, label, file) = if self.tab == "Journal" {
            (journal, "# Workflow journal", "journal.md")
        } else {
            (self.data["readme"].as_str().filter(|s| !s.trim().is_empty()), "# README", "README.md")
        };
        let Some(source) = source else {
            return body.child(note(k, format!("No {file} for this workflow.")));
        };
        let first = source.trim_start_matches(['\r', '\n']);
        let (line, rest) = first.split_once('\n').unwrap_or((first, ""));
        let (title, content) = if line.starts_with("# ") { (line, rest) } else { (label, source) };
        body = body.child(heading(k, title, file));
        if !content.trim().is_empty() {
            body = body.child(markdown(k, content));
        }

        if self.tab == "README" && (!config.is_null() || journal.is_some()) {
            let mut links = flow().justify_between();
            if !config.is_null() {
                links = links.child(jump(ui, "readme:config", "View current config", "Config", None, None));
            }
            if journal.is_some() {
                links = links.child(jump(ui, "readme:journal", "Read the journal", "Journal", None, None));
            }
            body = body.child(el().w_full().h(1.).fill(k.c.border_muted)).child(links);
        }
        body
    }
}
