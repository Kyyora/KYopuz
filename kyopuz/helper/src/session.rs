//! One attached page: injects the SDK runtime, loads plugins, answers the
//! plugins' bridge calls (permission-checked), forwards Kopuz events, hot
//! reloads changed plugins and gates privileged page capabilities (zoom).
//!
//! Enforcement boundary: every call that leaves the page goes through
//! `handle()`, which checks the calling plugin's token and its declared
//! permissions. Code inside the page itself is not sandboxed (see docs/security.md).

use std::{
    collections::{HashMap, HashSet, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, SystemTime},
};

use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;

use crate::{
    cdp::Cdp,
    db, grpc, kopuzdb,
    manifest::{self, Level, Plugin},
    net, store, util,
};

const RUNTIME_SRC: &str = include_str!("../assets/runtime.js");

/// Page-side teardown run before a new host injects its runtime and by a host that is
/// stopping. `runtime.js` returns early when `window.__kmh` already exists, so without
/// this an old host's runtime would survive a handover and nothing would be injected.
pub const PAGE_CLEANUP: &str =
    "try{window.__kmh&&window.__kmh.destroy&&window.__kmh.destroy()}catch(e){};true";

/// The runtime for one page.
fn runtime_js() -> String {
    // The runtime has two more callers than a plugin, which this program does not use: their keys stay unknown.
    let (one, two) = (util::random_token(), util::random_token());
    RUNTIME_SRC
        .replace("__KMH_VERSION__", manifest::SDK_VERSION)
        .replace("__KMH_BUILD__", env!("CARGO_PKG_VERSION"))
        .replace("__KMH_STUDIO_TOKEN__", &one)
        .replace("__KMH_PANEL_TOKEN__", &two)
}

pub struct Options {
    /// Kopuz version, for manifests' `kopuz` ranges.
    pub kopuz_version: Option<String>,
    pub watch: bool,
    /// Print plugin logs to stderr.
    pub echo: bool,
    /// Load only plugins with these manifest ids (`None` = everything, as before).
    /// The lyrics window opens one host window for one plugin, so it names it here.
    pub only: Option<Vec<String>>,
    /// Session-only settings values, `(plugin id, key, value)`: the page sees
    /// `value` in place of the stored one, and a write to that key is answered
    /// with the values but never persisted (see [`Options::settings_for`] and
    /// [`Options::forces`]). Empty everywhere except the lyrics window, which
    /// keeps Lyrics+ in `panelMode = "plus"` without touching the setting the
    /// user shares with the old Kopuz app.
    pub overrides: Vec<(String, String, Value)>,
    /// Kopuz's library DB this session may read for `library.dates`. `None` for a
    /// simulated target (the playground), where every date is unknown.
    pub kopuz_db: Option<PathBuf>,
}

impl Options {
    /// The settings the page is given for `p`: the stored values with this
    /// session's overrides laid over them.
    fn settings_for(&self, p: &Plugin) -> Map<String, Value> {
        let mut values = store::settings(p);
        apply_overrides(&self.overrides, &p.manifest.id, &mut values);
        values
    }

    /// Whether this session owns `key` for plugin `id`: a write to it is dropped
    /// instead of stored, so the override cannot be undone from the page (the
    /// real setting belongs to another window, which must not see the change).
    fn forces(&self, id: &str, key: &str) -> bool {
        self.overrides
            .iter()
            .any(|(i, k, _)| i == id && k == key)
    }
}

/// Lay the overrides for `id` over `values` (one plugin's stored settings).
fn apply_overrides(
    overrides: &[(String, String, Value)],
    id: &str,
    values: &mut Map<String, Value>,
) {
    for (oid, key, value) in overrides {
        if oid == id {
            values.insert(key.clone(), value.clone());
        }
    }
}

struct Loaded {
    id: Option<String>,
    perms: Vec<String>,
    plugin: Option<Plugin>,
    /// A test has no manifest: this is the plugin under test
    /// (id, `network` hosts), which `net.fetch` uses.
    net_for: Option<(String, Vec<String>)>,
    token: String,
    hash: u64,
    events: HashSet<String>,
    settings: Map<String, Value>,
    state: String,
}

/// Page-wide view scales a plugin can set: interface zoom and text size.
#[derive(Clone, Copy, PartialEq)]
enum View {
    Zoom,
    Text,
}

impl View {
    const ALL: [View; 2] = [View::Zoom, View::Text];
    /// Page-side engine entry point in sdk/runtime.js.
    fn engine(self) -> &'static str {
        match self {
            View::Zoom => "__kmh._zoom",
            View::Text => "__kmh._text",
        }
    }
    fn api(self) -> &'static str {
        match self {
            View::Zoom => "view.setZoom",
            View::Text => "view.setTextScale",
        }
    }
}

struct Scale {
    factor: f64,
    /// Plugin that set the current factor; unloading it resets the factor.
    owner: Option<String>,
}

impl Default for Scale {
    fn default() -> Self {
        Scale {
            factor: 1.0,
            owner: None,
        }
    }
}

impl Inner {
    fn scale(&mut self, view: View) -> &mut Scale {
        match view {
            View::Zoom => &mut self.zoom,
            View::Text => &mut self.text,
        }
    }
}

struct Inner {
    /// key = plugin folder
    loaded: HashMap<PathBuf, Loaded>,
    fingerprint: u64,
    zoom: Scale,
    text: Scale,
    main_frame: String,
    contexts: HashSet<i64>,
    /// plugin id -> (error count since its last load, first error text).
    errors: HashMap<String, (usize, String)>,
    /// Plugins listening to the sound (`audio.listen`), and the listening thread while there are any.
    listeners: HashSet<String>,
    /// The plugins among them that want the fine bands.
    detailers: HashSet<String>,
    audio: Option<crate::audio::Listener>,
}

/// `(len, modified)` of a file, the stamp the watch fingerprint compares.
type Stamp = (u64, Option<SystemTime>);

/// What `fingerprint()` and `candidate_dirs()` remember between 300 ms ticks, so the
/// watcher does not re-read and re-parse state.json and every kopuz-plugin.json each tick.
#[derive(Default)]
struct FpCache {
    /// plugin folder -> (kopuz-plugin.json stamp, manifest id).
    manifests: HashMap<PathBuf, (Stamp, String)>,
    /// Last candidate directory count seen by `fingerprint()`.
    dir_count: usize,
}

#[derive(Clone)]
pub struct Session {
    pub cdp: Cdp,
    pub backend: grpc::Client,
    opts: Arc<Options>,
    inner: Arc<Mutex<Inner>>,
    fp: Arc<Mutex<FpCache>>,
    busy: Arc<tokio::sync::Mutex<()>>,
    /// Serializes view changes so a late call cannot land after a plugin's cleanup.
    views: Arc<tokio::sync::Mutex<()>>,
    /// Union of loaded plugins' event subscriptions, read by
    /// `grpc::Client::subscribe_filtered` before calling `to_json`.
    wanted_events: Arc<RwLock<HashSet<String>>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PluginStatus {
    pub id: String,
    pub dir: PathBuf,
    pub state: String,
}

fn event_permission(name: &str) -> Option<&'static str> {
    Some(match name {
        "playerState" | "position" | "queueChanged" | "buffered" | "resync" | "audioLevels" => {
            "player.read"
        }
        "libraryInvalidated" => "library.read",
        // Only the phone bridge of the earlier program sends it: a paired device's unlike reached Kopuz.
        "deviceUnfavorited" => "library.write",
        "configChanged" | "notice" | "jobProgress" | "jobFinished" | "sourceStatus" => {
            "config.read"
        }
        _ => return None,
    })
}

fn has(perms: &[String], p: &str) -> bool {
    perms.iter().any(|x| x == p || x == "api.unrestricted")
}

/// JSON text is a valid JS expression; this embeds it in an evaluate() call.
fn js(v: &Value) -> String {
    v.to_string()
}

impl Session {
    /// Inject the runtime into the page behind `cdp` and load plugins.
    pub async fn start(
        cdp: Cdp,
        mut events: mpsc::UnboundedReceiver<Value>,
        backend: grpc::Client,
        opts: Options,
    ) -> Result<(Self, tokio::task::JoinHandle<()>)> {
        let tree = cdp.call("Page.getFrameTree", json!({})).await?;
        let main_frame = tree["frameTree"]["frame"]["id"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        cdp.call("Page.enable", json!({})).await?;
        let _ = cdp.call("Inspector.enable", json!({})).await;
        // A page an older host injected still runs its runtime; tear it down first, because
        // the runtime below returns early when `window.__kmh` exists.
        let _ = cdp.eval(PAGE_CLEANUP).await;
        cdp.call("Runtime.addBinding", json!({"name": "__kmhHost"}))
            .await?;
        cdp.call("Runtime.enable", json!({})).await?;
        let rt = runtime_js();
        cdp.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source": rt}),
        )
        .await?;
        cdp.eval(&format!("{rt}\n;true")).await?;
        let s = Self {
            cdp,
            backend,
            opts: Arc::new(opts),
            inner: Arc::new(Mutex::new(Inner {
                loaded: HashMap::new(),
                fingerprint: 0,
                zoom: Scale::default(),
                text: Scale::default(),
                main_frame,
                contexts: HashSet::new(),
                errors: HashMap::new(),
                listeners: HashSet::new(),
                detailers: HashSet::new(),
                audio: None,
            })),
            fp: Arc::default(),
            busy: Arc::default(),
            views: Arc::default(),
            wanted_events: Arc::default(),
        };
        // Contexts that existed before we attached are not reloads.
        while let Ok(ev) = events.try_recv() {
            if ev["method"] == "Runtime.executionContextCreated"
                && let Some(id) = ev["params"]["context"]["id"].as_i64()
            {
                s.inner.lock().unwrap().contexts.insert(id);
            }
        }
        // Start answering plugin calls before loading: activation may await the host.
        let runner = s.clone();
        let task = tokio::spawn(async move { runner.run(events).await });
        s.reconcile().await;
        Ok((s, task))
    }

    async fn run(
        self,
        mut ev: mpsc::UnboundedReceiver<Value>,
    ) {
        let mut backend_ev = self.backend.subscribe_filtered(Arc::clone(&self.wanted_events)).await.ok();
        // One plugin beside a playing song: its files change with an update, its settings from here.
        let watch_every = if self.opts.only.is_some() {
            Duration::from_secs(3)
        } else {
            Duration::from_millis(300)
        };
        let mut tick = tokio::time::interval(watch_every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                m = ev.recv() => match m {
                    Some(m) => self.on_cdp(m),
                    None => break,
                },
                e = async { match backend_ev.as_mut() { Some(r) => r.recv().await, None => std::future::pending().await } } => match e {
                    Some(v) => self.forward(v),
                    None => {
                        self.log("kmh", "warn", "Kopuz event stream ended; plugins stop receiving events");
                        backend_ev = None;
                    }
                },
                _ = tick.tick() => {
                    if self.opts.watch {
                        let many_dirs = self.fp.lock().unwrap().dir_count > 2;
                        let changed = if many_dirs {
                            let s = self.clone();
                            tokio::task::spawn_blocking(move || s.changed_on_disk())
                                .await
                                .unwrap_or(false)
                        } else {
                            self.changed_on_disk()
                        };
                        if changed {
                            self.spawn_reconcile();
                        }
                    }
                }
            }
        }
    }

    fn spawn_reconcile(&self) {
        let s = self.clone();
        tokio::spawn(async move { s.reconcile().await });
    }

    fn on_cdp(&self, m: Value) {
        let p = &m["params"];
        match m["method"].as_str().unwrap_or("") {
            "Runtime.bindingCalled" if p["name"] == "__kmhHost" => {
                if let Some(payload) = p["payload"].as_str() {
                    self.handle(payload);
                }
            }
            "Runtime.executionContextCreated" => {
                let ctx = &p["context"];
                let id = ctx["id"].as_i64().unwrap_or(-1);
                let mut g = self.inner.lock().unwrap();
                let is_main = ctx["auxData"]["isDefault"] == true
                    && ctx["auxData"]["frameId"] == g.main_frame.as_str();
                if is_main && g.contexts.insert(id) {
                    // The page reloaded (or the renderer restarted): every plugin is gone.
                    for l in g.loaded.values_mut() {
                        l.hash = 0;
                        l.token.clear();
                        l.events.clear();
                    }
                    self.sync_wanted_events(&g);
                    g.zoom = Scale::default();
                    g.text = Scale::default();
                    drop(g);
                    self.log("kmh", "info", "page reloaded; re-loading plugins");
                    self.spawn_reconcile();
                }
            }
            "Inspector.targetCrashed" => self.log(
                "kmh",
                "error",
                "the Kopuz page crashed; plugins reload when it comes back",
            ),
            _ => {}
        }
    }

    /// Rebuild the pre-JSON `Subscribe` filter set from the loaded plugins.
    /// Callers must hold `self.inner` so lock order is always `inner` -> `wanted_events`.
    fn sync_wanted_events(&self, g: &Inner) {
        let mut w = self.wanted_events.write().unwrap();
        w.clear();
        for l in g.loaded.values() {
            w.extend(l.events.iter().cloned());
        }
    }

    /// Start or stop one plugin's listening; the thread runs while any plugin listens.
    /// `detail`: the fine bands of the frequency view come along, while any plugin asks for them.
    fn audio_listen(&self, id: &str, on: bool, detail: bool) {
        let mut g = self.inner.lock().unwrap();
        if on {
            g.listeners.insert(id.to_string());
        } else {
            g.listeners.remove(id);
        }
        if on && detail {
            g.detailers.insert(id.to_string());
        } else {
            g.detailers.remove(id);
        }
        if g.listeners.is_empty() {
            g.audio = None;
        } else if g.audio.is_none() {
            let send = self.clone();
            let fail = self.clone();
            let who = id.to_string();
            g.audio = Some(crate::audio::listen(
                self.backend.server_pid,
                move |lv| {
                    let mut levels = json!({ "b": lv.bands.to_vec(), "low": lv.low });
                    if let Some(f) = &lv.fine {
                        levels["f"] = json!(f);
                    }
                    send.forward(json!({ "audioLevels": levels }));
                },
                move |e| fail.log(&who, "warn", &format!("sound visualizer: {e}")),
            ));
        }
        let detail = !g.detailers.is_empty();
        if let Some(a) = &g.audio {
            a.set_detail(detail);
        }
    }

    /// Kopuz event -> subscribed plugins.
    fn forward(&self, v: Value) {
        let Some((name, payload)) = v.as_object().and_then(|o| o.iter().next()) else {
            return;
        };
        let wanted = self
            .inner
            .lock()
            .unwrap()
            .loaded
            .values()
            .any(|l| l.events.contains(name.as_str()));
        if wanted {
            self.cdp.eval_nowait(format!(
                "window.__kmh&&__kmh._event({},{})",
                js(&json!(name)),
                js(payload)
            ));
        }
    }

    pub fn log(&self, plugin: &str, level: &str, text: &str) {
        if plugin != "kmh" {
            store::append_log(plugin, level, text);
        }
        if self.opts.echo {
            eprintln!("[{plugin}] {level}: {text}");
        }
        if level == "error" && plugin != "kmh" {
            let mut g = self.inner.lock().unwrap();
            g.errors.entry(plugin.into()).or_insert_with(|| (0, text.into())).0 += 1;
        }
    }

    // ---- bridge ---------------------------------------------------------

    fn handle(&self, payload: &str) {
        let Ok(req) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        let id = req["id"].as_u64().unwrap_or(0);
        let plugin_id = req["plugin"].as_str().unwrap_or("").to_string();
        let token = req["token"].as_str().unwrap_or("");
        let method = req["method"].as_str().unwrap_or("").to_string();
        let caller = {
            let g = self.inner.lock().unwrap();
            g.loaded
                .iter()
                .find(|(_, l)| {
                    l.id.as_deref() == Some(plugin_id.as_str())
                        && !l.token.is_empty()
                        && l.token == token
                })
                .map(|(dir, l)| (dir.clone(), l.perms.clone(), l.plugin.clone()))
        };
        let Some((dir, perms, plugin)) = caller else {
            // Wrong/old token: a stale instance or something impersonating a plugin.
            if id != 0 {
                self.reply(
                    id,
                    Err(anyhow!(
                        "unknown plugin or stale token for '{plugin_id}'"
                    )),
                );
            }
            return;
        };
        let params = req["params"].clone();
        if method == "log" {
            let level = params["level"].as_str().unwrap_or("info");
            self.log(&plugin_id, level, params["text"].as_str().unwrap_or(""));
            return;
        }
        let s = self.clone();
        let token = token.to_string();
        tokio::spawn(async move {
            let r = s
                .dispatch(
                    &dir,
                    &plugin_id,
                    &token,
                    &perms,
                    plugin.as_ref(),
                    &method,
                    &params,
                )
                .await;
            s.reply(id, r);
        });
    }

    fn reply(&self, id: u64, r: Result<Value>) {
        let (ok, v) = match r {
            Ok(v) => (true, v),
            Err(e) => (false, Value::String(format!("{e:#}"))),
        };
        self.cdp
            .eval_nowait(format!("window.__kmh&&__kmh._reply({id},{ok},{})", js(&v)));
    }

    #[allow(clippy::too_many_arguments)] // the bridge request's parts, passed as they arrive
    async fn dispatch(
        &self,
        dir: &PathBuf,
        id: &str,
        token: &str,
        perms: &[String],
        plugin: Option<&Plugin>,
        method: &str,
        params: &Value,
    ) -> Result<Value> {
        let need = |p: &str| -> Result<()> {
            if has(perms, p) {
                Ok(())
            } else {
                bail!("permission denied: {method} needs \"{p}\" in kopuz-plugin.json permissions")
            }
        };
        match method {
            "api.call" => {
                let m = params["method"]
                    .as_str()
                    .ok_or_else(|| anyhow!("api.call: method name missing"))?;
                manifest::allows(perms, m).map_err(anyhow::Error::msg)?;
                self.backend.call(m, &params["request"]).await
            }
            "events.subscribe" => {
                let names: Vec<String> = params["events"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                for n in &names {
                    let p = event_permission(n).ok_or_else(|| {
                        anyhow!("unknown event '{n}'. Events: playerState, position, queueChanged, buffered, libraryInvalidated, deviceUnfavorited, configChanged, jobProgress, jobFinished, sourceStatus, notice, resync")
                    })?;
                    need(p).map_err(|_| anyhow!("permission denied: event '{n}' needs \"{p}\" in kopuz-plugin.json permissions"))?;
                }
                {
                    let mut g = self.inner.lock().unwrap();
                    if let Some(l) = g.loaded.get_mut(dir) {
                        l.events.extend(names);
                    }
                    self.sync_wanted_events(&g);
                }
                Ok(Value::Bool(true))
            }
            "settings.set" => {
                let p = plugin.ok_or_else(|| anyhow!("plugin not loaded"))?;
                let key = params["key"]
                    .as_str()
                    .ok_or_else(|| anyhow!("settings.set(key, value): key must be a string"))?;
                if self.opts.forces(&p.manifest.id, key) {
                    // A session override owns this key: answer with the values the
                    // page already sees, write nothing.
                    return Ok(Value::Object(self.opts.settings_for(p)));
                }
                let values = store::set_setting(p, key, &params["value"])?;
                if let Some(l) = self.inner.lock().unwrap().loaded.get_mut(dir) {
                    l.settings = values.clone();
                }
                // No echo: the runtime already applied the plugin's own write, and
                // onChange is for changes made outside the plugin.
                Ok(Value::Object(values))
            }
            "settings.setFromUser" => {
                // Same validation/persistence as settings.set, but this comes from
                // the settings page, so the plugin is told (its onChange fires).
                let p = plugin.ok_or_else(|| anyhow!("plugin not loaded"))?;
                let key = params["key"].as_str().ok_or_else(|| {
                    anyhow!("settings.setFromUser(key, value): key must be a string")
                })?;
                if self.opts.forces(&p.manifest.id, key) {
                    // Same as settings.setFromUser's own write path: a forced key
                    // keeps the session's value and is never written.
                    return Ok(Value::Object(self.opts.settings_for(p)));
                }
                let values = store::set_setting(p, key, &params["value"])?;
                if let Some(l) = self.inner.lock().unwrap().loaded.get_mut(dir) {
                    l.settings = values.clone();
                }
                let v = Value::Object(values);
                self.cdp.eval_nowait(format!(
                    "window.__kmh&&__kmh._settings({},{})",
                    js(&json!(id)),
                    js(&v)
                ));
                Ok(v)
            }
            "storage.get" => Ok(store::storage_get(id, params["key"].as_str().unwrap_or(""))),
            "storage.set" => {
                store::storage_set(
                    id,
                    params["key"].as_str().unwrap_or(""),
                    Some(params["value"].clone()),
                )?;
                Ok(Value::Null)
            }
            "storage.delete" => {
                store::storage_set(id, params["key"].as_str().unwrap_or(""), None)?;
                Ok(Value::Null)
            }
            // Per-plugin SQLite store: no permission (like storage), own thread and file.
            m if m.starts_with("db.") => db::call(id, m, params).await,
            // Dates from Kopuz's own library DB. Read-only, opened per call; the
            // logic is in kopuzdb.rs so this stays one line.
            "library.dates" => {
                need("library.read")?;
                kopuzdb::call(self.opts.kopuz_db.as_deref(), params).await
            }
            // Lyric files beside a song. The plugin's key is untrusted, so the
            // folders come from Kopuz and the key is checked against them before
            // any file-system access; a Jellyfin key asks the server where its
            // file is (see lyricfiles.rs).
            "library.lyricFiles" => {
                need("library.read")?;
                let key = params["key"]
                    .as_str()
                    .filter(|key| !key.is_empty())
                    .ok_or_else(|| anyhow!("library.lyricFiles(key): key must be a string"))?;
                let config = self.backend.call("GetConfig", &json!({})).await?;
                let roots = crate::lyricfiles::roots_from_config(&config);
                let jellyfin = if crate::lyricfiles::is_path(key) {
                    None
                } else {
                    let sources = self.backend.call("GetSources", &json!({})).await.ok();
                    sources.and_then(|s| crate::jellyfin::active_login(&s))
                };
                crate::lyricfiles::files_for(key, roots, jellyfin).await
            }
            // The small cover of a song, as a data: URL a plugin can draw (Kopuz's GetArtwork is a stream, which
            // api.call cannot answer). Null when the song has none.
            "library.artwork" => {
                need("library.read")?;
                let key = params["key"]
                    .as_str()
                    .filter(|key| !key.is_empty())
                    .ok_or_else(|| anyhow!("library.artwork(key): key must be a string"))?;
                let art = self
                    .backend
                    .artwork(&json!({ "track": key, "hq": false }), 4 << 20)
                    .await?;
                Ok(art.map_or(Value::Null, |(kind, data)| {
                    use base64::Engine as _;
                    let kind = if kind.starts_with("image/") {
                        kind
                    } else {
                        "image/jpeg".to_string()
                    };
                    let b64 = base64::engine::general_purpose::STANDARD.encode(data);
                    json!({ "url": format!("data:{kind};base64,{b64}") })
                }))
            }
            // The sound visualizer: listen to what Windows plays while `on`. The levels arrive as the
            // `audioLevels` event, to the plugins that subscribed to it.
            "audio.listen" => {
                need("player.read")?;
                self.audio_listen(
                    id,
                    params["on"].as_bool().unwrap_or(false),
                    params["detail"].as_bool().unwrap_or(false),
                );
                Ok(Value::Null)
            }
            // The plugin's own file locations, for "copy path" buttons. No permission:
            // this reads paths only and creates nothing.
            "plugin.paths" => {
                let data = store::data_dir(id);
                Ok(json!({
                    "data": data.to_string_lossy(),
                    "db": data.join("db.sqlite").to_string_lossy(),
                    "log": store::logs_dir().join(format!("{id}.log")).to_string_lossy(),
                }))
            }
            // No permission: installed font names only.
            "ui.fonts" => Ok(json!(crate::win::font_families())),
            "view.getZoom" => Ok(json!({"factor": self.inner.lock().unwrap().zoom.factor})),
            "view.getTextScale" => Ok(json!({"factor": self.inner.lock().unwrap().text.factor})),
            "view.setZoom" | "view.setTextScale" => {
                need("view.zoom")?;
                let view = if method == "view.setZoom" {
                    View::Zoom
                } else {
                    View::Text
                };
                let f = params["factor"].as_f64().ok_or_else(|| {
                    anyhow!("{method}(factor): factor must be a number like 1.25")
                })?;
                let _v = self.views.lock().await;
                // The plugin may have been disabled while this call was queued.
                let current = self
                    .inner
                    .lock()
                    .unwrap()
                    .loaded
                    .get(dir)
                    .is_some_and(|l| l.token == token);
                if !current {
                    bail!("plugin '{id}' was unloaded");
                }
                let r = self.set_view(view, f).await?;
                self.inner.lock().unwrap().scale(view).owner =
                    Some(id.to_string()).filter(|_| (f - 1.0).abs() >= 1e-3);
                Ok(r)
            }
            "system.notify" => {
                need("system.notify")?;
                bail!("system.notify is not implemented yet in this version")
            }
            "net.fetch" => {
                // Not a permission: the manifest's `network` list is the declaration.
                let (owner, allow) = match plugin {
                    Some(p) => (p.manifest.id.clone(), p.manifest.network.clone()),
                    None => self
                        .inner
                        .lock()
                        .unwrap()
                        .loaded
                        .get(dir)
                        .and_then(|l| l.net_for.clone())
                        .ok_or_else(|| anyhow!("net.fetch: this caller has no plugin manifest"))?,
                };
                net::fetch(&owner, &allow, params).await
            }
            other => bail!("unknown host method '{other}'"),
        }
    }

    // ---- zoom -------------------------------------------------------------
    //
    // The page-side engine (sdk/runtime.js `zoom`) applies CSS zoom with
    // viewport-unit, media-query and coordinate corrections. It lives in the page,
    // so it follows window resizes by itself and disappears with a page reload.

    async fn set_view(&self, view: View, f: f64) -> Result<Value> {
        if !f.is_finite() || !(0.25..=5.0).contains(&f) {
            bail!("{}: factor {f} is out of range (0.25 to 5)", view.api());
        }
        let applied = self
            .cdp
            .eval(&format!("{}({f})", view.engine()))
            .await?
            .as_f64()
            .unwrap_or(1.0);
        let mut g = self.inner.lock().unwrap();
        let sc = g.scale(view);
        sc.factor = applied;
        if applied == 1.0 {
            sc.owner = None;
        }
        Ok(json!({"factor": applied}))
    }

    /// Automatic cleanup: a plugin's zoom and text size do not outlive the plugin.
    async fn release_views(&self, id: &str) {
        let _v = self.views.lock().await;
        for view in View::ALL {
            let owned = self.inner.lock().unwrap().scale(view).owner.as_deref() == Some(id);
            if owned {
                let _ = self.set_view(view, 1.0).await;
            }
        }
    }

    // ---- plugins ----------------------------------------------------------

    fn candidate_dirs(&self) -> Vec<PathBuf> {
        store::plugin_dirs()
    }

    /// Cheap stat-only fingerprint of everything that can change what is loaded.
    fn fingerprint(&self) -> u64 {
        let mut h = DefaultHasher::new();
        let stat = |p: &std::path::Path, h: &mut DefaultHasher| {
            if let Ok(m) = std::fs::metadata(p) {
                (m.len(), m.modified().ok()).hash(h);
            }
        };
        let dirs = self.candidate_dirs();
        let mut c = self.fp.lock().unwrap();
        c.dir_count = dirs.len();
        fingerprint_dirs(
            &dirs,
            self.opts.only.as_deref(),
            &mut c.manifests,
            &mut h,
            &stat,
        );
        h.finish()
    }

    fn changed_on_disk(&self) -> bool {
        let fp = self.fingerprint();
        let mut g = self.inner.lock().unwrap();
        if fp == g.fingerprint {
            return false;
        }
        g.fingerprint = fp;
        true
    }

    /// Bring the page in line with the plugins on disk: load new/changed ones,
    /// unload removed/disabled ones, push changed settings. Serialized.
    pub async fn reconcile(&self) {
        let _guard = self.busy.lock().await;
        let fp = self.fingerprint();
        self.inner.lock().unwrap().fingerprint = fp;
        let mut wanted = HashSet::new();
        for dir in self.candidate_dirs() {
            let (plugin, diags) = manifest::validate(&dir);
            // A one-plugin host (the lyrics window) serves only the ids it names:
            // anything else on disk is ignored, not loaded and not unloaded here.
            if let Some(only) = &self.opts.only
                && !plugin
                    .as_ref()
                    .is_some_and(|p| only.iter().any(|id| id == &p.manifest.id))
            {
                continue;
            }
            wanted.insert(dir.clone());
            let hash = content_hash(&dir, plugin.as_ref());
            let prev = self
                .inner
                .lock()
                .unwrap()
                .loaded
                .get(&dir)
                .map(|l| (l.hash, l.settings.clone(), l.id.clone()));
            if let Some((h, old_settings, Some(id))) = &prev {
                if *h == hash {
                    // Only settings may have changed.
                    if let Some(p) = &plugin {
                        let now = self.opts.settings_for(p);
                        if &now != old_settings {
                            if let Some(l) = self.inner.lock().unwrap().loaded.get_mut(&dir) {
                                l.settings = now.clone();
                            }
                            self.cdp.eval_nowait(format!(
                                "window.__kmh&&__kmh._settings({},{})",
                                js(&json!(id)),
                                js(&Value::Object(now))
                            ));
                        }
                    }
                    continue;
                }
            } else if let Some((h, _, None)) = &prev
                && *h == hash
            {
                continue;
            }
            self.load(&dir, plugin, diags, hash).await;
        }
        let gone: Vec<(PathBuf, Option<String>)> = {
            let g = self.inner.lock().unwrap();
            g.loaded
                .iter()
                .filter(|(d, l)| !wanted.contains(*d) && l.state != "client")
                .map(|(d, l)| (d.clone(), l.id.clone()))
                .collect()
        };
        for (dir, id) in gone {
            // Forget the token first so in-flight calls from the plugin are refused.
            {
                let mut g = self.inner.lock().unwrap();
                g.loaded.remove(&dir);
                self.sync_wanted_events(&g);
            }
            if let Some(id) = &id {
                self.audio_listen(id, false, false);
            }
            if let Some(id) = &id {
                // Release the database (and its -wal/-shm) before anything may remove it.
                db::close(id).await;
                let _ = self
                    .cdp
                    .eval(&format!("window.__kmh&&__kmh.unload({})", js(&json!(id))))
                    .await;
                self.release_views(id).await;
                self.log(id, "info", "unloaded (disabled or removed)");
            }
        }
    }

    #[allow(clippy::ptr_arg)] // keyed by PathBuf in `loaded`; cloned into it
    async fn load(
        &self,
        dir: &PathBuf,
        plugin: Option<Plugin>,
        diags: Vec<manifest::Diagnostic>,
        hash: u64,
    ) {
        let label = plugin
            .as_ref()
            .map(|p| p.manifest.id.clone())
            .unwrap_or_else(|| {
                dir.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default()
            });
        // If this folder previously held a different id, unload that first.
        let old_id = self
            .inner
            .lock()
            .unwrap()
            .loaded
            .get(dir)
            .and_then(|l| l.id.clone());
        if let Some(old) = &old_id {
            // A reload reuses the folder: release the previous database (its
            // -wal/-shm too); the new instance reopens it on its first call.
            db::close(old).await;
        }
        if let Some(old) = old_id.filter(|o| Some(o) != plugin.as_ref().map(|p| &p.manifest.id)) {
            let _ = self
                .cdp
                .eval(&format!("window.__kmh&&__kmh.unload({})", js(&json!(old))))
                .await;
        }
        let errors: Vec<_> = diags.iter().filter(|d| d.level == Level::Error).collect();
        // Error counts and the first error are per load (a fixed file starts clean).
        self.inner.lock().unwrap().errors.remove(&label);
        for d in &diags {
            let lvl = match d.level {
                Level::Error => "error",
                Level::Warning => "warn",
                Level::Info => "info",
            };
            let hint = d
                .hint
                .as_deref()
                .map(|h| format!(" (hint: {h})"))
                .unwrap_or_default();
            self.log(&label, lvl, &format!("{}: {}{hint}", d.code, d.message));
        }
        let mut entry = Loaded {
            id: plugin.as_ref().map(|p| p.manifest.id.clone()),
            perms: plugin
                .as_ref()
                .map(|p| p.manifest.permissions.clone())
                .unwrap_or_default(),
            plugin: plugin.clone(),
            net_for: None,
            token: String::new(),
            hash,
            events: HashSet::new(),
            settings: Map::new(),
            state: "invalid".into(),
        };
        let fail = |s: &Self, mut entry: Loaded, state: &str, msg: Option<String>| {
            if let Some(m) = msg {
                s.log(&label, "error", &m);
            }
            entry.state = state.into();
            let mut g = s.inner.lock().unwrap();
            g.loaded.insert(dir.clone(), entry);
            s.sync_wanted_events(&g);
        };
        let (Some(p), true) = (plugin, errors.is_empty()) else {
            if let Some(id) = &entry.id {
                let _ = self
                    .cdp
                    .eval(&format!("window.__kmh&&__kmh.unload({})", js(&json!(id))))
                    .await;
            }
            return fail(
                self,
                entry,
                "invalid",
                Some("not loaded: fix the errors above".into()),
            );
        };
        if let (Some(range), Some(ver)) = (
            Some(p.manifest.kopuz.trim()).filter(|r| !r.is_empty()),
            &self.opts.kopuz_version,
        ) {
            let ok = match (
                semver::VersionReq::parse(range),
                semver::Version::parse(ver.trim_start_matches('v')),
            ) {
                // A nightly of 1.3.0 counts as 1.3.0: `>=0.67.0` matches no pre-release at all.
                (Ok(r), Ok(v)) => r.matches(&semver::Version::new(v.major, v.minor, v.patch)),
                _ => true,
            };
            if !ok {
                return fail(
                    self,
                    entry,
                    "incompatible",
                    Some(format!("not loaded: needs Kopuz {range}, this is {ver}")),
                );
            }
        }
        let read = |o: Option<PathBuf>| o.map(std::fs::read_to_string).transpose();
        let (js_src, css) = match (read(p.main_path()), read(p.style_path())) {
            (Ok(j), Ok(c)) => (j, c),
            (Err(e), _) | (_, Err(e)) => {
                return fail(
                    self,
                    entry,
                    "failed",
                    Some(format!("could not read plugin files: {e}")),
                );
            }
        };
        entry.token = util::random_token();
        entry.settings = self.opts.settings_for(&p);
        // Declaration order matters: the runtime renders the settings UI from this.
        let schema: Vec<Value> = p
            .manifest
            .settings
            .iter()
            .map(|(k, s)| {
                let mut o = serde_json::to_value(s)
                    .ok()
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                o.insert("key".into(), Value::String(k.clone()));
                Value::Object(o)
            })
            .collect();
        let spec = json!({
            "id": p.manifest.id, "name": p.manifest.name, "version": p.manifest.version,
            "token": entry.token, "js": js_src, "css": css, "settings": entry.settings,
            "schema": schema, "settingsPage": p.manifest.settings_page.as_deref().unwrap_or("general"),
        });
        entry.state = "loading".into();
        {
            let mut g = self.inner.lock().unwrap();
            g.loaded.insert(dir.clone(), entry);
            self.sync_wanted_events(&g);
        }
        if !self.wait_runtime().await {
            self.log(
                &p.manifest.id,
                "error",
                "the runtime is not present in the page",
            );
            return;
        }
        let r = self.cdp.eval(&format!("__kmh.load({})", js(&spec))).await;
        let state = match r {
            Ok(v) => v["state"].as_str().unwrap_or("failed").to_string(),
            Err(e) => {
                self.log(&p.manifest.id, "error", &format!("load failed: {e:#}"));
                "failed".into()
            }
        };
        if let Some(l) = self.inner.lock().unwrap().loaded.get_mut(dir) {
            l.state = state.clone();
        }
        self.log(
            &p.manifest.id,
            if state == "active" { "info" } else { "error" },
            &format!("{} v{} {state}", p.manifest.name, p.manifest.version),
        );
    }

    async fn wait_runtime(&self) -> bool {
        for _ in 0..40 {
            if self.cdp.eval("typeof window.__kmh === 'object'").await.ok()
                == Some(Value::Bool(true))
            {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    pub fn status(&self) -> Vec<PluginStatus> {
        let g = self.inner.lock().unwrap();
        let mut v: Vec<_> = g
            .loaded
            .iter()
            .map(|(d, l)| PluginStatus {
                id: l.id.clone().unwrap_or_default(),
                dir: d.clone(),
                state: l.state.clone(),
            })
            .collect();
        v.sort_by(|a, b| a.id.cmp(&b.id));
        v
    }

}

/// Hash candidate plugin dirs; when `only` is set, skip `read_dir` and settings stats
/// for any folder whose cached manifest id is missing or not in `only`.
fn fingerprint_dirs(
    dirs: &[PathBuf],
    only: Option<&[String]>,
    manifests: &mut HashMap<PathBuf, (Stamp, String)>,
    h: &mut DefaultHasher,
    stat: &impl Fn(&Path, &mut DefaultHasher),
) {
    for d in dirs {
        d.hash(h);
        let id = if let Some(only) = only {
            let id = cached_manifest_id(manifests, d);
            let matched = id.as_deref().is_some_and(|i| only.iter().any(|o| o == i));
            if !matched {
                continue;
            }
            id
        } else {
            None
        };
        if let Ok(rd) = std::fs::read_dir(d) {
            let mut files: Vec<_> = rd.flatten().map(|e| e.path()).collect();
            files.sort();
            for f in files {
                f.hash(h);
                stat(&f, h);
            }
        }
        if let Some(id) = id.or_else(|| cached_manifest_id(manifests, d)) {
            stat(&store::data_dir(&id).join("settings.json"), h);
        }
    }
}

/// `(len, modified)` of `p`, or `None` when it does not exist / cannot be stat'ed.
fn stamp(p: &Path) -> Option<Stamp> {
    let m = std::fs::metadata(p).ok()?;
    Some((m.len(), m.modified().ok()))
}

/// The manifest id of the plugin in `dir`, from the cache while `kopuz-plugin.json` keeps
/// the same size and modification time. A missing, unreadable or invalid manifest returns
/// `None` and leaves no cached entry behind, exactly like `Plugin::load(dir).ok()`.
fn cached_manifest_id(
    cache: &mut HashMap<PathBuf, (Stamp, String)>,
    dir: &Path,
) -> Option<String> {
    let Some(st) = stamp(&dir.join(manifest::MANIFEST)) else {
        cache.remove(dir);
        return None;
    };
    if let Some((cached_st, id)) = cache.get(dir)
        && *cached_st == st
    {
        return Some(id.clone());
    }
    match Plugin::load(dir) {
        Ok(p) => {
            let id = p.manifest.id;
            cache.insert(dir.to_path_buf(), (st, id.clone()));
            Some(id)
        }
        Err(_) => {
            cache.remove(dir);
            None
        }
    }
}

#[allow(clippy::ptr_arg)] // hashes the path as a PathBuf
fn content_hash(dir: &PathBuf, plugin: Option<&Plugin>) -> u64 {
    let mut h = DefaultHasher::new();
    let files = plugin
        .map(|p| p.files())
        .unwrap_or_else(|| vec![dir.join(manifest::MANIFEST)]);
    for f in files {
        f.hash(&mut h);
        std::fs::read(&f).unwrap_or_default().hash(&mut h);
    }
    // Never 0: 0 marks "must reload".
    h.finish() | 1
}

#[cfg(test)]
mod event_tests {
    use super::*;

    #[test]
    fn an_override_is_laid_over_the_stored_values_and_never_written() {
        // The lyrics window's override: Lyrics+ stays in "plus" for this page even
        // though the stored (shared) value says "kopuz".
        let overrides = vec![(
            "lyrics-plus".to_string(),
            "panelMode".to_string(),
            json!("plus"),
        )];
        let mut stored = Map::new();
        stored.insert("panelMode".into(), json!("kopuz"));
        stored.insert("fontScale".into(), json!(120));
        apply_overrides(&overrides, "lyrics-plus", &mut stored);
        assert_eq!(stored["panelMode"], json!("plus"), "the page sees the override");
        assert_eq!(stored["fontScale"], json!(120), "other keys are untouched");
        let mut other = Map::new();
        other.insert("panelMode".into(), json!("kopuz"));
        apply_overrides(&overrides, "zoom", &mut other);
        assert_eq!(other["panelMode"], json!("kopuz"), "other plugins are untouched");

        // `forces` is the gate both write paths check before `store::set_setting`,
        // so the overridden key is answered but never persisted.
        let opts = Options {
            kopuz_version: None,
            watch: false,
            echo: false,
            only: None,
            overrides,
            kopuz_db: None,
        };
        assert!(opts.forces("lyrics-plus", "panelMode"));
        assert!(!opts.forces("lyrics-plus", "fontScale"));
        assert!(!opts.forces("zoom", "panelMode"));
    }

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_manifest_id_follows_manifest_rewrites() {
        let dir = std::env::temp_dir().join(format!(
            "kyopuz-session-cache-test-{}",
            crate::util::random_token()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |id: &str| {
            std::fs::write(
                dir.join(manifest::MANIFEST),
                format!(r#"{{"id":"{id}","name":"Test","version":"1.0.0"}}"#),
            )
            .unwrap();
        };
        let mut cache = HashMap::new();

        // A folder without a manifest has no id and caches nothing.
        assert_eq!(cached_manifest_id(&mut cache, &dir), None);
        assert!(cache.is_empty());

        write("first-plugin");
        assert_eq!(
            cached_manifest_id(&mut cache, &dir),
            Some("first-plugin".into())
        );
        // A different length (so a different stamp) keeps the hit path going.
        assert_eq!(
            cached_manifest_id(&mut cache, &dir),
            Some("first-plugin".into())
        );

        // Rewriting the manifest with another id must be seen on the next lookup.
        write("second-plugin-longer");
        assert_eq!(
            cached_manifest_id(&mut cache, &dir),
            Some("second-plugin-longer".into())
        );

        // A broken manifest yields no id, and fixing it is seen at once.
        std::fs::write(dir.join(manifest::MANIFEST), "{ not json").unwrap();
        assert_eq!(cached_manifest_id(&mut cache, &dir), None);
        write("third-plugin-again");
        assert_eq!(
            cached_manifest_id(&mut cache, &dir),
            Some("third-plugin-again".into())
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_with_only_skips_other_dirs_read_dir() {
        let root = std::env::temp_dir().join(format!(
            "kyopuz-session-only-fp-test-{}",
            crate::util::random_token()
        ));
        let target_dir = root.join("lyrics-plus");
        let other_dir = root.join("other-plugin");
        let no_manifest_dir = root.join("no-manifest");
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::create_dir_all(&other_dir).unwrap();
        std::fs::create_dir_all(&no_manifest_dir).unwrap();

        let write_manifest = |dir: &Path, id: &str| {
            std::fs::write(
                dir.join(manifest::MANIFEST),
                format!(r#"{{"id":"{id}","name":"Test","version":"1.0.0"}}"#),
            )
            .unwrap();
        };
        write_manifest(&target_dir, "lyrics-plus");
        write_manifest(&other_dir, "other-plugin");
        std::fs::write(target_dir.join("main.js"), "a").unwrap();
        std::fs::write(other_dir.join("main.js"), "b").unwrap();

        let dirs = vec![
            target_dir.clone(),
            other_dir.clone(),
            no_manifest_dir.clone(),
        ];
        let stat = |p: &Path, h: &mut DefaultHasher| {
            if let Ok(m) = std::fs::metadata(p) {
                (m.len(), m.modified().ok()).hash(h);
            }
        };
        let hash_for = |only: Option<&[String]>, manifests: &mut HashMap<PathBuf, (Stamp, String)>| {
            let mut h = DefaultHasher::new();
            fingerprint_dirs(&dirs, only, manifests, &mut h, &stat);
            h.finish()
        };

        let only = vec!["lyrics-plus".to_string()];
        let mut manifests = HashMap::new();
        let before = hash_for(Some(&only), &mut manifests);

        // Adding a file inside a non-matching dir or manifest-less dir must not
        // change the fingerprint because `read_dir` is skipped for them.
        std::fs::write(other_dir.join("extra.js"), "new-file").unwrap();
        std::fs::write(no_manifest_dir.join("stray.js"), "stray").unwrap();
        assert_eq!(hash_for(Some(&only), &mut manifests), before);

        // Without `only`, the same extra file changes the fingerprint.
        let mut all_manifests = HashMap::new();
        let all_before = hash_for(None, &mut all_manifests);
        std::fs::write(other_dir.join("extra2.js"), "another").unwrap();
        assert_ne!(hash_for(None, &mut all_manifests), all_before);
        // With `only`, it still stays skipped.
        assert_eq!(hash_for(Some(&only), &mut manifests), before);

        // Changing a file inside the matching dir must change the fingerprint.
        std::fs::write(target_dir.join("extra.js"), "target-change").unwrap();
        let after_target = hash_for(Some(&only), &mut manifests);
        assert_ne!(after_target, before);

        // Promoting a skipped dir to a matching manifest id must be picked up.
        write_manifest(&no_manifest_dir, "lyrics-plus");
        assert_ne!(hash_for(Some(&only), &mut manifests), after_target);

        let _ = std::fs::remove_dir_all(&root);
    }
}
