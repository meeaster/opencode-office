use office_ui::Ui;
use rune::{El, Link, LinkPaint, Span, TextStyle, col, el, rich, row, text};
use rune_kit_core::Kit;
use serde::Deserialize;

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Node {
    #[serde(rename = "type")]
    kind: String,
    text: String,
    content: Vec<Node>,
    marks: Vec<String>,
    href: Option<String>,
    level: i64,
    order: Option<i64>,
    done: bool,
}

#[derive(Default)]
struct Paragraph {
    text: String,
    spans: Vec<Span>,
    strikes: Vec<(usize, usize, Option<rune::Color>)>,
    links: Vec<Link>,
}

impl Paragraph {
    fn push(&mut self, k: &Kit, node: &Node, issue: &str) {
        let start = self.text.len();
        let mut href = node.href.as_deref();
        let label = match node.kind.as_str() {
            "hardBreak" => "\n",
            "mention" if node.text.is_empty() => "@User",
            "mediaInline" | "media" | "truncated" | "extension" | "inlineExtension" => {
                href = Some(issue);
                match node.kind.as_str() {
                    "truncated" => "Read the rest in Jira",
                    _ if node.text.is_empty() => "View attachment in Jira",
                    _ => &node.text,
                }
            }
            _ => &node.text,
        };
        self.text.push_str(label);
        let end = self.text.len();
        if end == start {
            return;
        }
        let mut span = Span::new(start, end);
        if matches!(node.kind.as_str(), "mention" | "status") {
            span = span
                .bold()
                .color(k.c.text_accent)
                .bg(k.alpha(k.c.text_accent, 0.13), 2.);
        }
        for mark in &node.marks {
            match mark.as_str() {
                "strong" => span = span.bold(),
                "em" => span = span.italic(),
                "underline" => span = span.underline(k.c.text_base),
                "strike" => self.strikes.push((start, end, None)),
                "code" => span = span.mono().bg(k.c.layer_02, 1.5).color(k.c.text_strong),
                _ => {}
            }
        }
        if let Some(url) = href {
            span = span.color(k.c.text_accent).underline(k.c.text_accent);
            self.links.push(
                Link::new(start..end, url)
                    .help(url)
                    .hover(LinkPaint::default().bg(k.alpha(k.c.text_accent, 0.12))),
            );
        }
        self.spans.push(span);
    }

    fn build(self, ui: &Ui, issue: &str, font: TextStyle) -> El {
        let label = rich(self.text, self.spans)
            .font(font)
            .color(ui.kit.c.text_base)
            .strikes(self.strikes)
            .selectable(true)
            .w_full()
            .wrap_anywhere();
        ui.links(label, self.links, issue)
    }
}

pub(super) fn render(ui: &Ui, nodes: &[Node], issue: &str) -> El {
    let mut body = col().w_full().gap(9.);
    for node in nodes {
        body = body.child(block(ui, node, issue));
    }
    body
}

fn block(ui: &Ui, node: &Node, issue: &str) -> El {
    let k = ui.kit;
    let children = &node.content;
    match node.kind.as_str() {
        "paragraph" | "heading" | "codeBlock" | "taskItem" => {
            let mut paragraph = Paragraph::default();
            for child in children {
                paragraph.push(k, child, issue);
            }
            match node.kind.as_str() {
                "heading" => {
                    let size = match node.level {
                        1 => 20.,
                        2 => 18.,
                        3 => 16.,
                        _ => 15.,
                    };
                    paragraph
                        .build(ui, issue, TextStyle::new(size, 600.))
                        .color(k.c.text_strong)
                        .pt(5.)
                }
                "codeBlock" => col()
                    .w_full()
                    .px(12.)
                    .py(12.)
                    .radius(6.)
                    .fill(k.c.layer_01)
                    .border(1., k.c.border_muted)
                    .child(paragraph.build(ui, issue, k.ty.mono)),
                _ => paragraph.build(ui, issue, k.ty.body),
            }
        }
        "bulletList" | "orderedList" | "taskList" => {
            let mut list = col().w_full().gap(6.);
            for (i, item) in children.iter().enumerate() {
                let marker = match node.kind.as_str() {
                    "orderedList" => format!("{}.", node.order.unwrap_or(1) + i as i64),
                    "taskList" if item.done => "☑".to_owned(),
                    "taskList" => "☐".to_owned(),
                    _ => "•".to_owned(),
                };
                list = list.child(
                    row()
                        .w_full()
                        .gap(7.)
                        .child(
                            text(marker)
                                .font(k.ty.body)
                                .color(k.c.text_muted)
                                .min_w(13.),
                        )
                        .child(col().grow(1.).shrink().child(block(ui, item, issue))),
                );
            }
            list
        }
        "blockquote" => row()
            .w_full()
            .gap(12.)
            .child(el().w(3.).fill(k.c.border_base))
            .child(col().grow(1.).shrink().child(render(ui, children, issue))),
        "panel" => col()
            .w_full()
            .px(12.)
            .py(12.)
            .radius(6.)
            .fill(k.c.layer_01)
            .child(render(ui, children, issue)),
        "rule" => el().w_full().h(1.).fill(k.c.border_muted),
        "table" => {
            let mut table = col().w_full().gap(1.).px(1.).py(1.).fill(k.c.border_base);
            for line in children {
                let mut cells = row().w_full().gap(1.);
                for cell in &line.content {
                    let header = cell.kind == "tableHeader";
                    let mut column = col().w(0.).grow(1.).px(7.).py(7.).fill(if header {
                        k.c.layer_02
                    } else {
                        k.c.bg_base
                    });
                    for child in &cell.content {
                        let content = block(ui, child, issue);
                        column = column.child(if header && child.kind == "paragraph" {
                            content.font(k.ty.body_medium).color(k.c.text_strong)
                        } else {
                            content
                        });
                    }
                    cells = cells.child(column);
                }
                table = table.child(cells);
            }
            table
        }
        _ if !children.is_empty() => render(ui, children, issue),
        _ => {
            let mut paragraph = Paragraph::default();
            paragraph.push(k, node, issue);
            paragraph.build(ui, issue, k.ty.body)
        }
    }
}
