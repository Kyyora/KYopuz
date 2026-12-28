//! The listener and what it answers. One port takes both of the phone's languages: gRPC for the library, which goes
//! through to Kopuz's service byte for byte, and plain HTTP for songs, lyric files and what was played.

use std::{
    collections::HashMap,
    convert::Infallible,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::Result;
use http_body_util::{BodyExt as _, Empty, Full, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode, Version,
    body::{Bytes, Frame, Incoming},
    header::{self, HeaderValue},
    service::service_fn,
};
use hyper_util::{
    rt::{TokioExecutor, TokioIo, TokioTimer},
    server::conn::auto,
};
use prost::Message as _;
use serde_json::{Value, json};
use tokio::{net::TcpStream, sync::Notify};
use tower::{Service as _, ServiceExt as _};

use super::{library::Library, net, plays::Plays, settings, songs, take_place};
use crate::{store, versions};

/// Where our own settings page asks who is connected.
pub const STATE: &str = "/v1/phone";
const KOPUZ: &str = "/kopuz.v1.Kopuz/";
const INFO: &str = "/kmh.bridge.v1.Bridge/Info";
const GRPC: &str = "application/grpc";
/// The oldest phone app this still answers.
const OLDEST_APP: &str = "1.0.0";
/// What stays with the person at this PC: what puts programs on it, changes its settings, has to do with sign-ins
/// or deletes files. Everybody in the owner's network gets here without a password, and the phone app needs none
/// of these. A star at the end stands for any more letters.
const HERE_ONLY: &[&str] = &[
    "Install*", "Uninstall*", "RunPluginAction", "EditConfig", "SetDownloaderSettings", "SetFrontendPrefs", "OpenListenLink",
    "GetBrowser*", "ImportBrowserSession", "Authenticate*", "ConnectIntegrationFromBrowser", "SetIntegrationSettings",
    "ClearIntegration", "ActOnIntegration", "UpsertSource", "DeleteSource", "SetSourceSettings", "BrowseSource",
    "CheckSourceDraft", "ProbeSourceDraft", "ProvisionCredentials", "LoginSource", "ClearCredentials", "Hub*", "CreateHub*",
    "ImportHub*", "ExportHub*", "GetHubAccountKeyStatus", "SubmitCommunityTheme", "DeleteTracks", "DeleteAlbum", "UploadTrack", "UploadAlbum",
];

fn here_only(call: &str) -> bool {
    HERE_ONLY.iter().any(|name| name.strip_suffix('*').map_or(call == *name, |start| call.starts_with(start)))
}

pub type Problem = Box<dyn std::error::Error + Send + Sync>;
pub type Body = UnsyncBoxBody<Bytes, Problem>;

pub struct Phones {
    pub library: Arc<Library>,
    pub songs: songs::Songs,
    plays: Plays,
    /// How many connections each device has, and when it last had one.
    seen: Mutex<HashMap<IpAddr, (usize, Instant)>>,
}

pub fn log(level: &str, text: &str) {
    store::append_log("phone", level, text);
}

/// `phone serve`: listens on the Tailscale address for as long as there is one, and on nothing else.
pub async fn serve(socket: String, at: Option<SocketAddr>) -> Result<i32> {
    let settings = settings();
    if !settings.on && at.is_none() {
        return Ok(0);
    }
    let Some(_place) = take_place(&socket) else {
        eprintln!("the phone connection runs already");
        return Ok(0);
    };
    let phones = Arc::new(Phones {
        library: Library::new(socket),
        songs: songs::Songs::default(),
        plays: Plays::begin(),
        seen: Mutex::default(),
    });
    if let Some(at) = at {
        let listener = tokio::net::TcpListener::bind(at).await?;
        println!("{}", json!({ "address": listener.local_addr()?.to_string() }));
        loop {
            let (stream, from) = listener.accept().await?;
            tokio::spawn(connection(phones.clone(), stream, from));
        }
    }
    let bell = Arc::new(Notify::new());
    net::watch(bell.clone());
    let mut patience = Duration::from_secs(2);
    loop {
        let Some(ip) = net::tailscale() else {
            log("info", "waiting for Tailscale");
            bell.notified().await;
            continue;
        };
        let listener = match tokio::net::TcpListener::bind((ip, settings.port)).await {
            Ok(listener) => listener,
            Err(e) => {
                // An address that has just come takes no listener yet, and another program may have the port.
                log("warn", &format!("port {} can't be used: {e}", settings.port));
                let _ = tokio::time::timeout(patience, bell.notified()).await;
                patience = (patience * 2).min(Duration::from_secs(300));
                continue;
            }
        };
        patience = Duration::from_secs(2);
        log("info", &format!("ready for phones, version {}", env!("CARGO_PKG_VERSION")));
        loop {
            tokio::select! {
                came = listener.accept() => match came {
                    Ok((stream, from)) if matches!(from.ip(), IpAddr::V4(ip) if net::is_tailscale(ip)) => {
                        tokio::spawn(connection(phones.clone(), stream, from));
                    }
                    Ok(_) => {}
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                },
                () = bell.notified() => if net::tailscale() != Some(ip) { break },
            }
        }
    }
}

async fn connection(phones: Arc<Phones>, stream: TcpStream, from: SocketAddr) {
    let _ = stream.set_nodelay(true);
    let here = stream.local_addr().is_ok_and(|to| to.ip() == from.ip());
    let _seen = (!here).then(|| Seen::new(phones.clone(), from.ip()));
    let answer = service_fn(move |request| {
        let phones = phones.clone();
        async move { Ok::<_, Infallible>(answer(&phones, request, here).await) }
    });
    let mut server = auto::Builder::new(TokioExecutor::new());
    server.http1().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(300));
    // A phone that went out of reach says no goodbye. Without this its event stream would keep the service.
    server.http2().timer(TokioTimer::new()).keep_alive_interval(Duration::from_secs(60)).keep_alive_timeout(Duration::from_secs(20));
    let _ = server.serve_connection(TokioIo::new(stream), answer).await;
}

struct Seen(Arc<Phones>, IpAddr);

impl Seen {
    fn new(phones: Arc<Phones>, ip: IpAddr) -> Self {
        phones.seen.lock().unwrap().entry(ip).or_insert((0, Instant::now())).0 += 1;
        Self(phones, ip)
    }
}

impl Drop for Seen {
    fn drop(&mut self) {
        if let Some(one) = self.0.seen.lock().unwrap().get_mut(&self.1) {
            *one = (one.0.saturating_sub(1), Instant::now());
        }
    }
}

async fn answer(phones: &Arc<Phones>, request: Request<Incoming>, here: bool) -> Response<Body> {
    if !by_address(&request) {
        return plain(StatusCode::FORBIDDEN, "unknown host");
    }
    let path = request.uri().path().to_string();
    let method = request.method().clone();
    // A web page can't send this type to another place without asking first, and nobody here answers that.
    let grpc = request.headers().get(header::CONTENT_TYPE).is_some_and(|kind| kind.as_bytes().starts_with(GRPC.as_bytes()));
    if let Some(call) = path.strip_prefix(KOPUZ).filter(|_| grpc) {
        if here_only(call) {
            return grpc_error(7, "only at the PC itself");
        }
        return forward(phones, request).await;
    }
    if path == INFO && grpc {
        return info();
    }
    let read = method == Method::GET || method == Method::HEAD;
    if let Some(key) = path.strip_prefix("/v1/audio/").filter(|_| read) {
        return songs::audio(phones, &decode(key), &request).await;
    }
    if let Some(key) = path.strip_prefix("/v1/lyrics/files/").filter(|_| read) {
        return songs::lyrics(phones, &decode(key), request.uri().query().unwrap_or_default()).await;
    }
    if path == "/v1/played" && method == Method::POST {
        let body = http_body_util::Limited::new(request.into_body(), 64 * 1024).collect().await;
        return match body.map_err(|_| "the body is too long").and_then(|body| phones.plays.tell(&body.to_bytes(), &phones.library)) {
            Ok(()) => respond(StatusCode::NO_CONTENT, "", empty()),
            Err(why) => plain(StatusCode::BAD_REQUEST, why),
        };
    }
    if path == STATE && here {
        return json_answer(&phones.state());
    }
    plain(StatusCode::NOT_FOUND, "not found")
}

impl Phones {
    fn state(&self) -> Value {
        let seen = self.seen.lock().unwrap();
        json!({
            "now": seen.values().filter(|(open, _)| *open > 0).count(),
            "last": seen.values().map(|(_, at)| at.elapsed().as_secs()).min(),
        })
    }
}

/// Whether the phone asked for this PC by its address or its Tailscale name. A web page that leads its own name to
/// this address is turned away here.
fn by_address<B>(request: &Request<B>) -> bool {
    let host = request.uri().host().or_else(|| {
        let host = request.headers().get(header::HOST)?.to_str().ok()?;
        Some(host.rsplit_once(':').map_or(host, |(name, _)| name))
    });
    host.is_none_or(|host| host.parse::<std::net::Ipv4Addr>().is_ok() || !host.contains('.') || host.to_ascii_lowercase().ends_with(".ts.net"))
}

/// Hands a call to Kopuz's service and its answer back, each as it comes: also the ones that stream.
async fn forward(phones: &Arc<Phones>, request: Request<Incoming>) -> Response<Body> {
    let busy = phones.library.busy();
    let mut channel = match phones.library.reach().await {
        Ok(client) => client.channel(),
        Err(e) => {
            log("warn", &format!("the library: {e:#}"));
            return grpc_error(14, &format!("{e:#}"));
        }
    };
    let (mut head, body) = request.into_parts();
    let path = head.uri.path_and_query().map_or("/", |path| path.as_str());
    let Ok(uri) = format!("http://kopuz.pipe{path}").parse() else { return grpc_error(3, "no such call") };
    head.uri = uri;
    head.version = Version::HTTP_2;
    head.headers.remove(header::AUTHORIZATION);
    head.headers.remove(header::HOST);
    let sent = match channel.ready().await {
        Ok(ready) => ready.call(Request::from_parts(head, tonic::body::boxed(body))).await,
        Err(e) => Err(e),
    };
    match sent {
        Ok(answer) => answer.map(|body| {
            // The service stays for as long as this goes on.
            body.map_frame(move |frame| {
                let _ = &busy;
                frame
            })
            .map_err(Problem::from)
            .boxed_unsync()
        }),
        Err(e) => grpc_error(14, &format!("Kopuz's service is gone: {e}")),
    }
}

/// Which versions the phone talks to. The phone app knows this call by the old program's name.
fn info() -> Response<Body> {
    #[derive(Clone, PartialEq, prost::Message)]
    struct Info {
        #[prost(string, tag = "1")]
        bridge_version: String,
        #[prost(string, tag = "2")]
        kopuz_version: String,
        #[prost(string, tag = "3")]
        min_app_version: String,
    }
    let said = Info {
        bridge_version: env!("CARGO_PKG_VERSION").to_string(),
        kopuz_version: versions::own_info().map(|info| info.kopuz.to_string()).unwrap_or_default(),
        min_app_version: OLDEST_APP.to_string(),
    }
    .encode_to_vec();
    let mut data = vec![0u8];
    data.extend((said.len() as u32).to_be_bytes());
    data.extend(said);
    let mut end = hyper::HeaderMap::new();
    end.insert("grpc-status", HeaderValue::from_static("0"));
    let frames = [Ok(Frame::data(Bytes::from(data))), Ok(Frame::trailers(end))];
    respond(StatusCode::OK, GRPC, http_body_util::StreamBody::new(futures_util::stream::iter(frames)).boxed_unsync())
}

// ---- answers ---------------------------------------------------------------

pub fn empty() -> Body {
    Empty::new().map_err(|never| match never {}).boxed_unsync()
}

fn full(text: impl Into<Bytes>) -> Body {
    Full::new(text.into()).map_err(|never| match never {}).boxed_unsync()
}

fn respond(status: StatusCode, kind: &'static str, body: Body) -> Response<Body> {
    let mut answer = Response::new(body);
    *answer.status_mut() = status;
    if !kind.is_empty() {
        answer.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    }
    answer
}

pub fn plain(status: StatusCode, text: &str) -> Response<Body> {
    respond(status, "text/plain; charset=utf-8", full(text.replace(['\r', '\n'], " ")))
}

pub fn json_answer(value: &Value) -> Response<Body> {
    let mut answer = respond(StatusCode::OK, "application/json; charset=utf-8", full(value.to_string()));
    answer.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer
}

fn grpc_error(code: u32, text: &str) -> Response<Body> {
    let mut answer = respond(StatusCode::OK, GRPC, empty());
    answer.headers_mut().insert("grpc-status", code.into());
    let text: String = text.bytes().map(|b| if (0x20..0x7f).contains(&b) && b != b'%' { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
    if let Ok(text) = HeaderValue::from_str(&text) {
        answer.headers_mut().insert("grpc-message", text);
    }
    answer
}

/// Undoes `%XX`; a plus stays a plus.
pub fn decode(text: &str) -> String {
    let (bytes, mut out, mut i) = (text.as_bytes(), Vec::with_capacity(text.len()), 0);
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
        if bytes[i] == b'%'
            && let (Some(high), Some(low)) = (hex(i + 1), hex(i + 2))
        {
            out.push((high * 16 + low) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_that_is_not_this_pc_s_is_turned_away() {
        let from = |host: &str| by_address(&Request::builder().uri("/v1/played").header("host", host).body(()).unwrap());
        for yes in ["100.108.1.2:8787", "100.108.1.2", "my-pc:8787", "my-pc.tail1234.ts.net:8787"] {
            assert!(from(yes), "{yes}");
        }
        assert!(!from("evil.example:8787"));
        assert!(!from("evil.example"));
        // gRPC names it in the address itself.
        assert!(!by_address(&Request::builder().uri("http://evil.example/x").body(()).unwrap()));
    }

    #[test]
    fn what_belongs_to_the_pc_is_refused_and_what_the_app_uses_is_not() {
        for no in ["InstallPlugin", "EditConfig", "HubLogin", "ExportHubAccountKey", "DeleteTracks", "GetBrowserSessions"] {
            assert!(here_only(no), "{no}");
        }
        let used = "GetTracks SetFavorite Search GetTracksByKeys GetGenres GetConfig GetArtwork GetArtists GetAlbums Subscribe ReorderPlaylist \
            RenamePlaylist RemovePlaylistTrack RemoveDownload Rate MovePlaylist GetTrackWebUrl GetSearchSuggestions GetRecentlyAddedAlbums \
            GetRecentTracks GetRadioStations GetPlaylists GetLyrics GetGenreTracks GetForYou GetFavorites GetDownloads GetDiscoverRows \
            GetCatalog GetArtistTracks GetAlbumTracks DontRecommend DeletePlaylist CreatePlaylist AddPlaylistTracks GetSources GetStatus";
        for yes in used.split_whitespace() {
            assert!(!here_only(yes), "{yes}");
        }
        // A star that fits nothing any more would refuse nothing.
        let calls: Vec<String> = crate::grpc::pool().get_service_by_name(crate::grpc::SERVICE).unwrap().methods().map(|m| m.name().to_string()).collect();
        for name in HERE_ONLY {
            assert!(calls.iter().any(|call| name.strip_suffix('*').map_or(call == name, |start| call.starts_with(start))), "{name}");
        }
    }

    #[test]
    fn keys_come_back_as_they_were() {
        assert_eq!(decode("C%3A%5CMusic%5CA%20%26%20B+C.mp3"), r"C:\Music\A & B+C.mp3");
        assert_eq!(decode("caf%C3%A9%7c1"), "café|1");
        assert_eq!(decode("50%"), "50%");
        assert_eq!(decode("%zz%4"), "%zz%4");
    }

    #[tokio::test]
    async fn info_is_one_grpc_message_and_a_good_end() {
        let body = info().into_body().collect().await.unwrap();
        assert_eq!(body.trailers().unwrap()["grpc-status"], "0");
        let data = body.to_bytes();
        assert_eq!(data[0], 0);
        assert_eq!(u32::from_be_bytes(data[1..5].try_into().unwrap()) as usize, data.len() - 5);
        assert!(data.windows(5).any(|w| w == OLDEST_APP.as_bytes()));
    }
}
