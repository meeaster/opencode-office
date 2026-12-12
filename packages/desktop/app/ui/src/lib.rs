mod client;
pub use client::{Api, Reply};
use rune::{El, Icon, Tx, TxHandler, Waker, col, icon, text};
use rune_kit_core::{Button, Kit};
pub use rune_theme_opencode::icons;
use std::{any::Any, time::Duration};

pub trait Page: Any {
    fn title(&self) -> &'static str;
    fn icon(&self) -> &'static Icon {
        &icons::BULLET_LIST
    }
    fn view(&self, ui: &Ui) -> El;
    fn take_focus(&mut self) -> Option<String> {
        None
    }
    fn refresh(&mut self, _api: &mut Api) {}
    fn poll_after(&self) -> Option<Duration> {
        None
    }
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
    dispatch: fn(&'static str, Action) -> TxHandler,
}

impl Ui<'_> {
    pub fn action<P: Page>(&self, f: impl Fn(&mut P, &mut Api) + 'static) -> TxHandler {
        (self.dispatch)(self.package, Box::new(move |page, api| f(page.model(), api)))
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

pub trait Host {
    fn active(&mut self) -> &mut Panel;
}

pub struct Panel {
    pub package: &'static str,
    pub page: Box<dyn Page>,
    api: Api,
    next: Option<f64>,
}

impl Panel {
    pub fn new(package: &'static str, page: Box<dyn Page>, wake: Waker) -> Self {
        Self { package, page, api: Api::new(package, wake), next: None }
    }

    pub fn busy(&self) -> bool {
        self.api.busy()
    }

    pub fn refresh(&mut self) {
        self.next = None;
        if !self.busy() {
            self.page.refresh(&mut self.api);
        }
    }

    fn focus_destination(&mut self, tx: &mut Tx) {
        if let Some(key) = self.page.take_focus() {
            tx.focus(key, tx.focus_visible());
        }
    }

    pub fn view<S: Host + 'static>(&self, kit: &Kit, width: f32) -> El {
        self.page.view(&Ui {
            kit,
            width,
            busy: self.busy(),
            package: self.package,
            dispatch: |package, action| {
                TxHandler::new(move |s: &mut S, tx| {
                    let panel = s.active();
                    if panel.package != package {
                        return;
                    }
                    action(panel.page.as_mut(), &mut panel.api);
                    panel.focus_destination(tx);
                    panel.next = None;
                })
            },
        })
    }

    pub fn poll(&mut self, visible: bool, now: f64, tx: &mut Tx) -> bool {
        let changed = self.api.drain(self.page.as_mut());
        if changed && visible {
            self.focus_destination(tx);
        }
        if !visible || self.busy() {
            self.next = None;
        } else if let Some(interval) = self.page.poll_after() {
            let due = now + interval.as_secs_f64();
            let next = *self.next.get_or_insert(due);
            if now >= next {
                self.refresh();
                if !self.busy() {
                    self.next = Some(due);
                    tx.wake_at_key(rune::WakeKey::new(1), due);
                }
                return true;
            }
            tx.wake_at_key(rune::WakeKey::new(1), next);
        }
        changed
    }
}
