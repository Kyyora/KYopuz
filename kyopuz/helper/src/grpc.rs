//! Kopuz's gRPC API over its named pipe, driven dynamically from the proto
//! descriptors so every RPC is reachable as JSON without hand-written glue.

use std::{
    collections::HashSet,
    str::FromStr,
    sync::{Arc, OnceLock, RwLock},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail};
use futures_util::StreamExt;
use prost::Message;
use prost_reflect::{
    DescriptorPool, DynamicMessage, MessageDescriptor, MethodDescriptor, SerializeOptions,
};
use serde_json::Value;
use tokio::sync::mpsc;
use tower::{Service as _, ServiceExt as _};
use tonic::{
    Status,
    codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder},
    transport::Channel,
};

const FDS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/kopuz_fds.bin"));
pub const SERVICE: &str = "kopuz.v1.Kopuz";

pub fn pool() -> &'static DescriptorPool {
    static EMBEDDED: OnceLock<DescriptorPool> = OnceLock::new();
    EMBEDDED.get_or_init(|| DescriptorPool::decode(FDS).expect("embedded descriptor set"))
}

pub fn method(name: &str) -> Result<MethodDescriptor> {
    let svc = pool()
        .get_service_by_name(SERVICE)
        .context("service descriptor")?;
    svc.methods()
        .find(|m| m.name() == name)
        .ok_or_else(|| anyhow!("unknown Kopuz API method '{name}'"))
}

/// `--socket`, else `KOPUZ_SOCKET`, else this user's default pipe.
pub fn resolve_pipe(socket: Option<&str>) -> Result<String> {
    let raw = match socket {
        Some(s) => s.to_string(),
        None => match std::env::var("KOPUZ_SOCKET") {
            Ok(s) if !s.trim().is_empty() => s,
            _ => return default_pipe(),
        },
    };
    Ok(pipe_name(&raw))
}
/// A full `\\.\pipe\...` name is used as is; anything else is flattened the way
/// Kopuz's own `pipe::name` does (separators become `-`, prefixed with the pipe
/// root), so a bare `KOPUZ_SOCKET=my-pipe` still resolves to the right name.
fn pipe_name(socket: &str) -> String {
    if socket.starts_with(r"\\.\pipe\") {
        socket.to_string()
    } else {
        format!(r"\\.\pipe\{}", socket.replace(['\\', '/', ':'], "-"))
    }
}

/// This user's Kopuz pipe: `\\.\pipe\kopuz-<SID>`.
pub fn default_pipe() -> Result<String> {
    Ok(format!(
        r"\\.\pipe\kopuz-{}",
        crate::win::current_user_sid()?
    ))
}

pub fn to_json(msg: &DynamicMessage) -> Result<Value> {
    let opts = SerializeOptions::new()
        .stringify_64_bit_integers(false)
        .skip_default_fields(false);
    Ok(msg.serialize_with_options(serde_json::value::Serializer, &opts)?)
}

pub fn from_json(desc: MessageDescriptor, v: &Value) -> Result<DynamicMessage> {
    let v = if v.is_null() {
        Value::Object(Default::default())
    } else {
        v.clone()
    };
    DynamicMessage::deserialize(desc.clone(), v)
        .map_err(|e| anyhow!("request does not match {}: {e}", desc.full_name()))
}

#[derive(Clone)]
struct DynCodec(MessageDescriptor);
struct DynEncoder;
struct DynDecoder(MessageDescriptor);

impl Codec for DynCodec {
    type Encode = DynamicMessage;
    type Decode = DynamicMessage;
    type Encoder = DynEncoder;
    type Decoder = DynDecoder;
    fn encoder(&mut self) -> DynEncoder {
        DynEncoder
    }
    fn decoder(&mut self) -> DynDecoder {
        DynDecoder(self.0.clone())
    }
}
impl Encoder for DynEncoder {
    type Item = DynamicMessage;
    type Error = Status;
    fn encode(&mut self, item: DynamicMessage, dst: &mut EncodeBuf<'_>) -> Result<(), Status> {
        item.encode(dst)
            .map_err(|e| Status::internal(e.to_string()))
    }
}
impl Decoder for DynDecoder {
    type Item = DynamicMessage;
    type Error = Status;
    fn decode(&mut self, src: &mut DecodeBuf<'_>) -> Result<Option<DynamicMessage>, Status> {
        DynamicMessage::decode(self.0.clone(), src)
            .map(Some)
            .map_err(|e| Status::internal(e.to_string()))
    }
}

#[derive(Clone)]
pub struct Client {
    ch: Channel,
    pub server_pid: u32,
}

impl Client {
    /// Connect to `pipe`. When `expect_pids` is non-empty, the pipe's server
    /// process must be one of them: a second Kopuz cannot bind the per-user
    /// pipe, so without this check a sandboxed session could silently talk to
    /// the user's real Kopuz.
    pub async fn connect(pipe: &str, expect_pids: &[u32]) -> Result<Self> {
        let name = pipe.to_string();
        let (pid_tx, mut pid_rx) = mpsc::unbounded_channel::<u32>();
        let ch = tonic::transport::Endpoint::from_static("http://kopuz.pipe")
            .connect_timeout(Duration::from_secs(5))
            .connect_with_connector(tower::service_fn(move |_| {
                let name = name.clone();
                let pid_tx = pid_tx.clone();
                async move {
                    let client = loop {
                        match tokio::net::windows::named_pipe::ClientOptions::new().open(&name) {
                            Ok(c) => break c,
                            Err(e) if e.raw_os_error() == Some(231) => {
                                tokio::time::sleep(Duration::from_millis(20)).await
                            }
                            Err(e) => return Err(e),
                        }
                    };
                    let _ = pid_tx.send(crate::win::pipe_server_pid(&client).unwrap_or(0));
                    Ok::<_, std::io::Error>(hyper_util::rt::TokioIo::new(client))
                }
            }))
            .await
            .with_context(|| format!("connect to Kopuz at {pipe} (is Kopuz running?)"))?;
        let server_pid = pid_rx.recv().await.unwrap_or(0);
        if !expect_pids.is_empty() && !expect_pids.contains(&server_pid) {
            bail!(
                "refusing Kopuz pipe {pipe}: served by pid {server_pid}, expected {expect_pids:?}. \
                 Another Kopuz (probably your real one) owns the pipe; close it or run without the API."
            );
        }
        Ok(Self { ch, server_pid })
    }

    pub async fn call(&self, name: &str, req: &Value) -> Result<Value> {
        let m = method(name)?;
        if m.is_client_streaming() || m.is_server_streaming() {
            bail!("'{name}' is a streaming method; not callable as a single request");
        }
        let msg = from_json(m.input(), req)?;
        let mut grpc = tonic::client::Grpc::new(self.ch.clone());
        grpc.ready()
            .await
            .map_err(|e| anyhow!("Kopuz API not ready: {e}"))?;
        let path = http::uri::PathAndQuery::from_str(&format!("/{SERVICE}/{name}"))?;
        let resp = grpc
            .unary(tonic::Request::new(msg), path, DynCodec(m.output()))
            .await
            .map_err(|s| anyhow!("{name}: {} ({:?})", s.message(), s.code()))?;
        to_json(&resp.into_inner())
    }

    /// One picture from GetArtwork (a stream of chunks): its type and bytes. None when Kopuz has none, and
    /// an error past `max` bytes, so a huge picture is never held for a plugin.
    pub async fn artwork(&self, req: &Value, max: usize) -> Result<Option<(String, Vec<u8>)>> {
        let m = method("GetArtwork")?;
        let msg = from_json(m.input(), req)?;
        let mut grpc = tonic::client::Grpc::new(self.ch.clone());
        grpc.ready()
            .await
            .map_err(|e| anyhow!("Kopuz API not ready: {e}"))?;
        let path = http::uri::PathAndQuery::from_str(&format!("/{SERVICE}/GetArtwork"))?;
        let mut stream = match grpc
            .server_streaming(tonic::Request::new(msg), path, DynCodec(m.output()))
            .await
        {
            Ok(r) => r.into_inner(),
            Err(s) if s.code() == tonic::Code::NotFound => return Ok(None),
            Err(s) => bail!("GetArtwork: {} ({:?})", s.message(), s.code()),
        };
        let mut kind = String::new();
        let mut data = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(c) => c,
                Err(s) if s.code() == tonic::Code::NotFound => return Ok(None),
                Err(s) => bail!("GetArtwork: {} ({:?})", s.message(), s.code()),
            };
            if kind.is_empty()
                && let Some(v) = chunk.get_field_by_name("content_type")
                && let Some(t) = v.as_str()
            {
                kind = t.to_string();
            }
            if let Some(v) = chunk.get_field_by_name("data")
                && let Some(b) = v.as_bytes()
            {
                data.extend_from_slice(b);
            }
            if data.len() > max {
                bail!("GetArtwork: the picture is larger than {max} bytes");
            }
        }
        Ok((!data.is_empty()).then_some((kind, data)))
    }

    async fn open_subscribe(&self) -> Result<tonic::Streaming<DynamicMessage>> {
        let m = method("Subscribe")?;
        let req = from_json(m.input(), &Value::Null)?;
        let mut grpc = tonic::client::Grpc::new(self.ch.clone());
        grpc.ready()
            .await
            .map_err(|e| anyhow!("Kopuz API not ready: {e}"))?;
        let path = http::uri::PathAndQuery::from_str(&format!("/{SERVICE}/Subscribe"))?;
        let stream = grpc
            .server_streaming(tonic::Request::new(req), path, DynCodec(m.output()))
            .await
            .map_err(|s| anyhow!("Subscribe: {}", s.message()))?
            .into_inner();
        Ok(stream)
    }

    /// The connection itself, for calls that are only passed on.
    pub fn channel(&self) -> Channel {
        self.ch.clone()
    }

    /// The event stream as it comes, unread: it keeps the service running and ends when the service does.
    pub async fn events(&self) -> Result<tonic::body::BoxBody> {
        let mut ch = self.ch.clone();
        let ask = http::Request::post(format!("http://kopuz.pipe/{SERVICE}/Subscribe"))
            .version(http::Version::HTTP_2)
            .header("content-type", "application/grpc")
            .header("te", "trailers")
            // One message without a word in it.
            .body(tonic::body::boxed(http_body_util::Full::new(hyper::body::Bytes::from_static(&[0; 5]))))?;
        let answer = ch.ready().await?.call(ask).await?;
        if let Some(code) = answer.headers().get("grpc-status").filter(|code| *code != "0") {
            bail!("Subscribe was refused ({code:?})");
        }
        Ok(answer.into_body())
    }

    /// The Subscribe event stream, skipping `to_json` for events whose name is not in `wanted`.
    pub async fn subscribe_filtered(
        &self,
        wanted: Arc<RwLock<HashSet<String>>>,
    ) -> Result<mpsc::UnboundedReceiver<Value>> {
        let mut stream = self.open_subscribe().await?;
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let env = tokio::select! {
                    () = tx.closed() => break,
                    item = stream.next() => match item {
                        Some(Ok(env)) => env,
                        _ => break,
                    }
                };
                let keep = with_event_name(&env, |name| wanted.read().unwrap().contains(name))
                    .unwrap_or(false);
                if !keep {
                    continue;
                }
                let Ok(v) = to_json(&env) else { continue };
                if tx.send(v.get("event").cloned().unwrap_or(v)).is_err() {
                    break;
                }
            }
        });
        Ok(rx)
    }
}

/// Inspect the set `oneof` field's JSON name on an `EventEnvelope` without calling `to_json`.
fn with_event_name<R>(env: &DynamicMessage, f: impl FnOnce(&str) -> R) -> Option<R> {
    let ev = env
        .fields()
        .find(|(fd, _)| fd.name() == "event")
        .and_then(|(_, v)| v.as_message())?;
    let (fd, _) = ev.fields().next()?;
    Some(f(fd.json_name()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_name_is_extracted_without_to_json() {
        let env_desc = pool().get_message_by_name("kopuz.v1.EventEnvelope").unwrap();
        let ev_desc = pool().get_message_by_name("kopuz.v1.Event").unwrap();
        let pos_desc = pool().get_message_by_name("kopuz.v1.PositionEvent").unwrap();
        let ps_desc = pool().get_message_by_name("kopuz.v1.PlayerState").unwrap();

        let empty = DynamicMessage::new(env_desc.clone());
        assert_eq!(with_event_name(&empty, str::to_owned), None);

        let mut pos_ev = DynamicMessage::new(ev_desc.clone());
        pos_ev.set_field_by_name(
            "position",
            prost_reflect::Value::Message(DynamicMessage::new(pos_desc)),
        );
        let mut pos_env = DynamicMessage::new(env_desc.clone());
        pos_env.set_field_by_name("event", prost_reflect::Value::Message(pos_ev));
        assert_eq!(
            with_event_name(&pos_env, str::to_owned),
            Some("position".into())
        );

        let mut ps_ev = DynamicMessage::new(ev_desc);
        ps_ev.set_field_by_name(
            "player_state",
            prost_reflect::Value::Message(DynamicMessage::new(ps_desc)),
        );
        let mut ps_env = DynamicMessage::new(env_desc);
        ps_env.set_field_by_name("event", prost_reflect::Value::Message(ps_ev));
        assert_eq!(
            with_event_name(&ps_env, str::to_owned),
            Some("playerState".into())
        );

        let wanted: HashSet<String> = ["playerState".to_string()].into_iter().collect();
        assert_eq!(with_event_name(&ps_env, |n| wanted.contains(n)), Some(true));
        assert_eq!(
            with_event_name(&pos_env, |n| wanted.contains(n)),
            Some(false)
        );
    }
}
