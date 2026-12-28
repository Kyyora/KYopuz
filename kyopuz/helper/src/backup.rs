//! Library backups: a copy of the owner's music data before anything risky.
//!
//! Kopuz's whole library (tracks, playlists, favorites, its schema) lives in one
//! SQLite database per install: `%APPDATA%\kopuz\kopuz\config\kopuz.db`, unless
//! `KOPUZ_DB_PATH` says otherwise. Kopuz Legacy (0.67.x) and the new app (1.x) use
//! the same file on Windows (both are `ProjectDirs::from("moe","kopuz","kopuz")`),
//! so there is one library, not two. our own databases
//! (`<home>\data\<id>\db.sqlite`, where Lyrics+ keeps saved lyrics) are copied
//! the same way.
//!
//! A database in WAL mode must never be copied as a file while it is live, so every
//! DB goes through SQLite's online backup API from a read-only source connection:
//! the WAL pages are included, the source is never written, and the copy is checked
//! with `PRAGMA integrity_check` before the snapshot counts as good.
//!
//! Snapshots live in `<home>\backups\<UTC yyyymmdd-hhmmss>-<reason>\` with a
//! `manifest.json`. The last five good ones are kept. Restoring is never automatic:
//! it is only `KYopuz backup restore <id>`, it refuses while Kopuz or kopuzd runs, and
//! it first takes a fresh "before-restore" snapshot of what it is about to replace.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags, backup::Backup};
use serde::{Deserialize, Serialize};

use crate::{kopuzdb, store, util, versions, win};

/// How many good snapshots are kept.
pub const KEEP: usize = 5;
/// Extra room a snapshot needs beyond twice the source size.
const RESERVE_BYTES: u64 = 200 * 1024 * 1024;
/// How often a busy database is retried.
const COPY_ATTEMPTS: u32 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Db,
    File,
}

/// One thing to back up. `path` is the live file; `label` names it in the manifest.
#[derive(Debug, Clone)]
pub struct Source {
    pub label: String,
    pub path: PathBuf,
    pub kind: Kind,
}

impl Source {
    fn db(label: impl Into<String>, path: PathBuf) -> Self {
        Self {
            label: label.into(),
            path,
            kind: Kind::Db,
        }
    }
    fn file(label: impl Into<String>, path: PathBuf) -> Self {
        Self {
            label: label.into(),
            path,
            kind: Kind::File,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbRecord {
    pub label: String,
    /// The live file this copy came from (absolute), and where a restore writes it.
    pub source: String,
    /// The copy inside the snapshot folder.
    pub file: String,
    pub bytes: u64,
    /// `MAX(_sqlx_migrations.version)` when the library uses sqlx, else `user_version`.
    pub schema_version: Option<i64>,
    pub user_version: Option<i64>,
    pub integrity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileRecord {
    pub label: String,
    pub source: String,
    pub file: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub id: String,
    pub at: String,
    pub at_unix: i64,
    /// Monotonic order of snapshot creation (1, 2, 3, …), used for "newest first".
    #[serde(default)]
    pub seq: u64,
    pub reason: String,
    pub kyopuz_version: String,
    /// Kopuz versions found when the snapshot was taken (best effort).
    pub kopuz_versions: Vec<String>,
    pub dbs: Vec<DbRecord>,
    pub files: Vec<FileRecord>,
    pub total_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct SnapshotInfo {
    pub id: String,
    pub dir: PathBuf,
    pub manifest: Manifest,
}

impl SnapshotInfo {
    pub fn bytes(&self) -> u64 {
        self.manifest.total_bytes
    }
}

// ---- paths ------------------------------------------------------------------

fn backups_dir(home: &Path) -> PathBuf {
    home.join("backups")
}

/// Every real thing worth copying: the Kopuz library, each plugin store, the
/// Kopuz settings files and our own settings. Read-only; missing files are
/// simply not in the list.
pub fn default_sources() -> Vec<Source> {
    let mut out = Vec::new();

    // The one Kopuz library. Legacy and the new app share this file on Windows.
    push_profile_sources(&mut out, &kopuzdb::db_path(None), "kopuz-library", "");

    // The official nightly keeps its own copy of the library and settings.
    if let Some(library) = nightly_library() {
        push_profile_sources(
            &mut out,
            &library,
            "kopuz-nightly-library",
            NIGHTLY,
        );
    }

    // Every plugin's store: Lyrics+ saved lyrics, edits and translations live here.
    if let Ok(rd) = fs::read_dir(store::home().join("data")) {
        for e in rd.flatten() {
            let id = e.file_name().to_string_lossy().into_owned();
            let p = e.path().join("db.sqlite");
            if p.is_file() {
                out.push(Source::db(id.to_string(), p));
            }
        }
    }

    out.sort_by(|a, b| a.label.cmp(&b.label));
    out
}

/// What the labels of everything from the nightly's own profile start with.
pub const NIGHTLY: &str = "kopuz-nightly-";

/// The library of the nightly builds, which the WinUI app uses.
pub fn nightly_library() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(appdata).join(r"kopuz\kopuz-nightly\config\kopuz.db"))
}

/// Add one Kopuz profile's library and the settings beside it when they exist.
fn push_profile_sources(out: &mut Vec<Source>, library: &Path, library_label: &str, prefix: &str) {
    if library.is_file() {
        out.push(Source::db(library_label, library.to_path_buf()));
    }
    let Some(config) = library.parent() else {
        return;
    };
    for name in ["settings.toml", "settings.local.toml"] {
        let p = config.join(name);
        if p.is_file() {
            out.push(Source::file(
                format!("{prefix}{}", name.trim_end_matches(".toml")),
                p,
            ));
        }
    }
    let dropins = config.join("settings.d");
    if let Ok(rd) = fs::read_dir(&dropins) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("toml")) && p.is_file() {
                let name = p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                out.push(Source::file(format!("{prefix}settings.d-{name}"), p));
            }
        }
    }
}

/// The Kopuz our current version is made from.
pub fn detected_kopuz_versions() -> Vec<String> {
    let current = versions::root().ok().and_then(|r| versions::app(&r, versions::state(&r).current.as_deref()?));
    current.map(|a| a.info.kopuz.to_string()).into_iter().collect()
}

// ---- snapshot ---------------------------------------------------------------

/// Take a snapshot with the real home and the real source paths.
pub fn snapshot(reason: &str) -> Result<SnapshotInfo> {
    let sources = default_sources();
    if sources.is_empty() {
        bail!("nothing to back up: no Kopuz library, plugin store or settings file was found");
    }
    snapshot_at(
        &store::home(),
        &sources,
        &detected_kopuz_versions(),
        reason,
        KEEP,
    )
}

/// Take a snapshot into `home` from `sources`. `keep == 0` disables pruning (the
/// "before-restore" snapshot must not prune the snapshot being restored).
pub fn snapshot_at(
    home: &Path,
    sources: &[Source],
    kopuz_versions: &[String],
    reason: &str,
    keep: usize,
) -> Result<SnapshotInfo> {
    let present: Vec<&Source> = sources.iter().filter(|s| s.path.is_file()).collect();
    if present.is_empty() {
        bail!("nothing to back up: none of the source files exist");
    }

    let root = backups_dir(home);
    fs::create_dir_all(&root)
        .with_context(|| format!("create the backup folder {}", root.display()))?;

    let needed = present
        .iter()
        .map(|s| source_size(&s.path))
        .sum::<u64>()
        .saturating_mul(2)
        .saturating_add(RESERVE_BYTES);
    let free = free_disk_bytes(&root)
        .context("check free disk space for the backup")?;
    if free < needed {
        bail!(
            "not enough free disk space for a backup: need {} but only {} is free in {}",
            human_bytes(needed),
            human_bytes(free),
            root.display()
        );
    }

    let (at_unix, stamp) = now_stamp();
    let seq = list_at(home)
        .iter()
        .map(|s| s.manifest.seq)
        .max()
        .unwrap_or(0)
        + 1;
    let id = unique_id(&root, &stamp, reason);
    let dir = root.join(&id);
    fs::create_dir_all(dir.join("dbs"))?;
    fs::create_dir_all(dir.join("files"))?;

    let result = (|| -> Result<Manifest> {
        let mut dbs = Vec::new();
        let mut files = Vec::new();
        let mut total = 0u64;

        for (i, src) in present.iter().filter(|s| s.kind == Kind::Db).enumerate() {
            let rel = format!("dbs/{i:02}-{}.sqlite", slug(&src.label, 24));
            let dst = dir.join(&rel);
            copy_db(&src.path, &dst)
                .with_context(|| format!("back up {}", src.path.display()))?;
            let (user_version, schema_version, integrity) = inspect(&dst)
                .with_context(|| format!("check the copy of {}", src.path.display()))?;
            if integrity != "ok" {
                bail!(
                    "the copy of {} failed its integrity check: {integrity}",
                    src.path.display()
                );
            }
            let bytes = dst.metadata()?.len();
            total += bytes;
            dbs.push(DbRecord {
                label: src.label.clone(),
                source: src.path.display().to_string(),
                file: rel,
                bytes,
                schema_version,
                user_version,
                integrity,
            });
        }

        for src in present.iter().filter(|s| s.kind == Kind::File) {
            let i = files.len();
            let rel = format!("files/{i:02}-{}", slug(&src.label, 40));
            let dst = dir.join(&rel);
            fs::copy(&src.path, &dst)
                .with_context(|| format!("back up {}", src.path.display()))?;
            let bytes = dst.metadata()?.len();
            total += bytes;
            files.push(FileRecord {
                label: src.label.clone(),
                source: src.path.display().to_string(),
                file: rel,
                bytes,
            });
        }

        let manifest = Manifest {
            id: id.clone(),
            at: util::now_iso(),
            at_unix,
            seq,
            reason: reason.to_string(),
            kyopuz_version: env!("CARGO_PKG_VERSION").to_string(),
            kopuz_versions: kopuz_versions.to_vec(),
            dbs,
            files,
            total_bytes: total,
        };
        store::write_atomic(
            &dir.join("manifest.json"),
            &serde_json::to_vec_pretty(&manifest)?,
        )?;
        Ok(manifest)
    })();

    let manifest = match result {
        Ok(m) => m,
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            return Err(e);
        }
    };

    record_schema_seen(home, &manifest);
    if keep > 0 {
        let _ = prune_at(home, keep, None);
    }
    Ok(SnapshotInfo { id, dir, manifest })
}

/// `<home>\backups\schema-seen.json`: Kopuz version -> newest library schema seen
/// while it was installed. Never pruned, so the downgrade guard keeps its evidence
/// after the snapshots that recorded it are gone. Best effort.
fn schema_ledger(home: &Path) -> PathBuf {
    backups_dir(home).join("schema-seen.json")
}

fn read_schema_ledger(home: &Path) -> std::collections::BTreeMap<String, i64> {
    fs::read(schema_ledger(home))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn record_schema_seen(home: &Path, m: &Manifest) {
    let Some(schema) = m
        .dbs
        .iter()
        .filter(|d| d.label == "kopuz-library")
        .filter_map(|d| d.schema_version)
        .max()
    else {
        return;
    };
    let mut ledger = read_schema_ledger(home);
    for v in &m.kopuz_versions {
        let e = ledger.entry(v.trim().to_string()).or_insert(schema);
        *e = (*e).max(schema);
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&ledger) {
        let _ = store::write_atomic(&schema_ledger(home), &bytes);
    }
}

/// Size a DB will add to a copy: its main file plus an uncheckpointed WAL.
fn source_size(path: &Path) -> u64 {
    let main = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let wal = fs::metadata(sidecar(path, "-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    main.saturating_add(wal)
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

/// Remove SQLite's `-wal` and `-shm` beside a database file, if present.
fn remove_sidecars(db: &Path) {
    let _ = fs::remove_file(sidecar(db, "-wal"));
    let _ = fs::remove_file(sidecar(db, "-shm"));
}

pub fn copy_db(src: &Path, dst: &Path) -> Result<()> {
    let mut last: Option<rusqlite::Error> = None;
    for attempt in 0..COPY_ATTEMPTS {
        match copy_db_once(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) if is_busy(&e) && attempt + 1 < COPY_ATTEMPTS => {
                last = Some(e);
                let _ = fs::remove_file(dst);
                std::thread::sleep(Duration::from_millis(300 * u64::from(attempt + 1)));
            }
            Err(e) => return Err(anyhow::Error::new(e)).context("copy the database"),
        }
    }
    Err(anyhow::Error::new(
        last.expect("a busy copy records its last error"),
    ))
    .context("copy the database: it stayed busy")
}

fn copy_db_once(src: &Path, dst: &Path) -> rusqlite::Result<()> {
    // Read-only, no writes to the live file, and the WAL is read through this
    // connection (never a plain file copy of a live WAL database).
    let from = Connection::open_with_flags(
        src,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    from.busy_timeout(Duration::from_secs(10))?;
    from.pragma_update(None, "query_only", true)?;
    let mut to = Connection::open(dst)?;
    {
        let backup = Backup::new(&from, &mut to)?;
        backup.run_to_completion(256, Duration::from_millis(10), None)?;
    }
    // The copied page 1 can still name WAL mode. Make the snapshot a plain,
    // self-contained database, so a later restore never needs the source's WAL.
    to.pragma_update(None, "journal_mode", "DELETE")?;
    Ok(())
}

fn is_busy(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

/// `(user_version, schema_version, integrity_check)` of a database file.
fn inspect(path: &Path) -> Result<(Option<i64>, Option<i64>, String)> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    let (user, schema) = read_versions(&conn);
    Ok((user, schema, integrity))
}

/// Kopuz stores its schema version in sqlx's `_sqlx_migrations`; other databases
/// (the plugin store) may only have `PRAGMA user_version`.
fn read_versions(conn: &Connection) -> (Option<i64>, Option<i64>) {
    let user = conn
        .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
        .ok();
    let sqlx = conn
        .query_row(
            "SELECT MAX(version) FROM _sqlx_migrations WHERE success = 1",
            [],
            |r| r.get::<_, Option<i64>>(0),
        )
        .ok()
        .flatten();
    (user, sqlx.or(user))
}

// ---- list, prune, restore ---------------------------------------------------

/// Newest first.
pub fn list() -> Vec<SnapshotInfo> {
    list_at(&store::home())
}

pub fn list_at(home: &Path) -> Vec<SnapshotInfo> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(backups_dir(home)) else {
        return out;
    };
    for e in rd.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let Ok(text) = fs::read_to_string(dir.join("manifest.json")) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_str::<Manifest>(&text) else {
            continue;
        };
        let id = dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| manifest.id.clone());
        out.push(SnapshotInfo { id, dir, manifest });
    }
    out.sort_by(|a, b| {
        b.manifest
            .seq
            .cmp(&a.manifest.seq)
            .then_with(|| b.id.cmp(&a.id))
    });
    out
}

fn prune_at(home: &Path, keep: usize, protect: Option<&str>) -> Result<()> {
    let mut kept = 0;
    for s in list_at(home) {
        if protect == Some(s.id.as_str()) || kept < keep {
            kept += 1;
            continue;
        }
        fs::remove_dir_all(&s.dir)
            .with_context(|| format!("prune the old backup {}", s.dir.display()))?;
    }
    Ok(())
}

/// True when either Kopuz app or kopuzd is running. Restoring under a live owner
/// would corrupt the library, so this is a refusal, not a warning.
pub fn any_kopuz_running() -> bool {
    win::processes().iter().any(|p| p.exe.to_ascii_lowercase().starts_with("kopuz"))
}

/// Put a snapshot back. Never automatic.
pub fn restore(id: &str) -> Result<SnapshotInfo> {
    let root = crate::versions::root()?;
    let _still = crate::versions::hold_library(&root);
    // One that is only there for a phone may go; with an app open nothing is ended.
    crate::versions::end_service(&root);
    restore_at(&store::home(), id, &|| {
        any_kopuz_running() || other_helper_running()
    })
}

/// Another process of ours (tray, helper, host) may hold a plugin store open; writing
/// over it would be overwritten again or fail half-way.
fn other_helper_running() -> bool {
    let (me, phone) = (std::process::id(), crate::phone::pid());
    win::processes()
        .iter()
        .any(|p| p.pid != me && Some(p.pid) != phone && p.exe.eq_ignore_ascii_case("KYopuz.exe"))
}

pub fn restore_at(
    home: &Path,
    id: &str,
    running: &dyn Fn() -> bool,
) -> Result<SnapshotInfo> {
    restore_only_at(home, id, &|_| true, running)
}

/// Put back only the parts of a snapshot whose label `only` accepts; the rest is not touched.
pub fn restore_only_at(
    home: &Path,
    id: &str,
    only: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
) -> Result<SnapshotInfo> {
    if running() {
        bail!(
            "Kopuz, kopuzd or another KYopuz process (tray, helper) is running; close them first, then restore {id}"
        );
    }
    let mut snap = load_at(home, id)?;
    snap.manifest.dbs.retain(|d| only(&d.label));
    snap.manifest.files.retain(|f| only(&f.label));

    // A backup that does not check out is not a backup.
    for db in &snap.manifest.dbs {
        let copy = snap.dir.join(&db.file);
        let (_, _, integrity) = inspect(&copy)
            .with_context(|| format!("check the backup copy {}", copy.display()))?;
        if integrity != "ok" {
            bail!(
                "backup {id} is damaged ({}: {integrity}); refusing to restore it",
                db.label
            );
        }
    }

    // Snapshot exactly what is about to be overwritten first (nothing, on a fresh
    // install). The snapshot is required whenever there is something to lose.
    let sources: Vec<Source> = snap
        .manifest
        .dbs
        .iter()
        .map(|d| Source::db(d.label.clone(), PathBuf::from(&d.source)))
        .chain(
            snap.manifest
                .files
                .iter()
                .map(|f| Source::file(f.label.clone(), PathBuf::from(&f.source))),
        )
        .collect();
    if sources.iter().any(|s| s.path.is_file()) {
        let _before = snapshot_at(
            home,
            &sources,
            &snap.manifest.kopuz_versions,
            "before-restore",
            0,
        )?;
    }

    // Stage every file beside its destination first, so a full disk or a locked
    // folder fails before anything live is replaced; then swap them in.
    let items: Vec<(PathBuf, PathBuf, bool)> = snap
        .manifest
        .dbs
        .iter()
        .map(|d| (snap.dir.join(&d.file), PathBuf::from(&d.source), true))
        .chain(
            snap.manifest
                .files
                .iter()
                .map(|f| (snap.dir.join(&f.file), PathBuf::from(&f.source), false)),
        )
        .collect();
    let staged = |dest: &Path| {
        let mut s = dest.as_os_str().to_owned();
        s.push(".ky-restore");
        PathBuf::from(s)
    };
    let staging = (|| -> Result<()> {
        for (from, dest, _) in &items {
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .with_context(|| format!("create {}", parent.display()))?;
            }
            fs::copy(from, staged(dest))
                .with_context(|| format!("stage {}", dest.display()))?;
        }
        Ok(())
    })();
    if let Err(e) = staging {
        for (_, dest, _) in &items {
            let _ = fs::remove_file(staged(dest));
        }
        return Err(e.context("nothing was changed"));
    }
    for (_, dest, is_db) in &items {
        // A stale WAL/SHM beside the restored file would be applied on top of it.
        if *is_db {
            remove_sidecars(dest);
        }
        fs::rename(staged(dest), dest)
            .with_context(|| format!("restore {}", dest.display()))?;
    }

    prune_at(home, KEEP, Some(id))?;
    Ok(snap)
}

fn load_at(home: &Path, id: &str) -> Result<SnapshotInfo> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        bail!("'{id}' is not a snapshot id (see `KYopuz backup list`)");
    }
    let dir = backups_dir(home).join(id);
    let manifest_path = dir.join("manifest.json");
    let text = fs::read_to_string(&manifest_path).with_context(|| {
        format!(
            "no backup '{id}' (looked for {})",
            manifest_path.display()
        )
    })?;
    let manifest: Manifest = serde_json::from_str(&text)
        .with_context(|| format!("read {}", manifest_path.display()))?;
    Ok(SnapshotInfo {
        id: id.to_string(),
        dir,
        manifest,
    })
}

// ---- downgrade guard --------------------------------------------------------

/// The schema of the library the app uses (read-only; never created).
pub fn nightly_schema() -> Option<i64> {
    schema_of(&nightly_library()?)
}

fn schema_of(path: &Path) -> Option<i64> {
    if !path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    conn.busy_timeout(Duration::from_secs(2)).ok()?;
    let (_, schema) = read_versions(&conn);
    schema
}

// ---- CLI --------------------------------------------------------------------

pub enum Cli {
    Now { reason: String },
    List { json: bool },
    Restore { id: String },
}

pub fn cli(cmd: Cli) -> Result<()> {
    match cmd {
        Cli::Now { reason } => {
            let s = snapshot(&reason)?;
            println!(
                "Backup {} saved: {}, why: {}.",
                s.id,
                human_bytes(s.bytes()),
                s.manifest.reason
            );
            if !s.manifest.kopuz_versions.is_empty() {
                println!("Kopuz: {}.", s.manifest.kopuz_versions.join(", "));
            }
            println!("Restore it with `KYopuz backup restore {}`.", s.id);
        }
        Cli::List { json } => {
            let all = list();
            if json {
                let manifests: Vec<&Manifest> = all.iter().map(|s| &s.manifest).collect();
                println!("{}", serde_json::to_string_pretty(&manifests)?);
                return Ok(());
            }
            if all.is_empty() {
                println!("No backups yet. `KYopuz backup now` makes one.");
                return Ok(());
            }
            println!(
                "{:<34} {:<20} {:<18} {:>10}  STATE",
                "ID", "WHEN (UTC)", "WHY", "SIZE"
            );
            for s in all {
                println!(
                    "{:<34} {:<20} {:<18} {:>10}  ok",
                    s.id,
                    s.manifest.at.get(..19).unwrap_or(&s.manifest.at),
                    truncate(&s.manifest.reason, 18),
                    human_bytes(s.bytes())
                );
            }
        }
        Cli::Restore { id } => {
            if any_kopuz_running() {
                bail!("Kopuz or kopuzd is running; close it, then restore {id}");
            }
            let s = restore(&id)?;
            println!(
                "Restored backup {} ({}). Close and reopen Kopuz to see the library.",
                s.id,
                human_bytes(s.bytes())
            );
        }
    }
    Ok(())
}

// ---- small helpers ----------------------------------------------------------

fn now_stamp() -> (i64, String) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let iso = util::now_iso();
    let stamp = if iso.len() >= 19 {
        format!(
            "{}-{}",
            iso[0..10].replace('-', ""),
            iso[11..19].replace(':', "")
        )
    } else {
        "00000000-000000".to_string()
    };
    (secs, stamp)
}

fn unique_id(root: &Path, stamp: &str, reason: &str) -> String {
    let base = format!("{stamp}-{}", slug(reason, 40));
    let mut id = base.clone();
    let mut n = 2;
    while root.join(&id).exists() {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

fn slug(text: &str, max: usize) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_matches('-');
    let out = if out.len() > max { &out[..max] } else { out };
    if out.is_empty() {
        "snapshot".to_string()
    } else {
        out.to_string()
    }
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i + 1 < UNITS.len() {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", UNITS[i])
    }
}

fn free_disk_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kyopuz-backup-{}-{tag}", util::random_token()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// A WAL database with pages that are only in the WAL (autocheckpoint off),
    /// held open by the returned connection, like Kopuz holding its library.
    fn wal_db(path: &Path, rows: i64) -> Connection {
        let c = Connection::open(path).unwrap();
        let mode: String = c
            .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        c.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        c.execute_batch(
            "CREATE TABLE tracks(id INTEGER PRIMARY KEY, title TEXT NOT NULL);\
             PRAGMA user_version = 7;",
        )
        .unwrap();
        for i in 0..rows {
            c.execute("INSERT INTO tracks(title) VALUES (?1)", [format!("t{i}")])
                .unwrap();
        }
        c
    }

    fn count_rows(path: &Path) -> i64 {
        let c = Connection::open(path).unwrap();
        c.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn nightly_profile_sources_are_included_with_their_own_labels() {
        let root = tdir("nightly");
        let main = root.join("kopuz").join("config");
        let nightly = root.join("kopuz-nightly").join("config");
        fs::create_dir_all(&main).unwrap();
        fs::create_dir_all(nightly.join("settings.d")).unwrap();
        fs::write(main.join("kopuz.db"), b"db").unwrap();
        fs::write(nightly.join("kopuz.db"), b"db").unwrap();
        fs::write(nightly.join("settings.toml"), b"a=1").unwrap();
        fs::write(nightly.join("settings.local.toml"), b"b=2").unwrap();
        fs::write(nightly.join("settings.d").join("extra.toml"), b"c=3").unwrap();
        let mut out = Vec::new();
        push_profile_sources(&mut out, &main.join("kopuz.db"), "kopuz-library", "");
        push_profile_sources(
            &mut out,
            &nightly.join("kopuz.db"),
            "kopuz-nightly-library",
            "kopuz-nightly-",
        );
        let mut labels: Vec<&str> = out.iter().map(|s| s.label.as_str()).collect();
        labels.sort();
        assert_eq!(
            labels,
            vec![
                "kopuz-library",
                "kopuz-nightly-library",
                "kopuz-nightly-settings",
                "kopuz-nightly-settings.d-extra.toml",
                "kopuz-nightly-settings.local",
            ]
        );
        let lib = out
            .iter()
            .find(|s| s.label == "kopuz-nightly-library")
            .unwrap();
        assert_eq!(lib.path, nightly.join("kopuz.db"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn snapshot_keeps_uncheckpointed_wal_rows_and_checks_integrity() {
        let root = tdir("wal");
        let db = root.join("kopuz.db");
        let writer = wal_db(&db, 200);
        let before = fs::metadata(&db).unwrap();
        let sources = vec![Source::db("kopuz-library", db.clone())];
        let home = root.join("home");

        let snap = snapshot_at(&home, &sources, &["1.0.1".to_string()], "manual", KEEP).unwrap();
        assert!(snap.dir.join("manifest.json").is_file());
        assert_eq!(snap.manifest.dbs.len(), 1);
        let rec = &snap.manifest.dbs[0];
        assert_eq!(rec.integrity, "ok");
        assert_eq!(rec.schema_version, Some(7));
        assert_eq!(rec.user_version, Some(7));

        let copy = snap.dir.join(&rec.file);
        assert_eq!(count_rows(&copy), 200, "rows from the WAL are in the copy");

        let after = fs::metadata(&db).unwrap();
        assert_eq!(before.len(), after.len(), "the live DB was not written");
        assert_eq!(
            before.modified().unwrap(),
            after.modified().unwrap(),
            "the live DB's mtime did not change"
        );
        drop(writer);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_source_that_is_not_a_database_fails_and_leaves_nothing() {
        let root = tdir("bad");
        let db = root.join("kopuz.db");
        fs::write(&db, b"definitely not sqlite").unwrap();
        let home = root.join("home");
        let sources = vec![Source::db("kopuz-library", db)];
        assert!(snapshot_at(&home, &sources, &[], "manual", KEEP).is_err());
        assert!(list_at(&home).is_empty(), "the failed snapshot was deleted");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn retention_keeps_the_last_five() {
        let root = tdir("keep");
        let db = root.join("plugin.db");
        drop(wal_db(&db, 3));
        let home = root.join("home");
        let sources = vec![Source::db("lyrics-plus", db)];
        for i in 0..7 {
            snapshot_at(&home, &sources, &[], &format!("t{i}"), KEEP).unwrap();
        }
        let all = list_at(&home);
        assert_eq!(all.len(), KEEP);
        let reasons: Vec<&str> = all.iter().map(|s| s.manifest.reason.as_str()).collect();
        assert_eq!(reasons, vec!["t6", "t5", "t4", "t3", "t2"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn schema_seen_survives_pruning() {
        let root = tdir("ledger");
        let db = root.join("kopuz.db");
        drop(wal_db(&db, 1));
        let home = root.join("home");
        let sources = vec![Source::db("kopuz-library", db)];
        snapshot_at(&home, &sources, &["1.0.0".to_string()], "old", KEEP).unwrap();
        for i in 0..KEEP {
            snapshot_at(&home, &sources, &["1.0.1".to_string()], &format!("n{i}"), KEEP).unwrap();
        }
        assert!(
            list_at(&home)
                .iter()
                .all(|s| s.manifest.kopuz_versions != ["1.0.0"]),
            "the 1.0.0 snapshot was pruned"
        );
        let ledger = read_schema_ledger(&home);
        assert_eq!(ledger.get("1.0.0"), Some(&7));
        assert_eq!(ledger.get("1.0.1"), Some(&7));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_refuses_while_running_and_round_trips() {
        let root = tdir("restore");
        let db = root.join("kopuz.db");
        drop(wal_db(&db, 50));
        let home = root.join("home");
        let sources = vec![Source::db("kopuz-library", db.clone())];
        let snap = snapshot_at(&home, &sources, &["1.0.1".to_string()], "manual", KEEP).unwrap();

        let c = Connection::open(&db).unwrap();
        c.execute("DELETE FROM tracks", []).unwrap();
        drop(c);
        assert_eq!(count_rows(&db), 0);

        let err = restore_at(&home, &snap.id, &|| true).unwrap_err().to_string();
        assert!(err.contains("running"), "unexpected error: {err}");

        let restored = restore_at(&home, &snap.id, &|| false).unwrap();
        assert_eq!(restored.id, snap.id);
        assert_eq!(count_rows(&db), 50);
        // The pre-restore snapshot exists too, newest first.
        let all = list_at(&home);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].manifest.reason, "before-restore");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_wal_and_shm_are_removed() {
        let root = tdir("sidecars");
        let db = root.join("kopuz.db");
        fs::write(&db, b"x").unwrap();
        fs::write(sidecar(&db, "-wal"), b"stale").unwrap();
        fs::write(sidecar(&db, "-shm"), b"stale").unwrap();
        remove_sidecars(&db);
        assert!(!sidecar(&db, "-wal").exists());
        assert!(!sidecar(&db, "-shm").exists());
        assert!(db.exists(), "the database itself is untouched");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_rejects_an_id_that_is_a_path() {
        let root = tdir("id");
        let home = root.join("home");
        assert!(load_at(&home, "../config").is_err());
        assert!(load_at(&home, "no-such-backup").is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
