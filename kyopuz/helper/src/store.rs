//! KYopuz's own files: Lyrics+'s settings, saved lyrics, logs, backups. They live in `%APPDATA%\KYopuz`,
//! never inside Kopuz's folders, so an update or a reset of Kopuz can't touch them.

use std::{
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

/// Serializes read-modify-write of settings and storage files: plugin calls run
/// concurrently, and two unlocked writers would drop one of the changes.
static RMW: Mutex<()> = Mutex::new(());

use anyhow::{Result, bail};
use serde_json::{Map, Value};

use crate::manifest::{self, Plugin};

static HOME_OVERRIDE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Keep every file of ours in `dir` for this process (`a test` uses a throwaway home).
pub fn set_home(dir: PathBuf) {
    let _ = HOME_OVERRIDE.set(dir);
}

pub fn home() -> PathBuf {
    if let Some(h) = HOME_OVERRIDE.get() {
        return h.clone();
    }
    if let Some(h) = std::env::var_os("KYOPUZ_HOME") {
        return PathBuf::from(h);
    }
    let appdata = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    appdata.join("KYopuz")
}

/// Lyrics+ itself comes with every version, beside this program. `KYOPUZ_LYRICS` names a folder to work on.
fn lyrics_dir() -> PathBuf {
    std::env::var_os("KYOPUZ_LYRICS").filter(|d| !d.is_empty()).map(PathBuf::from).unwrap_or_else(|| {
        let exe = std::env::current_exe().unwrap_or_default();
        exe.with_file_name("lyrics-plus")
    })
}

/// The first start takes Lyrics+'s settings, saved lyrics and translations over from the program this one
/// grew out of (`%APPDATA%\\kmh`). It copies; the old files stay as they are.
pub fn adopt_old_home() {
    let (to, Some(appdata)) = (data_dir("lyrics-plus"), std::env::var_os("APPDATA")) else { return };
    let from = PathBuf::from(appdata).join(r"kmh\data\lyrics-plus");
    // Only for the real home, and only once.
    if HOME_OVERRIDE.get().is_some() || std::env::var_os("KYOPUZ_HOME").is_some() || to.exists() || !from.is_dir() {
        return;
    }
    if let Err(e) = copy_data(&from, &to) {
        append_log("kyopuz", "error", &format!("the old Lyrics+ settings could not be taken over: {e:#}"));
    }
}

/// Copies through a folder of its own, so that a broken-off copy is never taken for a finished one.
fn copy_data(from: &Path, to: &Path) -> Result<()> {
    let part = to.with_extension("partial");
    let _ = std::fs::remove_dir_all(&part);
    std::fs::create_dir_all(&part)?;
    for name in ["settings.json", "storage.json"] {
        if from.join(name).is_file() {
            std::fs::copy(from.join(name), part.join(name))?;
        }
    }
    if from.join("db.sqlite").is_file() {
        crate::backup::copy_db(&from.join("db.sqlite"), &part.join("db.sqlite"))?;
    }
    std::fs::rename(&part, to)?;
    Ok(())
}
pub fn logs_dir() -> PathBuf {
    home().join("logs")
}
pub fn data_dir(id: &str) -> PathBuf {
    home().join("data").join(id)
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = path.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Lyrics+, the one plugin there is.
pub fn plugin_dirs() -> Vec<PathBuf> {
    vec![lyrics_dir()]
}

/// Settings = manifest defaults overlaid with saved values that still validate.
pub fn settings(p: &Plugin) -> Map<String, Value> {
    let mut values = p.default_settings();
    let saved: Map<String, Value> =
        std::fs::read_to_string(data_dir(&p.manifest.id).join("settings.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
    for (k, v) in saved {
        if let Some(s) = p.manifest.settings.get(&k)
            && let Ok(v) = manifest::check_setting(&k, s, &v)
        {
            values.insert(k, v);
        }
    }
    values
}

pub fn set_setting(p: &Plugin, key: &str, value: &Value) -> Result<Map<String, Value>> {
    let Some(schema) = p.manifest.settings.get(key) else {
        bail!(
            "'{key}' is not a setting declared in {}'s manifest",
            p.manifest.id
        );
    };
    let v = manifest::check_setting(key, schema, value).map_err(anyhow::Error::msg)?;
    let _g = RMW.lock().unwrap_or_else(|e| e.into_inner());
    let mut values = settings(p);
    values.insert(key.to_string(), v);
    write_atomic(
        &data_dir(&p.manifest.id).join("settings.json"),
        &serde_json::to_vec_pretty(&values)?,
    )?;
    Ok(values)
}

fn storage_path(id: &str) -> PathBuf {
    data_dir(id).join("storage.json")
}
pub fn storage_get(id: &str, key: &str) -> Value {
    std::fs::read_to_string(storage_path(id))
        .ok()
        .and_then(|t| serde_json::from_str::<Map<String, Value>>(&t).ok())
        .and_then(|m| m.get(key).cloned())
        .unwrap_or(Value::Null)
}
pub fn storage_set(id: &str, key: &str, value: Option<Value>) -> Result<()> {
    let _g = RMW.lock().unwrap_or_else(|e| e.into_inner());
    let mut m: Map<String, Value> = std::fs::read_to_string(storage_path(id))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    match value {
        Some(v) => m.insert(key.into(), v),
        None => m.remove(key),
    };
    let bytes = serde_json::to_vec(&m)?;
    if bytes.len() > 1 << 20 {
        bail!("storage for '{id}' would exceed 1 MiB");
    }
    write_atomic(&storage_path(id), &bytes)
}

pub fn append_log(id: &str, level: &str, text: &str) {
    use std::io::Write;
    let dir = logs_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("{id}.log"));
    // Keep logs bounded: rotate at 512 KiB.
    if std::fs::metadata(&path)
        .map(|m| m.len() > 512 * 1024)
        .unwrap_or(false)
    {
        let _ = std::fs::rename(&path, dir.join(format!("{id}.log.1")));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{} {level:5} {text}", crate::util::now_iso());
    }
}

