//! `kopuz-plugin.json`: the plugin manifest, its validation, and permissions.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MANIFEST: &str = "kopuz-plugin.json";
/// What a plugin's `sdk` range is held against. It has its own number.
pub const SDK_VERSION: &str = "0.4.0";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    /// SDK version range this plugin was written against, e.g. "^0.1".
    #[serde(default = "default_sdk")]
    pub sdk: String,
    /// Kopuz versions the plugin supports, e.g. ">=0.20.0". Empty = any.
    #[serde(default)]
    pub kopuz: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    /// Declared settings, in manifest order (the settings UI must not sort them).
    #[serde(default)]
    pub settings: IndexMap<String, Setting>,
    /// Kopuz Settings category that shows this plugin's settings UI:
    /// "general", "appearance", "library", or "none" for no section at all
    /// (default general).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_page: Option<String>,
    /// CSS selectors the plugin relies on.
    #[serde(default)]
    pub selectors: Vec<String>,
    /// Hosts `kopuz.net.fetch` may call: exact names or `*.suffix` wildcards. Empty = none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub network: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
}

fn default_sdk() -> String {
    format!(
        "^{}",
        SDK_VERSION
            .rsplit_once('.')
            .map(|(a, _)| a)
            .unwrap_or(SDK_VERSION)
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Setting {
    #[serde(rename = "type")]
    pub kind: String,
    pub default: Value,
    #[serde(default)]
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<Value>,
    /// Settings-page sliders apply while dragging unless this is false (then on
    /// release): for settings that move the slider itself, like interface zoom.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<bool>,
    /// String settings only: rendered as a password field.
    /// The value is still stored in plain text under the plugin's data folder.
    #[serde(default, skip_serializing_if = "is_false")]
    pub secret: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// A `network` entry: a lowercase host name, or `*.` plus one for its subdomains.
pub fn valid_network_host(h: &str) -> Result<(), String> {
    if h == "*" {
        return Err("a bare \"*\" is not allowed; list the hosts the plugin calls".into());
    }
    if h.contains(['/', ':', '@']) {
        return Err(
            "write the host name only, e.g. \"lrclib.net\" (no scheme, path, port or user)".into(),
        );
    }
    if h == "localhost" {
        return Ok(()); // the one single-label name: a local server (http and a port are allowed)
    }
    let base = h.strip_prefix("*.").unwrap_or(h);
    let labels: Vec<&str> = base.split('.').collect();
    let ok = labels.len() >= 2
        && labels.iter().all(|l| {
            !l.is_empty()
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
    if ok {
        Ok(())
    } else {
        Err("must be a lowercase host name with at least two labels, e.g. \"lrclib.net\" or \"*.paxsenix.org\"".into())
    }
}

/// Permission -> Kopuz API methods it unlocks. Methods not listed anywhere
/// (e.g. added by a newer Kopuz) need `api.unrestricted`.
pub const PERMISSIONS: &[(&str, &str, &[&str])] = &[
    (
        "player.read",
        "Read playback state, queue and lyrics; receive player events",
        &[
            "GetStatus",
            "GetPlayerState",
            "GetQueue",
            "GetQueueSnapshot",
            "GetLyrics",
        ],
    ),
    (
        "player.control",
        "Control playback, volume, shuffle/repeat and the queue",
        &[
            "Play",
            "Pause",
            "Toggle",
            "Next",
            "Previous",
            "Stop",
            "Seek",
            "SetVolume",
            "SetMuted",
            "SetMode",
            "SetQueue",
            "EditQueue",
            "GetExternalDevices",
            "SelectExternalDevice",
            "SetVersion",
        ],
    ),
    (
        "library.read",
        "Read the library: tracks, albums, artists, playlists, favorites, artwork",
        &[
            "GetTracks",
            "GetFolderTracks",
            "GetTracksByKeys",
            "GetAlbums",
            "GetRecentlyAddedAlbums",
            "GetAlbum",
            "GetAlbumTracks",
            "GetArtists",
            "GetArtistTracks",
            "GetArtist",
            "GetArtistSampleTracks",
            "GetGenres",
            "GetTopGenre",
            "GetGenreTracks",
            "GetRecentTracks",
            "Search",
            "GetTrackWebUrl",
            "GetAlbumWebUrl",
            "GetCatalog",
            "GetCatalogDetail",
            "GetRadioStations",
            "SearchRadio",
            "GetPlaylists",
            "GetStats",
            "GetFavorites",
            "GetArtwork",
            "GetDiscoverRows",
            "GetForYou",
            "GetSearchSuggestions",
            "GetVideo",
        ],
    ),
    (
        "library.write",
        "Change favorites, playlists and metadata (non-destructive)",
        &[
            "SetFavorite",
            "DontRecommend",
            "CreatePlaylist",
            "RenamePlaylist",
            "AddPlaylistTracks",
            "RemovePlaylistTrack",
            "ReorderPlaylist",
            "RefreshPlaylist",
            "CreatePlaylistFolder",
            "RenamePlaylistFolder",
            "MovePlaylist",
            "UpdateTrackMetadata",
            "PinRadioStation",
            "RefreshArtistArtwork",
            "Rate",
            "Save",
            "Follow",
        ],
    ),
    (
        "library.delete",
        "Delete tracks, albums, playlists, artwork or downloads",
        &[
            "DeleteTracks",
            "DeleteAlbum",
            "DeletePlaylist",
            "DeletePlaylistFolder",
            "RemoveArtwork",
            "UploadArtwork",
            "RemoveDownload",
            "ClearDownloaderHistory",
            "RemoveFromHistory",
        ],
    ),
    (
        "config.read",
        "Read Kopuz settings (never credentials) and job status",
        &[
            "GetConfig",
            "GetArtworkSettings",
            "GetDownloaderSettings",
            "GetSources",
            "GetServices",
            "GetIntegrations",
            "GetJobs",
            "GetDownloads",
            "GetDownloadStatuses",
            "GetDownloaderHistory",
            "GetStorageQuota",
            "GetDownloadFormats",
            "ValidateRadioRegistry",
            "GetNetworkStatus",
            "GetOfflineCacheStatus",
            "GetFrontendPrefs",
            "PreviewReplayGain",
        ],
    ),
    (
        "config.write",
        "Change Kopuz settings and start jobs (scan, downloads)",
        &[
            "EditConfig",
            "PreviewEqualizer",
            "SetArtworkSettings",
            "SetDownloaderSettings",
            "StartJob",
            "CancelJob",
            "StartDownloads",
            "DownloadUrl",
            "SearchDownloads",
            "SetOffline",
            "ClearOfflineCache",
            "SetFrontendPrefs",
            "RipAudio",
        ],
    ),
    (
        "accounts",
        "Manage sources, sign-ins and integrations (sensitive)",
        &[
            "SelectSource",
            "SetSourceSettings",
            "CheckSourceDraft",
            "UpsertSource",
            "DeleteSource",
            "ProvisionCredentials",
            "LoginSource",
            "ClearCredentials",
            "AuthenticateSource",
            "BrowseSource",
            "ValidateSource",
            "CanOpenBrowser",
            "SetIntegrationSettings",
            "ClearIntegration",
            "AuthenticateIntegration",
            "GetSourceAccounts",
            "SwitchSourceAccount",
            "ProbeSourceDraft",
            "TestSourceConnection",
            "ImportBrowserSession",
            "GetBrowserProfiles",
            "GetBrowserSessions",
            "ConnectIntegrationFromBrowser",
        ],
    ),
    (
        "view.zoom",
        "Change the interface zoom level and text size",
        &[],
    ),
    ("system.notify", "Show Windows notifications", &[]),
    (
        "api.unrestricted",
        "Call any Kopuz API method, including ones this SDK does not classify",
        &[],
    ),
];

pub fn known_permission(p: &str) -> bool {
    PERMISSIONS.iter().any(|(n, _, _)| *n == p)
}

/// Which permission unlocks `method` (None = unclassified).
pub fn permission_for(method: &str) -> Option<&'static str> {
    PERMISSIONS
        .iter()
        .find(|(_, _, ms)| ms.contains(&method))
        .map(|(n, _, _)| *n)
}

pub fn allows(perms: &[String], method: &str) -> Result<(), String> {
    if perms.iter().any(|p| p == "api.unrestricted") {
        return Ok(());
    }
    match permission_for(method) {
        Some(p) if perms.iter().any(|x| x == p) => Ok(()),
        Some(p) => Err(format!(
            "permission denied: {method} needs \"{p}\" in kopuz-plugin.json permissions"
        )),
        None => Err(format!(
            "permission denied: {method} is unclassified and needs \"api.unrestricted\""
        )),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Error,
    Warning,
    // Matched by the log and CLI printers; no check emits it yet.
    #[allow(dead_code)]
    Info,
}

#[derive(Debug, Clone, Serialize)]
pub struct Diagnostic {
    pub level: Level,
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

impl Diagnostic {
    pub fn new(level: Level, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            level,
            code,
            message: message.into(),
            hint: None,
            file: None,
        }
    }
    pub fn hint(mut self, h: impl Into<String>) -> Self {
        self.hint = Some(h.into());
        self
    }
    pub fn file(mut self, f: impl Into<String>) -> Self {
        self.file = Some(f.into());
        self
    }
}

#[derive(Debug, Clone)]
pub struct Plugin {
    pub dir: PathBuf,
    pub manifest: Manifest,
}

impl Plugin {
    pub fn load(dir: &Path) -> Result<Self> {
        let path = dir.join(MANIFEST);
        let text =
            std::fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
        let manifest: Manifest =
            serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
        Ok(Self {
            dir: dir.to_path_buf(),
            manifest,
        })
    }
    pub fn main_path(&self) -> Option<PathBuf> {
        self.manifest.main.as_ref().map(|m| self.dir.join(m))
    }
    pub fn style_path(&self) -> Option<PathBuf> {
        self.manifest.style.as_ref().map(|m| self.dir.join(m))
    }
    pub fn files(&self) -> Vec<PathBuf> {
        let mut v = vec![self.dir.join(MANIFEST)];
        v.extend(self.main_path());
        v.extend(self.style_path());
        v
    }
    pub fn default_settings(&self) -> serde_json::Map<String, Value> {
        self.manifest
            .settings
            .iter()
            .map(|(k, s)| (k.clone(), s.default.clone()))
            .collect()
    }
}

pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    (2..=64).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-' || *c == b'.')
        && !id.ends_with(['-', '.'])
}

/// Check a setting value against its schema; returns the (possibly coerced) value.
pub fn check_setting(key: &str, s: &Setting, v: &Value) -> Result<Value, String> {
    match s.kind.as_str() {
        "boolean" => v
            .as_bool()
            .map(Value::Bool)
            .ok_or(format!("{key}: expected true/false")),
        "number" => {
            let n = v.as_f64().ok_or(format!("{key}: expected a number"))?;
            if s.min.is_some_and(|m| n < m) || s.max.is_some_and(|m| n > m) {
                return Err(format!("{key}: {n} is outside {:?}..{:?}", s.min, s.max));
            }
            Ok(v.clone())
        }
        "string" | "color" | "keybinding" => v
            .as_str()
            .map(|_| v.clone())
            .ok_or(format!("{key}: expected a string")),
        "select" => {
            let ok = s
                .options
                .iter()
                .any(|o| o == v || o.get("value") == Some(v));
            if ok {
                Ok(v.clone())
            } else {
                Err(format!("{key}: {v} is not one of the options"))
            }
        }
        other => Err(format!("{key}: unknown setting type '{other}'")),
    }
}

/// Static validation of a plugin directory. Never executes plugin code.
pub fn validate(dir: &Path) -> (Option<Plugin>, Vec<Diagnostic>) {
    use Level::*;
    let mut d = Vec::new();
    let path = dir.join(MANIFEST);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => {
            d.push(
                Diagnostic::new(
                    Error,
                    "manifest-missing",
                    format!("no {MANIFEST} in {}", dir.display()),
                )
                .hint("the pack is not complete"),
            );
            return (None, d);
        }
    };
    let manifest: Manifest = match serde_json::from_str(&text) {
        Ok(m) => m,
        Err(e) => {
            d.push(
                Diagnostic::new(Error, "manifest-invalid", format!("{MANIFEST}: {e}"))
                    .hint("see docs/plugins.md (the manifest section) for the allowed fields")
                    .file(MANIFEST),
            );
            return (None, d);
        }
    };
    let m = &manifest;
    if !valid_id(&m.id) {
        d.push(
            Diagnostic::new(Error, "id-invalid", format!("id '{}' is not valid", m.id))
                .hint("2-64 chars: lowercase letters, digits, '-' or '.', starting with a letter")
                .file(MANIFEST),
        );
    }
    if m.name.trim().is_empty() {
        d.push(Diagnostic::new(Error, "name-missing", "name is empty").file(MANIFEST));
    }
    if semver::Version::parse(&m.version).is_err() {
        d.push(
            Diagnostic::new(
                Error,
                "version-invalid",
                format!("version '{}' is not semver", m.version),
            )
            .hint("use MAJOR.MINOR.PATCH, e.g. 1.0.0")
            .file(MANIFEST),
        );
    }
    match semver::VersionReq::parse(&m.sdk) {
        Ok(req) => {
            if !req.matches(&semver::Version::parse(SDK_VERSION).unwrap()) {
                d.push(
                    Diagnostic::new(
                        Error,
                        "sdk-incompatible",
                        format!(
                            "plugin needs SDK {} but this program provides {SDK_VERSION}",
                            m.sdk
                        ),
                    )
                    .hint("update KYopuz, or adjust \"sdk\" if the plugin works with this version")
                    .file(MANIFEST),
                );
            }
        }
        Err(e) => d.push(
            Diagnostic::new(Error, "sdk-invalid", format!("sdk '{}': {e}", m.sdk)).file(MANIFEST),
        ),
    }
    if !m.kopuz.is_empty() && semver::VersionReq::parse(&m.kopuz).is_err() {
        d.push(
            Diagnostic::new(
                Error,
                "kopuz-range-invalid",
                format!("kopuz '{}' is not a semver range", m.kopuz),
            )
            .hint("e.g. \">=0.20.0\"")
            .file(MANIFEST),
        );
    }
    if m.main.is_none() && m.style.is_none() {
        d.push(
            Diagnostic::new(
                Error,
                "no-entry",
                "plugin has neither \"main\" nor \"style\"",
            )
            .file(MANIFEST),
        );
    }
    for (field, f) in [("main", &m.main), ("style", &m.style)] {
        if let Some(f) = f {
            let p = dir.join(f);
            if !p.is_file() {
                d.push(
                    Diagnostic::new(
                        Error,
                        "entry-missing",
                        format!("{field} file '{f}' does not exist"),
                    )
                    .file(MANIFEST),
                );
            } else if f.contains("..") || Path::new(f).is_absolute() {
                d.push(Diagnostic::new(
                    Error,
                    "entry-outside",
                    format!("{field} '{f}' must be inside the plugin folder"),
                ));
            }
        }
    }
    if let Some(main) = &m.main
        && let Ok(code) = std::fs::read_to_string(dir.join(main))
    {
        if !code.contains("export default") {
            d.push(
                Diagnostic::new(
                    Error,
                    "no-activate",
                    "main file has no `export default` activate function",
                )
                .hint("export default function activate(kopuz) { ... }")
                .file(main.clone()),
            );
        }
        if code
            .lines()
            .any(|l| l.trim_start().starts_with("import ") && !l.contains("import("))
        {
            d.push(Diagnostic::new(Error, "imports-unsupported", "`import` statements are not supported (single-file plugins)")
                    .hint("inline the code; types come from `/// <reference path=...>` comments, not imports").file(main.clone()));
        }
        const USES: &[(&str, &str)] = &[
            ("view.zoom", "view.setZoom"),
            ("view.zoom", "view.setTextScale"),
            ("system.notify", "system.notify"),
            ("player.read", "player.getState"),
            ("player.read", "player.nowPlaying"),
            ("player.read", "player.onState"),
            ("player.read", "player.onPosition"),
            ("player.read", "queue.get("),
            ("player.read", "queue.onChange"),
            ("player.control", "player.play("),
            ("player.control", "player.pause("),
            ("player.control", "player.toggle("),
            ("player.control", "player.next("),
            ("player.control", "player.previous("),
            ("player.control", "player.stop("),
            ("player.control", "player.seek("),
            ("player.control", "player.setVolume("),
            ("player.control", "player.setMuted("),
            ("player.control", "player.setShuffle("),
            ("player.control", "player.setRepeat("),
            ("player.control", "queue.play"),
            ("player.control", "queue.add("),
            ("library.read", "library.search("),
            ("library.read", "library.albums("),
            ("library.read", "library.artists("),
            ("library.read", "library.album("),
            ("library.read", "library.favorites("),
            ("library.read", "library.dates("),
            ("library.read", "library.lyricFiles("),
            ("library.read", "library.onInvalidated"),
            ("library.write", "library.setFavorite("),
            ("player.read", "library.lyrics("),
            ("config.read", "config.get("),
            ("config.read", "config.onChange"),
        ];
        for &(perm, needle) in USES {
            let granted = m
                .permissions
                .iter()
                .any(|p| p == perm || p == "api.unrestricted");
            if code.contains(needle)
                && !granted
                && !d
                    .iter()
                    .any(|x: &Diagnostic| x.message.ends_with(&format!("\"{perm}\"")))
            {
                d.push(
                    Diagnostic::new(
                        Warning,
                        "permission-likely-missing",
                        format!("code uses {needle} but permissions lack \"{perm}\""),
                    )
                    .file(MANIFEST),
                );
            }
        }
    }
    for p in &m.permissions {
        if !known_permission(p) {
            let all: Vec<&str> = PERMISSIONS.iter().map(|x| x.0).collect();
            d.push(
                Diagnostic::new(
                    Error,
                    "permission-unknown",
                    format!("unknown permission '{p}'"),
                )
                .hint(format!("known: {}", all.join(", ")))
                .file(MANIFEST),
            );
        }
        if p == "accounts" || p == "library.delete" || p == "api.unrestricted" {
            d.push(
                Diagnostic::new(
                    Warning,
                    "permission-sensitive",
                    format!("'{p}' is sensitive; users will be warned"),
                )
                .file(MANIFEST),
            );
        }
    }
    if let Some(pg) = &m.settings_page
        && !matches!(pg.as_str(), "general" | "appearance" | "library" | "none")
    {
        d.push(
            Diagnostic::new(
                Error,
                "settings-page-invalid",
                format!("settingsPage '{pg}' is not a Settings category"),
            )
            .hint("use \"general\", \"appearance\", \"library\" or \"none\"")
            .file(MANIFEST),
        );
    }
    for h in &m.network {
        if let Err(e) = valid_network_host(h) {
            d.push(
                Diagnostic::new(Error, "network-invalid", format!("network '{h}': {e}"))
                    .file(MANIFEST),
            );
        }
    }
    for (k, s) in &m.settings {
        if s.secret && s.kind != "string" {
            d.push(
                Diagnostic::new(
                    Error,
                    "secret-invalid",
                    format!("settings.{k}: \"secret\" only applies to string settings"),
                )
                .file(MANIFEST),
            );
        }
        if let Err(e) = check_setting(k, s, &s.default) {
            d.push(
                Diagnostic::new(
                    Error,
                    "setting-invalid",
                    format!("settings.{k}: default invalid: {e}"),
                )
                .file(MANIFEST),
            );
        }
    }
    (
        Some(Plugin {
            dir: dir.to_path_buf(),
            manifest,
        }),
        d,
    )
}
