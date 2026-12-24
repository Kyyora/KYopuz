//! Minimal Chrome DevTools Protocol client: one page target, request/response
//! by id, every other message forwarded as an event.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, oneshot},
};
use tokio_tungstenite::tungstenite::Message;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;

#[derive(Clone)]
pub struct Cdp {
    out: mpsc::UnboundedSender<Message>,
    pending: Pending,
    next: Arc<AtomicU64>,
}

/// GET against the DevTools HTTP endpoint. It keeps the connection open, so
/// read by Content-Length instead of waiting for EOF.
pub async fn http_get(port: u16, path: &str) -> Result<String> {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(5), s.read(&mut chunk)).await??;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&buf);
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let len = head.lines().find_map(|l| {
                l.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
            });
            if let Some(len) = len.filter(|len| body.len() >= *len) {
                return Ok(body[..len].to_string());
            }
        }
    }
    let text = String::from_utf8_lossy(&buf).to_string();
    Ok(text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default())
}

pub async fn targets(port: u16) -> Result<Vec<Value>> {
    Ok(serde_json::from_str(&http_get(port, "/json/list").await?)?)
}

impl Cdp {

    pub async fn connect_url(url: &str) -> Result<(Self, mpsc::UnboundedReceiver<Value>)> {
        let (ws, _) = tokio_tungstenite::connect_async(url)
            .await
            .with_context(|| format!("websocket connect {url}"))?;
        let (mut sink, mut stream) = ws.split();
        let (out, mut out_rx) = mpsc::unbounded_channel::<Message>();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let pending: Pending = Arc::default();
        tokio::spawn(async move {
            while let Some(m) = out_rx.recv().await {
                if sink.send(m).await.is_err() {
                    break;
                }
            }
        });
        let p = pending.clone();
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                let Message::Text(t) = msg else { continue };
                let Ok(v) = serde_json::from_str::<Value>(&t) else {
                    continue;
                };
                if let Some(id) = v.get("id").and_then(Value::as_u64) {
                    if let Some(tx) = p.lock().unwrap().remove(&id) {
                        let r = match v.get("error") {
                            Some(e) => Err(anyhow!("{e}")),
                            None => Ok(v["result"].clone()),
                        };
                        let _ = tx.send(r);
                    }
                } else if ev_tx.send(v).is_err() {
                    // nobody listens for events; keep serving replies
                }
            }
            // Socket gone: fail every waiter so callers never hang.
            for (_, tx) in p.lock().unwrap().drain() {
                let _ = tx.send(Err(anyhow!("DevTools connection closed")));
            }
        });
        Ok((
            Self {
                out,
                pending,
                next: Arc::new(AtomicU64::new(1)),
            },
            ev_rx,
        ))
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.call_for(method, params, Duration::from_secs(15)).await
    }

    async fn call_for(&self, method: &str, params: Value, limit: Duration) -> Result<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.out
            .send(Message::Text(
                json!({"id": id, "method": method, "params": params}).to_string(),
            ))
            .map_err(|_| anyhow!("DevTools connection closed"))?;
        match tokio::time::timeout(limit, rx).await {
            Ok(Ok(r)) => r.with_context(|| method.to_string()),
            Ok(Err(_)) => bail!("{method}: DevTools connection closed"),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                bail!(
                    "{method}: no reply in {}s (renderer hung or gone?)",
                    limit.as_secs()
                )
            }
        }
    }

    /// Evaluate an expression, awaiting promises; returns the JSON value or the JS exception text.
    pub async fn eval(&self, expr: &str) -> Result<Value> {
        self.eval_for(expr, Duration::from_secs(15)).await
    }

    /// [`Self::eval`] with its own limit: a plugin's whole test.js is one evaluation.
    pub async fn eval_for(&self, expr: &str, limit: Duration) -> Result<Value> {
        let r = self
            .call_for(
                "Runtime.evaluate",
                json!({"expression": expr, "returnByValue": true, "awaitPromise": true}),
                limit,
            )
            .await?;
        if let Some(ex) = r.get("exceptionDetails") {
            let text = ex["exception"]["description"]
                .as_str()
                .or(ex["text"].as_str())
                .unwrap_or("exception")
                .to_string();
            bail!("{text}");
        }
        Ok(r["result"]["value"].clone())
    }

    /// Fire-and-forget evaluation (used for bridge replies and events).
    pub fn eval_nowait(&self, expr: String) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let _ = self.out.send(Message::Text(
            json!({"id": id, "method": "Runtime.evaluate", "params": {"expression": expr}})
                .to_string(),
        ));
    }
}
