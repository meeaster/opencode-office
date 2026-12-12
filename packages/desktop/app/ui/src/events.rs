use crate::{Panel, client::request};
use rune::Waker;
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap},
    error::Error,
    io::{BufRead, Read},
    sync::{Arc, Mutex, Weak},
    thread,
    time::Duration,
};

type Keys = BTreeSet<String>;
pub(super) type Inbox = Arc<Mutex<Option<Keys>>>;

// None is idle; an empty set supersedes every pending key with one snapshot.
fn merge(pending: &mut Option<Keys>, keys: &[Value]) -> bool {
    let wake = pending.is_none();
    if pending.as_ref().is_some_and(Keys::is_empty) {
        return false;
    }
    let set = pending.get_or_insert_default();
    if keys.is_empty() {
        set.clear();
    }
    for key in keys {
        if let Some(key) = key.as_str().filter(|k| k.len() <= 512) {
            set.insert(key.to_owned());
            if set.len() <= 32 {
                continue;
            }
        }
        set.clear();
        break;
    }
    wake
}

struct Subscriber {
    receivers: HashMap<&'static str, Weak<Mutex<Option<Keys>>>>,
    wake: Waker,
    initial: bool,
    delay: u64,
}

impl Subscriber {
    fn active(&self) -> bool {
        self.receivers.values().any(|weak| weak.strong_count() > 0)
    }

    fn snapshot(&mut self) {
        self.initial = false;
        self.delay = 1;
        for inbox in self.receivers.values().filter_map(Weak::upgrade) {
            if merge(&mut inbox.lock().unwrap(), &[]) {
                (self.wake)();
            }
        }
    }

    fn listen(&mut self, mut reader: impl BufRead) -> Result<(), Box<dyn Error>> {
        let mut line = String::new();
        while self.active() {
            line.clear();
            reader.by_ref().take(128 * 1024).read_line(&mut line)?;
            if !line.ends_with('\n') {
                return Err("Event stream ended".into());
            }
            if let Some(data) = line.strip_prefix("data: ") {
                let event: Value = serde_json::from_str(data)?;
                if event["ready"].is_array() {
                    self.snapshot();
                } else if let Some(owner) = event["owner"].as_str()
                    && let Some(inbox) = self.receivers.get(owner).and_then(Weak::upgrade)
                {
                    let keys = event["keys"].as_array().map_or(&[][..], Vec::as_slice);
                    if merge(&mut inbox.lock().unwrap(), keys) {
                        (self.wake)();
                    }
                }
            } else if !line.starts_with(':') && !line.trim().is_empty() {
                return Err("Invalid event stream".into());
            }
        }
        Ok(())
    }

    fn run(mut self) {
        while self.active() {
            if let Ok((200, reader)) = request("/events") {
                if self.listen(reader).is_ok() {
                    break;
                }
            }
            if self.initial {
                self.snapshot();
            }
            thread::sleep(Duration::from_secs(self.delay));
            self.delay = (self.delay * 2).min(15);
        }
    }
}

impl Panel {
    pub fn subscribe(panels: &[Self], wake: Waker) {
        let receivers: HashMap<_, _> =
            panels.iter().filter(|p| p.page.live()).map(|p| (p.package, Arc::downgrade(&p.inbox))).collect();
        if !receivers.is_empty() {
            thread::spawn(move || Subscriber { receivers, wake, initial: true, delay: 1 }.run());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn heartbeat_is_idle_and_bursts_wake_once_until_drained() {
        let inbox = Inbox::default();
        let (tx, rx) = std::sync::mpsc::channel();
        let mut subscriber = Subscriber {
            receivers: HashMap::from([("demo", Arc::downgrade(&inbox))]),
            wake: Arc::new(move || tx.send(()).unwrap()),
            initial: true,
            delay: 1,
        };
        let greeting = b"data: {\"ready\":[\"demo\"]}\n\n";
        let body = b": pulse\n\ndata: {\"owner\":\"other\",\"keys\":[]}\n\ndata: {\"owner\":\"demo\",\"keys\":[\"one\"]}\n\ndata: {\"owner\":\"demo\",\"keys\":[\"one\",\"two\"]}\n\n";
        assert!(subscriber.listen(&greeting[..]).is_err());
        assert_eq!(inbox.lock().unwrap().take(), Some(Keys::new()));
        assert!(subscriber.listen(std::io::BufReader::with_capacity(3, &body[..])).is_err());
        assert_eq!(rx.try_iter().count(), 2);
        assert_eq!(inbox.lock().unwrap().as_ref().unwrap().len(), 2);
        assert!(subscriber.listen(&greeting[..]).is_err());
        assert_eq!(inbox.lock().unwrap().take(), Some(Keys::new()));
        let mut pending = Some(Keys::from(["one".into()]));
        for i in 0..100 {
            assert!(!merge(&mut pending, &[json!(i.to_string())]));
        }
        assert_eq!(pending.take(), Some(Keys::new()));
        assert!(merge(&mut pending, &[json!("after")]));
        assert!(!merge(&mut pending, &[]));
        assert_eq!(pending, Some(Keys::new()));
    }
}
