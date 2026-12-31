//! Kopuz's service, for as long as a phone needs it.
//!
//! The service runs while an app is subscribed to its events and goes by itself soon after. So it is started when
//! a phone asks for something, one subscription keeps it, and that is let go when nothing was asked for a while.
//! With the KYopuz app open it is the app's own service, and nothing is started here.

use std::{
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, bail};
use http_body_util::BodyExt as _;
use serde_json::json;

use crate::{grpc::Client, jellyfin, jellyfin::Login, lyricfiles, versions, win};

/// How long the service stays after the last thing a phone asked it.
const REST: Duration = Duration::from_secs(5 * 60);
const START: Duration = Duration::from_secs(20);
/// The folders and the login seldom change.
const KNOWN: Duration = Duration::from_secs(10 * 60);

pub struct Library {
    pipe: String,
    live: tokio::sync::Mutex<Option<Client>>,
    busy: AtomicUsize,
    used: Mutex<Instant>,
    known: Mutex<Option<(Instant, Arc<Known>)>>,
}

/// What it takes to find a song's file.
pub struct Known {
    pub roots: Vec<PathBuf>,
    pub login: Option<Login>,
}

/// One thing a phone is being given; the service stays at least that long.
pub struct Busy(Arc<Library>);

impl Drop for Busy {
    fn drop(&mut self) {
        *self.0.used.lock().unwrap() = Instant::now();
        self.0.busy.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Library {
    pub fn new(pipe: String) -> Arc<Self> {
        Arc::new(Self {
            pipe,
            live: tokio::sync::Mutex::new(None),
            busy: AtomicUsize::new(0),
            used: Mutex::new(Instant::now()),
            known: Mutex::new(None),
        })
    }

    pub fn busy(self: &Arc<Self>) -> Busy {
        self.busy.fetch_add(1, Ordering::Relaxed);
        Busy(self.clone())
    }

    /// The service, started if it has to be. Whoever comes meanwhile waits for the same start.
    pub async fn reach(self: &Arc<Self>) -> Result<Client> {
        let mut live = self.live.lock().await;
        if let Some(client) = &*live {
            return Ok(client.clone());
        }
        let client = match self.connect().await {
            Ok(client) => client,
            Err(_) => self.start().await?,
        };
        let mut events = client.events().await?;
        *self.used.lock().unwrap() = Instant::now();
        *live = Some(client.clone());
        let library = self.clone();
        tokio::spawn(async move {
            let mut look = tokio::time::interval(Duration::from_secs(60));
            loop {
                tokio::select! {
                    // Nothing in them is for us; they end when the service does.
                    event = events.frame() => if !matches!(event, Some(Ok(_))) { break },
                    _ = look.tick() => if library.idle() { break },
                }
            }
            *library.live.lock().await = None;
        });
        Ok(client)
    }

    fn idle(&self) -> bool {
        self.busy.load(Ordering::Relaxed) == 0 && self.used.lock().unwrap().elapsed() > REST
    }

    async fn connect(&self) -> Result<Client> {
        let client = Client::connect(&self.pipe, &[]).await?;
        // Any program can open a pipe by that name first.
        let pid = client.server_pid;
        let ours = move || versions::services().contains(&pid) || win::exe_path(pid).is_some_and(|exe| service().is_some_and(|own| versions::norm_path(&own) == versions::norm_path(exe.as_ref())));
        if !tokio::task::spawn_blocking(ours).await? {
            bail!("Kopuz's pipe belongs to another program (pid {pid})");
        }
        Ok(client)
    }

    async fn start(&self) -> Result<Client> {
        let root = versions::root()?;
        // Not while a version changes or a library is put back; the app that starts then brings its own service.
        let held = tokio::task::spawn_blocking({
            let root = root.clone();
            move || versions::hold_library(&root)
        })
        .await?;
        if held.is_none() {
            bail!("KYopuz is changing its version; try again in a moment");
        }
        let app = tokio::task::spawn_blocking(move || versions::running(&root).is_some()).await?;
        if !app && self.connect().await.is_err() {
            let exe = tokio::task::spawn_blocking(placed).await?.filter(|exe| exe.is_file()).context("Kopuz's service is not installed")?;
            let mut service = Command::new(&exe);
            service
                .args(["--socket", &self.pipe, "--exit-with-app"])
                // Else it tells Discord of a paused song; the app, if it comes, sends its own card.
                .env("KOPUZ_CONFIG_DISCORD_PRESENCE", "false")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if let Some(dir) = exe.parent() {
                service.current_dir(dir);
            }
            win::hidden(&mut service).spawn().with_context(|| format!("start {}", exe.display()))?;
        }
        drop(held);
        let t0 = Instant::now();
        loop {
            match self.connect().await {
                Ok(client) => return Ok(client),
                Err(e) if t0.elapsed() > START => return Err(e.context("Kopuz's service did not answer")),
                Err(_) => tokio::time::sleep(Duration::from_millis(40)).await,
            }
        }
    }

    /// The folders and the login. The service is asked when it is there anyway or when nothing is known yet, so
    /// that a phone playing on through its list does not wake it for every song.
    pub async fn known(self: &Arc<Self>, again: bool) -> Result<Arc<Known>> {
        let have = self.known.lock().unwrap().clone();
        if let Some((at, known)) = have {
            let fresh = at.elapsed() < if again { Duration::from_secs(10) } else { KNOWN };
            if fresh || (!again && self.live.lock().await.is_none()) {
                return Ok(known);
            }
        }
        let client = self.reach().await?;
        let nothing = json!({});
        let (config, sources) = tokio::try_join!(client.call("GetConfig", &nothing), client.call("GetSources", &nothing))?;
        let known = Arc::new(Known { roots: lyricfiles::roots_from_config(&config), login: jellyfin::login_for(&sources) });
        *self.known.lock().unwrap() = Some((Instant::now(), known.clone()));
        Ok(known)
    }
}

/// The same from where it may listen without Windows' firewall asking again.
fn placed() -> Option<PathBuf> {
    let own = service()?;
    let (root, dir) = (versions::root().ok()?, own.parent()?.to_path_buf());
    let ours = versions::norm_path(&dir).starts_with(&format!("{}\\app\\", versions::norm_path(&root)));
    Some(if ours { versions::service(&root, &dir) } else { own })
}

/// The service of the version this program belongs to, which is the one the app was last opened in.
fn service() -> Option<PathBuf> {
    match std::env::var_os("KOPUZD").filter(|exe| !exe.is_empty()) {
        Some(exe) => Some(exe.into()),
        None => Some(std::env::current_exe().ok()?.with_file_name("kopuzd.exe")),
    }
}
