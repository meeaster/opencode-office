use crate::Page;
use rune::Waker;
use serde_json::Value;
use std::{
    collections::VecDeque,
    error::Error,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    sync::mpsc,
    thread,
    time::Duration,
};

pub type Reply = Result<Value, String>;
type Callback = Box<dyn FnOnce(&mut dyn Page, Reply, &mut Api)>;

pub struct Api {
    requests: mpsc::Sender<String>,
    replies: mpsc::Receiver<Reply>,
    callbacks: VecDeque<Callback>,
}

impl Api {
    pub(crate) fn new(package: &'static str, wake: Waker) -> Self {
        let (requests, queue) = mpsc::channel();
        let (send, replies) = mpsc::channel();
        thread::spawn(move || {
            for request in queue {
                let result = fetch(package, request).map_err(|e| e.to_string());
                if send.send(result).is_err() {
                    break;
                }
                wake();
            }
        });
        Self { requests, replies, callbacks: VecDeque::new() }
    }

    pub fn get<P: Page>(
        &mut self,
        path: impl Into<String>,
        done: impl FnOnce(&mut P, Reply, &mut Api) + 'static,
    ) {
        self.requests.send(path.into()).expect("Office request worker stopped");
        self.callbacks.push_back(Box::new(move |page, result, api| done(page.model(), result, api)));
    }

    pub(crate) fn drain(&mut self, page: &mut dyn Page) -> bool {
        let mut changed = false;
        while let Ok(result) = self.replies.try_recv() {
            let done = self.callbacks.pop_front().expect("request callback");
            done(page, result, self);
            changed = true;
        }
        changed
    }

    pub fn busy(&self) -> bool {
        !self.callbacks.is_empty()
    }
}

pub(super) fn request(path: &str) -> Result<(u16, BufReader<TcpStream>), Box<dyn Error>> {
    let config = std::env::current_exe()?.with_file_name("connection.json");
    let connection: Value =
        serde_json::from_slice(&fs::read(config).map_err(|e| format!("Cannot read connection.json: {e}"))?)?;
    let port =
        connection["port"].as_u64().and_then(|p| u16::try_from(p).ok()).ok_or("Invalid desktop port")?;
    let token = connection["token"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or("Invalid desktop token")?;
    if !path.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("Expected a URL-encoded path".into());
    }
    let timeout = Duration::from_secs(60);
    let mut stream = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(3))
        .map_err(|e| format!("Cannot reach Office on port {port}: {e}"))?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    write!(
        stream,
        "GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    )?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let status = line.split_whitespace().nth(1).ok_or("Missing HTTP status")?.parse()?;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err("Missing HTTP headers".into());
        }
        if line == "\r\n" {
            return Ok((status, reader));
        }
    }
}

fn fetch(package: &str, req: String) -> Result<Value, Box<dyn Error>> {
    let path = format!("/api/{package}/{}", req.trim_start_matches('/'));
    let (status, mut reader) = request(&path)?;
    let mut body = String::new();
    reader.read_to_string(&mut body)?;
    if !(200..300).contains(&status) {
        let message = serde_json::from_str::<Value>(&body).unwrap_or_default();
        let detail = message["error"].as_str().unwrap_or(&body);
        return Err(format!("HTTP {status}: {detail}").into());
    }
    if status == 204 {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_str(&body)?)
}
