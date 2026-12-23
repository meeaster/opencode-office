use crate::{State, builds, place_read, quality};
use rune::Tx;
use serde::{Deserialize, Serialize};

/// Where the reader was, carried across the reload that picks up a new build.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Place {
    route: String,
    scroll: f32,
    detail: Option<String>,
    choosing: bool,
    info: bool,
    gaps: bool,
    criteria: bool,
    coverage: bool,
    disclosure: quality::Disclosure,
    build: builds::Open,
    group: Option<usize>,
    saved_role: Option<usize>,
    metric: [usize; 2],
    recent: bool,
    expanded_job: Option<String>,
    machine: bool,
}
impl Place {
    pub fn parse(text: &str) -> Option<Self> {
        serde_json::from_str(text).ok()
    }
}
pub fn scroll_key(route: &str) -> String {
    format!("page/{route}")
}
impl State {
    pub fn read_place(&self, tx: &mut Tx) {
        tx.read_scroll_offset(scroll_key(&self.route), |s: &mut State, at, _| {
            let place = s.restore.clone().unwrap_or_else(|| Place {
                route: s.route.clone(),
                scroll: at.map_or(0., |at| at.offset[1]),
                detail: s.detail.clone(),
                choosing: s.choosing,
                info: s.info,
                gaps: s.gaps,
                criteria: s.criteria,
                coverage: s.coverage,
                disclosure: s.disclosure.clone(),
                build: s.build.clone(),
                group: s.group,
                saved_role: s.saved_role,
                metric: s.metric,
                recent: s.recent,
                expanded_job: s.expanded_job.clone(),
                machine: s.machine,
            });
            place_read(&serde_json::to_string(&place).unwrap_or_default());
        });
    }
    /// Waits for the page and the jobs above it, so the saved offset lands on the same content.
    pub fn restore(&mut self, tx: &mut Tx) {
        if self.data.is_none() || (self.jobs.is_none() && self.jobs_error.is_none()) {
            return;
        }
        let Some(place) = self.restore.take() else {
            return;
        };
        if place.route != self.route {
            return;
        }
        self.detail = place.detail;
        self.choosing = place.choosing;
        self.info = place.info;
        self.gaps = place.gaps;
        self.criteria = place.criteria;
        self.coverage = place.coverage;
        self.disclosure = place.disclosure;
        self.build = place.build;
        self.group = place.group;
        self.saved_role = place.saved_role;
        self.metric = place.metric;
        self.recent = place.recent;
        self.expanded_job = place.expanded_job;
        if place.machine {
            self.machine = true;
            self.refresh();
        }
        tx.scroll_to_instant(scroll_key(&self.route), 0., place.scroll);
    }
}

#[cfg(test)]
#[test]
fn a_place_from_another_build_restores_what_it_can() {
    let place = Place::parse(r#"{"route":"job/a","scroll":120.5,"info":true,"gone":1}"#).unwrap();
    assert_eq!(
        (place.route.as_str(), place.scroll, place.info),
        ("job/a", 120.5, true)
    );
    assert!(!place.recent);
    assert!(Place::parse("").is_none());
}
