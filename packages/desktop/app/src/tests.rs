use super::*;
use office_ui::{Api, Page, Ui};
use rune::{Env, Runtime};
use std::{cell::Cell, rc::Rc, sync::Arc};

const FIRST: &str = "https://example.org/one";
const SECOND: &str = "https://example.org/two";
const SHARED: &str = "https://example.org/shared";
const UNKNOWN: &str = "https://other.example.org/two";

struct Reader {
    resource: &'static str,
    selection: &'static str,
    offset: Rc<Cell<f32>>,
}

impl Page for Reader {
    fn title(&self) -> &'static str {
        "Reader"
    }

    fn accepts(&self, url: &str) -> bool {
        url == self.resource || url == SHARED
    }

    fn open(&mut self, url: &str, _: &mut Api) {
        assert_eq!(url, self.resource);
        self.offset.set(0.);
        self.selection = if url == SECOND { "second" } else { "other" };
    }

    fn bookmark(&self) -> Box<dyn Any> {
        Box::new((self.selection, self.offset.get()))
    }

    fn restore(&mut self, state: Box<dyn Any>, _: &mut Api) {
        let (selection, offset) = *state.downcast::<(&'static str, f32)>().unwrap();
        self.selection = selection;
        self.offset.set(offset);
    }

    fn activate(&mut self, _: &mut Api) {
        self.selection = "first";
    }

    fn refresh(&mut self, _: &mut Api) {
        self.selection = "refreshed";
    }

    fn view(&self, ui: &Ui) -> El {
        assert!(ui.supports("two", SECOND));
        assert!(!ui.supports("one", SECOND));
        assert!(!ui.supports("two", SHARED));
        assert!(!ui.supports("two", UNKNOWN));
        let next = if self.resource == FIRST { SECOND } else { FIRST };
        let offset = self.offset.clone();
        let saved = offset.get();
        col()
            .key("reader")
            .grow(1.)
            .shrink()
            .scroll(ScrollSpec { stick_bottom: false })
            .on_scroll_offset(move |p| offset.set(p.offset[1]))
            .on_mount_handler(rune::TxHandler::from_erased(move |_, tx| tx.scroll_to_y("reader", saved)))
            .child(ui.button("browser", "Browser", ui.browser(SECOND.into())))
            .child(ui.button("unknown", "Unrecognized", ui.open(UNKNOWN.into())))
            .child(ui.button("shared", "Ambiguous", ui.open(SHARED.into())))
            .child(ui.button("unsafe", "Invalid", ui.open("file:///local".into())))
            .child(el().h(if self.selection == "first" { 700. } else { 10. }))
            .child(ui.button(self.selection, "Next", ui.open(next.into())))
            .child(el().h(600.))
    }
}

fn desktop() -> Runtime<Desktop> {
    let panel = |id, resource| {
        let page = Reader { resource, selection: "initial", offset: Default::default() };
        Panel::new(id, Box::new(page), Arc::new(|| {}))
    };
    let mut app = Desktop::new();
    app.preferences = PathBuf::new();
    app.panels = vec![panel("one", FIRST), panel("two", SECOND)];
    app.active().activate();
    Runtime::new(app, Desktop::view, (1080., 720.), Env::new(false, 1.))
}

#[test]
fn back_restores_nested_source_bookmarks_and_focus_even_when_a_page_is_reused() {
    let mut rt = desktop();
    rt.frame(0.);
    rt.update(|_, tx| tx.scroll_to_y("reader", 600.));
    rt.frame(0.);
    rt.click("first");
    rt.click("second");
    assert!(rt.find("other").is_some());
    rt.click("resource:back");
    assert_eq!(rt.presented_focus_key(), Some("second"));
    rt.click("resource:back");
    assert_eq!(rt.presented_focus_key(), Some("first"));
    assert_eq!(rt.scroll_offset_f64("reader"), Some((0., 600.)));
    assert!(rt.find("resource:back").is_none());
    assert!(rt.take_url_requests().is_empty());
    rt.click("first");
    rt.click("nav:one");
    assert!(rt.find("resource:back").is_none());
    assert!(rt.find("first").is_some());
    rt.click("refresh");
    assert!(rt.find("refreshed").is_some());
}

#[test]
fn only_explicit_browser_or_unclaimed_and_ambiguous_https_links_leave_the_window() {
    let mut rt = desktop();
    for key in ["browser", "unknown", "shared", "unsafe"] {
        rt.click(key);
    }
    assert_eq!(rt.take_url_requests(), [SECOND, UNKNOWN, SHARED]);
    assert!(rt.find("resource:back").is_none());
}
