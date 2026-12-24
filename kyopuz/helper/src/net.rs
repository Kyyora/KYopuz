//! `kopuz.net.fetch`: an HTTP(S) request the host makes for a plugin.
//!
//! The host sends the request, not the page, so providers that block browser CORS work and API
//! keys never pass through a third-party proxy. Only hosts the manifest declares in `network` are
//! reachable (https only, every redirect hop checked again), and responses are capped at 8 MiB.
//! `localhost` and `127.0.0.1` are the one exception: a declared loopback host may use http and a
//! port (a local AI server), and its responses are never cached on disk.
//! With `cacheTtlSec` > 0 a 2xx response may be kept under `<kmh home>\cache\net\<plugin id>`.
//! Request headers are never part of the cache key or the cache file, so API keys stay off disk.

use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    net::{SocketAddr, ToSocketAddrs},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{manifest, store};

const MAX_BODY: u64 = 8 << 20;
const MAX_REDIRECTS: usize = 3;
/// Per plugin, by file modification time (oldest go first).
const CACHE_CAP: u64 = 64 << 20;
const UA: &str = concat!("KYopuz/", env!("CARGO_PKG_VERSION"), " (+https://github.com/Kyyora/KYopuz)");

/// Where a plugin's cached responses live.
pub fn cache_dir(id: &str) -> PathBuf {
    store::home().join("cache").join("net").join(id)
}

/// A response as the plugin sees it. Also the payload of a cache file.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Response {
    status: u16,
    headers: BTreeMap<String, String>,
    body: String,
}

/// A request after validation.
struct Request {
    url: String,
    post: bool,
    headers: Vec<(String, String)>,
    body: Option<String>,
    timeout: Duration,
    ttl: u64,
}

/// Handle `net.fetch(params)` for a plugin `owner` whose manifest declares `allow`.
pub async fn fetch(owner: &str, allow: &[String], params: &Value) -> Result<Value> {
    if !manifest::valid_id(owner) {
        bail!("net.fetch: '{owner}' is not a valid plugin id");
    }
    let req = parse(params)?;
    check_url(&req.url, allow).map_err(anyhow::Error::msg)?;
    let (owner, allow) = (owner.to_string(), allow.to_vec());
    let resp = tokio::task::spawn_blocking(move || fetch_blocking(&owner, &allow, &req)).await??;
    Ok(json!({"status": resp.status, "headers": resp.headers, "body": resp.body}))
}

fn parse(p: &Value) -> Result<Request> {
    let url = p["url"]
        .as_str()
        .filter(|u| !u.is_empty())
        .context("net.fetch({url}): url must be a string")?
        .to_string();
    let post = match &p["method"] {
        Value::Null => false,
        Value::String(m) if m == "GET" => false,
        Value::String(m) if m == "POST" => true,
        other => bail!("net.fetch: method must be \"GET\" or \"POST\", not {other}"),
    };
    let body = match &p["body"] {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        _ => bail!("net.fetch: body must be a string"),
    };
    if body.is_some() && !post {
        bail!("net.fetch: body needs method \"POST\"");
    }
    let mut headers = Vec::new();
    match &p["headers"] {
        Value::Null => {}
        Value::Object(o) => {
            for (k, v) in o {
                let v = v
                    .as_str()
                    .with_context(|| format!("net.fetch: header '{k}' must be a string"))?;
                check_header(k, v)?;
                headers.push((k.clone(), v.to_string()));
            }
        }
        _ => bail!("net.fetch: headers must be an object of strings"),
    }
    let ms = match &p["timeoutMs"] {
        Value::Null => 15_000.0,
        v => v
            .as_f64()
            .context("net.fetch: timeoutMs must be a number")?,
    };
    let timeout = Duration::from_millis(ms.clamp(1_000.0, 120_000.0) as u64);
    let ttl = match &p["cacheTtlSec"] {
        Value::Null => 0,
        v => match v.as_f64() {
            Some(s) if s.is_finite() && s >= 0.0 => s as u64,
            _ => bail!("net.fetch: cacheTtlSec must be a number of seconds, 0 or more"),
        },
    };
    Ok(Request {
        url,
        post,
        headers,
        body,
        timeout,
        ttl,
    })
}

fn check_header(name: &str, value: &str) -> Result<()> {
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        bail!("net.fetch: header name '{name}' is not valid");
    }
    let lower = name.to_ascii_lowercase();
    if ["host", "content-length", "transfer-encoding", "connection"].contains(&lower.as_str()) {
        bail!("net.fetch: the host sets the '{name}' header itself");
    }
    if value.contains(['\r', '\n', '\0']) {
        bail!("net.fetch: header '{name}' contains a line break");
    }
    Ok(())
}

/// The only hosts that may use http:// or a port: a local server on this computer.
fn is_loopback(host: &str) -> bool {
    host == "localhost" || host == "127.0.0.1"
}

/// The host of `url` when it is an https URL on a host `allow` declares. Exact names match
/// themselves; `*.suffix` matches subdomains of `suffix` (not `suffix` itself). A loopback host
/// (`localhost`, `127.0.0.1`) may also use http:// and a port. The errors are what the plugin
/// sees, so they name the host and the manifest field.
pub fn check_url(url: &str, allow: &[String]) -> Result<String, String> {
    let (plain, rest) = if url
        .get(..8)
        .is_some_and(|s| s.eq_ignore_ascii_case("https://"))
    {
        (false, &url[8..])
    } else if url
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("http://"))
    {
        (true, &url[7..])
    } else {
        return Err("network: only https:// URLs can be fetched".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains(['@', '[']) {
        return Err("network: the URL must name a plain host (no user info or IP literal)".into());
    }
    let (name, port) = match authority.split_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (authority, None),
    };
    let host = name.to_ascii_lowercase();
    let well_formed = !host.is_empty()
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.');
    if !well_formed {
        return Err("network: the URL has no valid host name".into());
    }
    if port.is_some_and(|p| p.parse::<u16>().is_err()) {
        return Err("network: the port must be a number".into());
    }
    if (plain || port.is_some()) && !is_loopback(&host) {
        return Err(format!(
            "network: \"{host}\" needs https:// and no port (only localhost and 127.0.0.1 may use http:// or a port)"
        ));
    }
    let declared = allow.iter().any(|a| match a.strip_prefix("*.") {
        Some(suffix) => host.ends_with(&format!(".{suffix}")),
        None => host == *a,
    });
    if declared {
        Ok(host)
    } else {
        Err(format!(
            "network: host \"{host}\" is not declared in kopuz-plugin.json"
        ))
    }
}

/// Where a redirect's `Location` points. Only https is followed: an absolute https URL (checked
/// against `allow` on the next hop), or a path (`/...`) on the host that redirected. A path keeps
/// the scheme of the redirecting URL, so a loopback http origin stays on http.
fn redirect_target(from: &str, location: &str) -> Result<String> {
    if location
        .get(..8)
        .is_some_and(|s| s.eq_ignore_ascii_case("https://"))
    {
        return Ok(location.to_string());
    }
    if location.starts_with('/') && !location.starts_with("//") {
        let origin = &from[..from.find("://").map_or(0, |i| i + 3)];
        let authority = from[origin.len()..]
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default();
        return Ok(format!("{origin}{authority}{location}"));
    }
    bail!("network: a redirect to a non-https location is not allowed")
}

fn cache_key(req: &Request) -> String {
    let method = if req.post { "POST" } else { "GET" };
    let text = format!(
        "{method}\n{}\n{}",
        req.url,
        req.body.as_deref().unwrap_or("")
    );
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn fetch_blocking(owner: &str, allow: &[String], req: &Request) -> Result<Response> {
    // A local server's answers (a local AI model's output) are not kept on disk.
    if req.ttl == 0 || check_url(&req.url, allow).is_ok_and(|host| is_loopback(&host)) {
        return send(allow, req);
    }
    let dir = cache_dir(owner);
    let key = cache_key(req);
    let now = now_secs();
    if let Some(hit) = cache_get(&dir, &key, now) {
        return Ok(hit);
    }
    let resp = send(allow, req)?;
    if (200..300).contains(&resp.status) {
        // A cache that cannot be written must not fail the request.
        let _ = cache_put(&dir, &key, &resp, now.saturating_add(req.ttl), CACHE_CAP);
    }
    Ok(resp)
}

/// Each connect attempt gets at most this long, so an address that never answers (a host with
/// AAAA records but no IPv6 route) gives way to the next one instead of using the whole timeout.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);

/// IPv4 addresses first, then IPv6, each group in the order the system returned it. ureq tries
/// addresses in order, so an unusable AAAA record ahead of the A record costs a full timeout.
struct Ipv4First;

impl ureq::Resolver for Ipv4First {
    fn resolve(&self, netloc: &str) -> std::io::Result<Vec<SocketAddr>> {
        let mut addrs: Vec<SocketAddr> = netloc.to_socket_addrs()?.collect();
        addrs.sort_by_key(|a| !a.is_ipv4());
        Ok(addrs)
    }
}

/// The process-wide agent for requests that have at least `CONNECT_TIMEOUT` left.
/// Sharing one agent keeps ureq's connection pool: repeated calls to a host reuse
/// the TCP+TLS connection instead of doing a fresh handshake every time.
fn shared_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .redirects(0)
            .resolver(Ipv4First)
            .timeout_connect(CONNECT_TIMEOUT)
            .build()
    })
}

/// The shared agent whose connect phase is bounded by `left` itself.
///
/// ureq 2 takes the connect deadline from the agent's `timeout_connect` whenever that
/// is set and ignores the request's own `.timeout()` deadline for connecting
/// (ureq-2.12.1 `src/stream.rs` `connect_host`: `if let Some(timeout_connect) =
/// unit.agent.config.timeout_connect { ... } else { unit.deadline }`). So a request
/// with less than `CONNECT_TIMEOUT` left uses this agent, whose connect deadline is
/// `unit.deadline` — the per-request `.timeout(left)` — like the old per-request agent
/// built with `.timeout_connect(CONNECT_TIMEOUT.min(req.timeout))` did.
fn short_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .redirects(0)
            .resolver(Ipv4First)
            .build()
    })
}

fn agent_for(left: Duration) -> &'static ureq::Agent {
    if left < CONNECT_TIMEOUT {
        short_agent()
    } else {
        shared_agent()
    }
}

/// One request, following at most `MAX_REDIRECTS` redirects. ureq's own redirect following is
/// off, so every hop is checked against `allow` before it is sent.
fn send(allow: &[String], req: &Request) -> Result<Response> {
    let deadline = Instant::now() + req.timeout;
    let mut url = req.url.clone();
    let mut post = req.post;
    let mut body = req.body.clone();
    for hop in 0..=MAX_REDIRECTS {
        let host = check_url(&url, allow).map_err(anyhow::Error::msg)?;
        let left = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or_default();
        if left.is_zero() {
            bail!(
                "network: request to {host} timed out after {:?}",
                req.timeout
            );
        }
        let mut r = agent_for(left)
            .request(if post { "POST" } else { "GET" }, &url)
            .timeout(left);
        if !req
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        {
            r = r.set("User-Agent", UA);
        }
        for (k, v) in &req.headers {
            r = r.set(k, v);
        }
        let sent = match &body {
            Some(b) if post => r.send_string(b),
            _ => r.call(),
        };
        let resp = match sent {
            Ok(resp) => resp,
            // 4xx and 5xx are answers the plugin can read (404, 429 ...), not failures.
            Err(ureq::Error::Status(_, resp)) => resp,
            Err(ureq::Error::Transport(t)) => bail!("network: request to {host} failed: {t}"),
        };
        let status = resp.status();
        let location = resp.header("location").map(str::to_string);
        match location {
            Some(loc) if (300..400).contains(&status) => {
                if hop == MAX_REDIRECTS {
                    bail!("network: more than {MAX_REDIRECTS} redirects from {host}");
                }
                url = redirect_target(&url, &loc)?;
                // 301-303 turn the request into a GET, as browsers and ureq do.
                if (301..=303).contains(&status) {
                    post = false;
                    body = None;
                }
            }
            _ => return read(resp),
        }
    }
    unreachable!("the last hop returns or fails")
}

fn read(resp: ureq::Response) -> Result<Response> {
    let status = resp.status();
    let headers = ["content-type", "retry-after"]
        .into_iter()
        .filter_map(|n| resp.header(n).map(|v| (n.to_string(), v.to_string())))
        .collect();
    let mut buf = Vec::new();
    resp.into_reader()
        .take(MAX_BODY + 1)
        .read_to_end(&mut buf)
        .context("network: reading the response failed")?;
    if buf.len() as u64 > MAX_BODY {
        bail!("network: the response is larger than 8 MiB");
    }
    Ok(Response {
        status,
        headers,
        body: String::from_utf8_lossy(&buf).into_owned(),
    })
}

/// A cache file: the expiry (unix seconds) next to the response.
#[derive(Serialize, Deserialize)]
struct Stored {
    expires: u64,
    #[serde(flatten)]
    resp: Response,
}

/// The cached response for `key` if it has not expired at `now`; an expired file is deleted.
fn cache_get(dir: &Path, key: &str, now: u64) -> Option<Response> {
    let path = dir.join(format!("{key}.json"));
    let stored: Stored = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
    if stored.expires > now {
        return Some(stored.resp);
    }
    let _ = std::fs::remove_file(&path);
    None
}

/// Approximate bytes of `.json` files per cache folder. Only used to decide whether
/// `cache_put` has to scan the folder with `evict`; the value is corrected to the real
/// total whenever `evict` runs and on the first write to a folder.
static CACHE_BYTES: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();

fn cache_bytes_totals() -> &'static Mutex<HashMap<PathBuf, u64>> {
    CACHE_BYTES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Total size in bytes of the `.json` files directly in `dir`.
fn cache_bytes(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "json"))
                .filter_map(|p| std::fs::metadata(p).ok().map(|m| m.len()))
                .sum()
        })
        .unwrap_or(0)
}

fn cache_put(dir: &Path, key: &str, resp: &Response, expires: u64, cap: u64) -> Result<()> {
    let stored = Stored {
        expires,
        resp: resp.clone(),
    };
    let bytes = serde_json::to_vec(&stored)?;
    let path = dir.join(format!("{key}.json"));
    // One lock for the whole write: concurrent writers to the same folder would
    // otherwise race between updating the tracked total and evicting.
    let mut totals = cache_bytes_totals()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let total = match totals.get(dir) {
        Some(&t) => t,
        None => {
            // First write to this folder in this process: one scan to learn its size.
            let t = cache_bytes(dir);
            totals.insert(dir.to_path_buf(), t);
            t
        }
    };
    let old = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    store::write_atomic(&path, &bytes)?;
    let new_total = total.saturating_sub(old).saturating_add(bytes.len() as u64);
    if new_total > cap {
        match evict(dir, cap) {
            Ok(left) => {
                totals.insert(dir.to_path_buf(), left);
                Ok(())
            }
            Err(e) => {
                // The tracked total may now be wrong; rescan on the next write.
                totals.remove(dir);
                Err(e)
            }
        }
    } else {
        totals.insert(dir.to_path_buf(), new_total);
        Ok(())
    }
}

/// Delete the least recently modified cache files until the folder holds at most `cap` bytes.
/// Returns the number of bytes that remain.
fn evict(dir: &Path, cap: u64) -> Result<u64> {
    let mut files: Vec<(SystemTime, u64, PathBuf)> = std::fs::read_dir(dir)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| {
            let m = std::fs::metadata(&p).ok()?;
            Some((m.modified().unwrap_or(UNIX_EPOCH), m.len(), p))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    let mut remaining = total;
    files.sort_by_key(|f| f.0);
    for (_, len, path) in files {
        if total <= cap {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
            remaining -= len;
        }
    }
    Ok(remaining)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util;

    #[test]
    fn hosts_must_be_declared_https_names() {
        let allow = ["lrclib.net", "*.paxsenix.org", "localhost"].map(String::from);
        assert_eq!(
            check_url("https://LRCLIB.net/api/search?q=1", &allow).unwrap(),
            "lrclib.net"
        );
        assert_eq!(
            check_url("https://api.paxsenix.org/x", &allow).unwrap(),
            "api.paxsenix.org"
        );
        // A declared loopback host may use http and a port; an undeclared one may not.
        assert_eq!(
            check_url("http://LOCALHOST:11434/v1/models", &allow).unwrap(),
            "localhost"
        );
        assert!(check_url("http://localhost:11434/", &["lrclib.net".to_string()]).is_err());
        // A wildcard covers subdomains only, not the bare domain or look-alikes.
        for bad in [
            "https://paxsenix.org/",
            "https://evil-paxsenix.org/",
            "https://paxsenix.org.evil.com/",
            "https://.paxsenix.org/",
            "http://lrclib.net/",
            "http://api.paxsenix.org/",
            "https://lrclib.net:8443/",
            "https://user@lrclib.net/",
            "http://127.0.0.1:11434/",
            "http://localhost.evil.com/",
        ] {
            assert!(check_url(bad, &allow).is_err(), "{bad} must be refused");
        }
        assert_eq!(
            check_url("https://example.com/", &allow).unwrap_err(),
            "network: host \"example.com\" is not declared in kopuz-plugin.json"
        );
    }

    #[test]
    fn cache_serves_fresh_entries_and_evicts_oldest_over_cap() {
        let dir = std::env::temp_dir().join(format!("kyopuz-net-test-{}", util::random_token()));
        let resp = |n: usize| Response {
            status: 200,
            headers: BTreeMap::new(),
            body: "x".repeat(n),
        };
        cache_put(&dir, "a", &resp(10), 100, CACHE_CAP).unwrap();
        assert_eq!(cache_get(&dir, "a", 99).map(|r| r.body.len()), Some(10));
        assert!(
            cache_get(&dir, "a", 100).is_none(),
            "expired at its expiry time"
        );

        cache_put(&dir, "old", &resp(1000), u64::MAX, CACHE_CAP).unwrap();
        cache_put(&dir, "new", &resp(1000), u64::MAX, CACHE_CAP).unwrap();
        let old = dir.join("old.json");
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_000_000))
            .unwrap();
        // Two files do not fit under 1500 bytes; the older one goes.
        evict(&dir, 1500).unwrap();
        assert!(!old.exists() && dir.join("new.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_put_evicts_only_when_tracked_bytes_exceed_cap() {
        let dir = std::env::temp_dir().join(format!("kyopuz-net-cap-test-{}", util::random_token()));
        let resp = |n: usize| Response {
            status: 200,
            headers: BTreeMap::new(),
            body: "x".repeat(n),
        };
        const CAP: u64 = 1000;

        // Two small writes fit: the folder is not scanned/evicted and nothing is deleted.
        cache_put(&dir, "a", &resp(100), u64::MAX, CAP).unwrap();
        cache_put(&dir, "b", &resp(100), u64::MAX, CAP).unwrap();
        assert!(dir.join("a.json").exists() && dir.join("b.json").exists());
        assert!(cache_bytes(&dir) <= CAP);

        // Make "a" clearly the oldest so eviction order is deterministic.
        std::fs::File::options()
            .write(true)
            .open(dir.join("a.json"))
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_000_000))
            .unwrap();

        // A write that pushes the tracked total over the cap evicts down to the cap.
        cache_put(&dir, "big", &resp(700), u64::MAX, CAP).unwrap();
        let total = cache_bytes(&dir);
        assert!(total <= CAP, "folder holds {total} bytes, cap is {CAP}");
        assert!(dir.join("big.json").exists(), "the newest entry stays");
        assert!(!dir.join("a.json").exists(), "the oldest entry is evicted");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
