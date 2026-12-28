//! The way in for the KYopuz app on an iPhone or iPad: Kopuz's library, its songs and their lyric files, for the
//! devices in the owner's Tailscale network. What the phone may ask for is in `kyopuz/docs/phone.md`.
//!
//! One small process of its own (`phone serve`), so that the phone works with the app closed too. It is made to
//! cost nothing while no phone is there: it waits for Windows to tell of a new connection or a new address and
//! never looks by itself, and Kopuz's service runs only while a phone uses it ([`library`]).

mod discord;
mod library;
mod net;
mod plays;
mod server;
mod songs;

use std::{
    fs::File,
    io::Write as _,
    net::{IpAddr, SocketAddr},
    os::windows::fs::OpenOptionsExt as _,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result};
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{grpc, reg, store, versions, win};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_NAME: &str = "KYopuz phone";
/// The port of the program before this one, which the phones already know.
const PORT: u16 = 8787;

#[derive(Subcommand)]
pub enum Cmd {
    /// Whether it is on, and how a phone gets here.
    Status,
    On {
        #[arg(long, value_name = "PIPE")]
        socket: String,
    },
    Off,
    /// Make what runs fit the saved switch and this version. The app calls it on every start.
    Keep {
        #[arg(long, value_name = "PIPE")]
        socket: String,
    },
    /// The connection itself.
    Serve {
        #[arg(long, value_name = "PIPE")]
        socket: String,
        /// Listen here instead of on the Tailscale address, whatever the switch says (tests).
        #[arg(long)]
        at: Option<SocketAddr>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Settings {
    on: bool,
    port: u16,
}

pub async fn run(cmd: Cmd) -> Result<i32> {
    match cmd {
        Cmd::Status => {}
        Cmd::On { socket } => {
            save(&Settings { on: true, ..settings() })?;
            keep(&grpc::resolve_pipe(Some(&socket))?)?;
        }
        Cmd::Off => off()?,
        Cmd::Keep { socket } => keep(&grpc::resolve_pipe(Some(&socket))?)?,
        Cmd::Serve { socket, at } => return server::serve(grpc::resolve_pipe(Some(&socket))?, at).await,
    }
    println!("{}", status().await);
    Ok(0)
}

// ---- the switch ------------------------------------------------------------

fn file() -> PathBuf {
    store::home().join("phone.json")
}

/// The saved switch. The first time it is taken over from the program before this one, so that a phone that
/// worked there goes on working.
fn settings() -> Settings {
    if let Some(saved) = std::fs::read(file()).ok().and_then(|text| serde_json::from_slice(&text).ok()) {
        return saved;
    }
    let old = std::env::var_os("APPDATA")
        .filter(|_| real())
        .and_then(|appdata| std::fs::read(PathBuf::from(appdata).join(r"kmh\bridge.json")).ok())
        .and_then(|text| serde_json::from_slice::<Value>(&text).ok())
        .unwrap_or_default();
    adopted(&old)
}

fn adopted(old: &Value) -> Settings {
    Settings {
        // Without this the phones had to prove who they are, which this one can't ask of them.
        on: old["enabled"] == true && old["allowUnauthenticated"] == true,
        port: old["port"].as_u64().and_then(|port| u16::try_from(port).ok()).filter(|port| *port != 0).unwrap_or(PORT),
    }
}

fn save(settings: &Settings) -> Result<()> {
    store::write_atomic(&file(), &serde_json::to_vec(settings)?)
}

/// Whether this is the owner's own KYopuz, and not one that is being tried out somewhere.
fn real() -> bool {
    let own = std::env::var_os("APPDATA").map(|appdata| PathBuf::from(appdata).join("KYopuz"));
    std::env::var_os("KYOPUZ_ROOT").is_none_or(|root| root.is_empty())
        && own.is_some_and(|own| versions::norm_path(&own) == versions::norm_path(&store::home()))
}

fn keep(socket: &str) -> Result<()> {
    let settings = settings();
    if !settings.on {
        return off();
    }
    if !file().is_file() {
        save(&settings)?;
    }
    let exe = std::env::current_exe().context("where is this program")?;
    if real() {
        let line = format!("\"{}\" phone serve --socket {socket}", exe.display());
        if reg::read_string(RUN, RUN_NAME).as_deref() != Some(&line) {
            reg::write_string(RUN, RUN_NAME, &line)?;
        }
    }
    let me = Holder { pid: 0, exe: versions::norm_path(&exe), socket: socket.to_string() };
    if let Some(now) = holder() {
        if now.exe == me.exe && now.socket == me.socket {
            return Ok(());
        }
        // One from another version: this one takes its place.
        stop();
    }
    let home = store::home();
    win::spawn_detached(&exe, &["--home", &home.to_string_lossy(), "phone", "serve", "--socket", socket])?;
    let t0 = Instant::now();
    while holder().is_none() && t0.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

pub fn off() -> Result<()> {
    let settings = settings();
    if settings.on || file().is_file() {
        save(&Settings { on: false, ..settings })?;
    }
    if real() {
        reg::delete_value(RUN, RUN_NAME);
    }
    stop();
    Ok(())
}

// ---- the one that runs -----------------------------------------------------

/// Who serves the phones now: written into a file that only it can hold open for writing.
#[derive(Debug, PartialEq)]
struct Holder {
    pid: u32,
    exe: String,
    socket: String,
}

fn lock_file() -> PathBuf {
    store::home().join("phone.lock")
}

/// The place of the one that runs, or None when another has it. Windows gives it back however we end.
fn take_place(socket: &str) -> Option<File> {
    std::fs::create_dir_all(store::home()).ok()?;
    const SHARE_READ: u32 = 1;
    let mut file = File::options().write(true).create(true).truncate(true).share_mode(SHARE_READ).open(lock_file()).ok()?;
    let exe = std::env::current_exe().ok()?;
    write!(file, "{}\n{}\n{socket}", std::process::id(), versions::norm_path(&exe)).ok()?;
    file.flush().ok()?;
    Some(file)
}

fn holder() -> Option<Holder> {
    holder_in(&lock_file())
}

fn holder_in(path: &Path) -> Option<Holder> {
    // Somebody who may write to it means nobody holds it.
    if !path.is_file() || File::options().append(true).open(path).is_ok() {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    Some(Holder { pid: lines.next()?.parse().ok()?, exe: lines.next()?.to_string(), socket: lines.next()?.to_string() })
}

/// The process that serves the phones. It has nothing open that a restored backup could hurt.
pub fn pid() -> Option<u32> {
    holder().map(|holder| holder.pid)
}

/// It keeps nothing that ending it could lose.
fn stop() {
    let Some(now) = holder() else { return };
    win::kill(now.pid);
    let t0 = Instant::now();
    while holder().is_some() && t0.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// `{on, tailscale, address, listening, now, last}`: `now` counts the devices that are connected and `last` the
/// seconds since one was.
async fn status() -> Value {
    let settings = settings();
    let ip = net::tailscale();
    let address = ip.map(|ip| SocketAddr::new(IpAddr::V4(ip), settings.port));
    let mut said = Value::Null;
    if settings.on && let Some(at) = address {
        // Just started, it may need a moment.
        for wait in [0, 100, 300, 600] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            said = tokio::task::spawn_blocking(move || ask(at)).await.ok().flatten().unwrap_or_default();
            if said.is_object() {
                break;
            }
        }
    }
    json!({
        "on": settings.on,
        "tailscale": ip.is_some(),
        "address": address.map(|at| at.to_string()),
        "listening": said.is_object(),
        "now": said["now"],
        "last": said["last"],
    })
}

fn ask(at: SocketAddr) -> Option<Value> {
    let net = ureq::AgentBuilder::new().timeout_connect(Duration::from_millis(500)).timeout(Duration::from_secs(2)).build();
    net.get(&format!("http://{at}{}", server::STATE)).call().ok()?.into_json().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_connection_is_taken_over_only_when_it_let_phones_in() {
        let old = json!({"enabled": true, "allowUnauthenticated": true, "port": 9000});
        assert_eq!(adopted(&old), Settings { on: true, port: 9000 });
        assert!(!adopted(&json!({"enabled": true, "allowUnauthenticated": false})).on);
        assert_eq!(adopted(&Value::Null), Settings { on: false, port: PORT });
        assert_eq!(adopted(&json!({"port": 0})).port, PORT);
    }

    #[test]
    fn only_a_file_somebody_holds_names_a_holder() {
        let path = std::env::temp_dir().join(format!("kyopuz-phone-{}.lock", crate::util::random_token()));
        assert_eq!(holder_in(&path), None);
        let mut held = File::options().write(true).create(true).truncate(true).share_mode(1).open(&path).unwrap();
        write!(held, "42\nc:\\a\\kyopuz.exe\n\\\\.\\pipe\\x").unwrap();
        let holder = holder_in(&path).unwrap();
        assert_eq!((holder.pid, holder.exe.as_str(), holder.socket.as_str()), (42, "c:\\a\\kyopuz.exe", r"\\.\pipe\x"));
        drop(held);
        assert_eq!(holder_in(&path), None);
        std::fs::remove_file(path).unwrap();
    }
}
