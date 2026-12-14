mod client;
mod events;
pub use client::{Api, Reply};
use rune::{El, Icon, Tx, TxHandler, Waker, col, icon, text};
use rune_kit_core::{Button, Kit};
pub use rune_theme_opencode::icons;
use std::{any::Any, collections::BTreeSet};

pub trait Page: Any {
    fn title(&self) -> &'static str;
    fn icon(&self) -> &'static Icon {
        &icons::BULLET_LIST
    }
    fn view(&self, ui: &Ui) -> El;
    fn take_focus(&mut self) -> Option<String> {
        None
    }
    fn initialize(&mut self, _api: &mut Api) {}
    fn accepts(&self, _url: &str) -> bool {
        false
    }
    fn open(&mut self, _url: &str, _api: &mut Api) {}
    fn bookmark(&self) -> Box<dyn Any> {
        Box::new(())
    }
    fn restore(&mut self, _state: Box<dyn Any>, _api: &mut Api) {}
    fn activate(&mut self, api: &mut Api) {
        if !api.busy() {
            self.refresh(api);
        }
    }
    fn refresh(&mut self, _api: &mut Api) {}
    fn live(&self) -> bool {
        false
    }
    fn changed(&mut self, _keys: &BTreeSet<String>, api: &mut Api) {
        self.refresh(api);
    }
    fn idle(&mut self, _api: &mut Api) {}
}

impl dyn Page {
    fn model<P: Page>(&mut self) -> &mut P {
        (self as &mut dyn Any).downcast_mut().expect("action must target the originating page type")
    }
}

type Action = Box<dyn Fn(&mut dyn Page, &mut Api)>;

pub struct Ui<'a> {
    pub kit: &'a Kit,
    pub width: f32,
    pub busy: bool,
    package: &'static str,
    panels: &'a [Panel],
    navigate: fn(&'static str, usize, String) -> TxHandler,
    wire_links: fn(El, &'static str, Vec<(String, Option<usize>)>) -> El,
    dispatch: fn(&'static str, Action) -> TxHandler,
}

fn https(url: &str) -> bool {
    url.strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .is_some_and(|host| !host.is_empty() && !host.contains('@'))
        && !url.contains('\\')
        && url.bytes().all(|b| b.is_ascii_graphic())
}

impl Ui<'_> {
    pub fn action<P: Page>(&self, f: impl Fn(&mut P, &mut Api) + 'static) -> TxHandler {
        (self.dispatch)(self.package, Box::new(move |page, api| f(page.model(), api)))
    }

    fn destination(&self, url: &str) -> Option<usize> {
        if !https(url) {
            return None;
        }
        let mut matches = self.panels.iter().enumerate().filter(|(_, p)| p.page.accepts(url));
        let (index, _) = matches.next()?;
        matches.next().is_none().then_some(index)
    }

    pub fn supports(&self, package: &str, url: &str) -> bool {
        self.destination(url).is_some_and(|i| self.panels[i].package == package)
    }

    pub fn open(&self, url: String) -> TxHandler {
        match self.destination(&url) {
            Some(index) => (self.navigate)(self.package, index, url),
            None => self.browser(url),
        }
    }

    pub fn browser(&self, url: String) -> TxHandler {
        TxHandler::from_erased(move |_, tx| open_browser(&url, tx))
    }

    pub fn links(&self, mut text: El, links: Vec<rune::Link>, current: &str) -> El {
        let mut routes = Vec::new();
        for link in links {
            if https(&link.id) {
                let destination = if link.id == current { None } else { self.destination(&link.id) };
                routes.push((link.id.clone(), destination));
                text = text.link(link);
            }
        }
        if routes.is_empty() { text } else { (self.wire_links)(text, self.package, routes) }
    }

    pub fn button(&self, key: &str, label: &str, action: TxHandler) -> El {
        Button::new(label).on_press(action).build(self.kit).key(key.to_owned())
    }

    pub fn card(&self) -> El {
        col()
            .w_full()
            .padding(18.)
            .gap(10.)
            .radius(12.)
            .fill(self.kit.c.layer_01)
            .border(1., self.kit.c.border_muted)
    }

    pub fn empty(&self, title: &str, detail: &str) -> El {
        empty(self.kit, title, detail)
    }

    pub fn error(&self, message: &str) -> El {
        text(message.to_owned()).w_full().font(self.kit.ty.body).color(self.kit.c.danger.fg)
    }
}

pub fn empty(k: &Kit, title: &str, detail: &str) -> El {
    col()
        .w_full()
        .center()
        .py(68.)
        .gap(10.)
        .child(icon(&icons::GRID_PLUS, 28.).color(k.c.icon_muted))
        .child(text(title.to_owned()).font(k.ty.body_medium).color(k.c.text_strong))
        .child(text(detail.to_owned()).font(k.ty.ui).color(k.c.text_muted))
}

fn open_browser(url: &str, tx: &mut Tx) {
    if !https(url) || tx.open_url_redacted(url).is_err() {
        tx.announce("Cannot open this link", rune::LiveRegion::Polite);
    }
}

pub trait Host {
    fn active(&mut self) -> &mut Panel;
    fn navigate(&mut self, index: usize, url: &str, tx: &mut Tx);
}

pub struct Panel {
    pub package: &'static str,
    pub page: Box<dyn Page>,
    api: Api,
    inbox: events::Inbox,
}

impl Panel {
    pub fn new(package: &'static str, mut page: Box<dyn Page>, wake: Waker) -> Self {
        let mut api = Api::new(package, wake);
        page.initialize(&mut api);
        Self { package, page, api, inbox: Default::default() }
    }

    pub fn busy(&self) -> bool {
        self.api.busy()
    }

    pub fn activate(&mut self) {
        if !self.busy() {
            self.inbox.lock().unwrap().take();
        }
        self.page.activate(&mut self.api);
    }

    pub fn open(&mut self, url: &str, tx: &mut Tx) {
        self.page.open(url, &mut self.api);
        self.focus_destination(tx);
    }

    pub fn restore(&mut self, state: Box<dyn Any>, tx: &mut Tx) {
        self.page.restore(state, &mut self.api);
        self.focus_destination(tx);
    }

    pub fn refresh(&mut self) {
        if !self.busy() {
            self.inbox.lock().unwrap().take();
            self.page.refresh(&mut self.api);
        }
    }

    fn focus_destination(&mut self, tx: &mut Tx) {
        if let Some(key) = self.page.take_focus() {
            tx.focus(key, tx.focus_visible());
        }
    }

    pub fn view<S: Host + 'static>(&self, kit: &Kit, width: f32, panels: &[Panel]) -> El {
        self.page.view(&Ui {
            kit,
            width,
            busy: self.busy(),
            package: self.package,
            panels,
            wire_links: |text, package, routes| {
                text.on_link(move |s: &mut S, url, tx| {
                    if s.active().package == package
                        && let Some((_, destination)) = routes.iter().find(|(link, _)| link == url)
                    {
                        match destination {
                            Some(index) => s.navigate(*index, url, tx),
                            None => open_browser(url, tx),
                        }
                    }
                })
            },
            navigate: |package, index, url| {
                TxHandler::new(move |s: &mut S, tx| {
                    if s.active().package == package {
                        s.navigate(index, &url, tx);
                    }
                })
            },
            dispatch: |package, action| {
                TxHandler::new(move |s: &mut S, tx| {
                    let panel = s.active();
                    if panel.package != package {
                        return;
                    }
                    action(panel.page.as_mut(), &mut panel.api);
                    panel.focus_destination(tx);
                })
            },
        })
    }

    pub fn poll(&mut self, visible: bool, tx: &mut Tx) -> bool {
        let changed = self.api.drain(self.page.as_mut());
        if !visible {
            return false;
        }
        if changed {
            self.focus_destination(tx);
        }
        if self.busy() {
            return changed;
        }
        let pending = self.inbox.lock().unwrap().take();
        if let Some(keys) = pending {
            self.page.changed(&keys, &mut self.api);
        }
        if !self.busy() {
            self.page.idle(&mut self.api);
        }
        changed || self.busy()
    }
}
