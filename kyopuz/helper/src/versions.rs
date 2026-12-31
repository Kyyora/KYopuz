//! The installed versions, what is new on GitHub, and the way back.
//!
//! Every version is a pair: our own version (`ours`) and the Kopuz it is made from (`kopuz`). That is
//! what gives the two updaters: one looks for the same `ours` on a newer Kopuz, the other for a newer
//! `ours` on the same Kopuz (see [`offers`]). A pack holds all of it: the app, its `kopuzd.exe`, this
//! helper and Lyrics+.
//!
//! Root is `%LOCALAPPDATA%\KYopuz`. Every complete version lives in `root\app\<ours>+<kopuz>\`, an
//! unpack in progress in `root\app\.<id>.partial\`, and what to start and its way back in `root\app.json`.
//!
//! `choose` counts starts that never got the window up and goes back by itself when a new version
//! keeps failing. Going back to an app that cannot read the current library schema first restores
//! the backup taken before the update, after saving the library as it is now.

use std::{
    collections::HashSet,
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

use crate::{backup, github, start, store, win};

const APP_DIR: &str = "app";
const STATE_FILE: &str = "app.json";
pub const INFO_FILE: &str = "ky-app.json";
/// This helper, both in every pack and once at the root, where the shortcuts point.
pub const PROGRAM: &str = "KYopuz.exe";
const BACKUP_MAX_AGE: i64 = 24 * 60 * 60;
pub(crate) const NO_LYRICS_MARKER: &str = "0 no-lyrics";

/// `ky-app.json` inside every pack, and the hidden first line of a release's text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Info {
    /// KYopuz's own version, as in `1.0.0`.
    pub ours: Version,
    /// Kopuz's version, as in `1.3.0-nightly.20261224`.
    pub kopuz: Version,
    /// The newest library this Kopuz can read.
    #[serde(default)]
    pub schema: i64,
    #[serde(default)]
    pub made: String,
    /// What is new, in plain lines.
    #[serde(default)]
    pub news: News,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct News {
    #[serde(default)]
    pub ours: Vec<String>,
    #[serde(default)]
    pub kopuz: Vec<String>,
    /// Kopuz's own release notes, as `kyopuz/build/kopuz-notes.ps1` tidies them, passed on to the app untouched.
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    pub notes: serde_json::Value,
}

impl Info {
    /// The pair as one word: its folder's name.
    pub fn id(&self) -> String {
        format!("{}+{}", self.ours, self.kopuz)
    }
}

/// A version that went back by itself, or why it could not.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Notice {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// `app.json`: which version to start and what is known about the ones that came before.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct State {
    pub current: Option<String>,
    #[serde(default)]
    pub previous: Option<String>,
    #[serde(default)]
    pub good: Vec<String>,
    #[serde(default)]
    pub tries: u32,
    #[serde(default)]
    pub library_backup: Option<String>,
    #[serde(default)]
    pub notice: Option<Notice>,
    /// Versions that did not start here. They are not offered again.
    #[serde(default)]
    pub failed: Vec<String>,
}

/// One complete version: a folder under `root\app`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct App {
    pub dir: PathBuf,
    pub id: String,
    pub info: Info,
}

/// What `go_back` did, or the backup date the caller needs to confirm before it changes anything.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "step")]
pub enum Back {
    #[serde(rename = "went-back")]
    Went {
        from: String,
        to: String,
        restored_library: bool,
    },
    #[serde(rename = "needs-library")]
    NeedsLibrary { backup_date: String },
}

/// Where KYopuz lives, whether or not it is installed yet. A sandbox names its own place.
pub fn root() -> Result<PathBuf> {
    if let Some(r) = std::env::var_os("KYOPUZ_ROOT").filter(|r| !r.is_empty()) {
        return Ok(PathBuf::from(r));
    }
    let local = std::env::var_os("LOCALAPPDATA").context("LOCALAPPDATA is not set")?;
    Ok(PathBuf::from(local).join("KYopuz"))
}

pub fn norm_path(p: &Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix("\\\\?\\").unwrap_or(&s);
    s.trim_end_matches('\\').to_ascii_lowercase()
}

// ---- state and installed versions -----------------------------------------

pub fn state(root: &Path) -> State {
    fs::read_to_string(root.join(STATE_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_state(root: &Path, st: &State) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(st).context("serialize the state")?;
    store::write_atomic(&root.join(STATE_FILE), &bytes)
        .with_context(|| format!("write {}", root.join(STATE_FILE).display()))
}

/// One installed version, or None when its folder is incomplete or belongs to another one.
pub fn app(root: &Path, id: &str) -> Option<App> {
    if id.is_empty() || id.starts_with('.') || id.contains(['\\', '/', ':']) {
        return None;
    }
    let dir = root.join(APP_DIR).join(id);
    if !dir.join("Kopuz.exe").is_file() || !dir.join("kopuzd.exe").is_file() {
        return None;
    }
    let info: Info = serde_json::from_str(&fs::read_to_string(dir.join(INFO_FILE)).ok()?).ok()?;
    (info.id() == id).then(|| App { dir, id: id.to_string(), info })
}

/// Every complete version, newest first.
pub fn installed(root: &Path) -> Vec<App> {
    let mut out: Vec<App> = fs::read_dir(root.join(APP_DIR))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| app(root, e.file_name().to_str()?))
        .collect();
    out.sort_by(|a, b| (&b.info.ours, &b.info.kopuz).cmp(&(&a.info.ours, &a.info.kopuz)));
    out
}

// ---- what GitHub has ------------------------------------------------------

/// A published pack.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Release {
    pub info: Info,
    pub name: String,
    pub url: String,
    pub sums_url: String,
    pub size: u64,
    pub published: String,
}

/// The releases of our repository that hold a pack. Each says what it is in a comment nobody sees:
/// `<!-- kyopuz {"ours":"1.0.0","kopuz":"1.3.0-nightly.20261224",…} -->`.
fn parse_releases(list: &Value) -> Result<Vec<Release>> {
    let mut out = Vec::new();
    for r in list.as_array().context("GitHub's answer is not a list")? {
        if r["draft"] == true {
            continue;
        }
        let Some(info) = r["body"]
            .as_str()
            .and_then(|b| b.split_once("<!-- kyopuz ")?.1.split_once("-->"))
            .and_then(|(about, _)| serde_json::from_str::<Info>(about).ok())
        else {
            continue;
        };
        let asset = |want: &dyn Fn(&str) -> bool| {
            r["assets"].as_array()?.iter().find(|a| a["name"].as_str().is_some_and(want))
        };
        let (Some(pack), Some(sums)) = (
            asset(&|n| n.starts_with("KYopuz-") && n.ends_with(".zip")),
            asset(&|n| n == "SHA256SUMS.txt"),
        ) else {
            continue;
        };
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        out.push(Release {
            info,
            name: text(&pack["name"]),
            url: text(&pack["browser_download_url"]),
            sums_url: text(&sums["browser_download_url"]),
            size: pack["size"].as_u64().unwrap_or(0),
            published: text(&r["published_at"]),
        });
    }
    Ok(out)
}

pub fn fetch_releases() -> Result<Vec<Release>> {
    parse_releases(&github::api("releases?per_page=60")?)
}

/// A Kopuz version our changes do not fit yet: the robot opens an issue for it and closes it once it fits.
fn fetch_waiting() -> Option<String> {
    let list = github::api("issues?labels=kopuz-clash&state=open&per_page=1").ok()?;
    waiting_in(&list)
}

/// Its title starts "Kopuz 1.3.0-nightly.20261230 ".
fn waiting_in(list: &Value) -> Option<String> {
    let word = list[0]["title"].as_str()?.strip_prefix("Kopuz ")?.split(' ').next()?;
    Version::parse(word).ok().map(|v| v.to_string())
}

/// One updater's answer: the version to go to, and whether it brings the other half along too.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Offer {
    pub id: String,
    pub info: Info,
    pub size: u64,
    pub together: bool,
}

/// What Kopuz's updater and KYopuz's updater offer to someone who has `now`.
///
/// Each prefers a pack that changes only its own half. When there is none, because we never build old
/// halves again, it offers the one that moves the other half too, and says so. Nothing ever goes back,
/// and test versions of ours are only for those who run one.
pub fn offers(now: &Info, list: &[Release], failed: &[String]) -> (Option<Offer>, Option<Offer>) {
    let fits: Vec<&Release> = list
        .iter()
        .filter(|r| !failed.contains(&r.info.id()))
        .filter(|r| r.info.ours.pre.is_empty() || !now.ours.pre.is_empty())
        .filter(|r| r.info.ours >= now.ours && r.info.kopuz >= now.kopuz)
        .collect();
    let offer = |r: &&Release, together: bool| Offer {
        id: r.info.id(),
        info: r.info.clone(),
        size: r.size,
        together,
    };
    let kopuz = fits
        .iter()
        .filter(|r| r.info.kopuz > now.kopuz && r.info.ours == now.ours)
        .max_by_key(|r| &r.info.kopuz)
        .map(|r| offer(r, false))
        .or_else(|| {
            let newer = fits.iter().filter(|r| r.info.kopuz > now.kopuz);
            newer.max_by_key(|r| (&r.info.kopuz, &r.info.ours)).map(|r| offer(r, true))
        });
    let ours = fits
        .iter()
        .filter(|r| r.info.ours > now.ours && r.info.kopuz == now.kopuz)
        .max_by_key(|r| &r.info.ours)
        .map(|r| offer(r, false))
        .or_else(|| {
            let newer = fits.iter().filter(|r| r.info.ours > now.ours);
            newer
                .max_by_key(|r| (&r.info.ours, std::cmp::Reverse(&r.info.kopuz)))
                .map(|r| offer(r, true))
        });
    (kopuz, ours)
}

/// One line of the Updates page's list of all versions.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Listed {
    pub id: String,
    pub ours: Version,
    pub kopuz: Version,
    pub size: u64,
    pub published: String,
    /// Whether it can read the library as it is now.
    pub fits: bool,
    /// What is new in this KYopuz, for one the app that asks has never heard of.
    pub news: Vec<String>,
}

/// Every version there is, newest first.
fn listed(list: &[Release], lib_schema: Option<i64>) -> Vec<Listed> {
    let mut all: Vec<Listed> = list
        .iter()
        .map(|r| Listed {
            id: r.info.id(),
            ours: r.info.ours.clone(),
            kopuz: r.info.kopuz.clone(),
            size: r.size,
            published: r.published.clone(),
            fits: lib_schema.is_none_or(|s| s <= r.info.schema),
            news: r.info.news.ours.clone(),
        })
        .collect();
    all.sort_by(|a, b| (&b.ours, &b.kopuz).cmp(&(&a.ours, &a.kopuz)));
    all
}

// ---- install, activate, prune ---------------------------------------------

/// Every file of the zip with its place under `dest`, or an error if one would land outside it.
fn unpack(zip: &[u8], mut each: impl FnMut(&Path, bool, &mut dyn std::io::Read) -> Result<()>) -> Result<()> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).context("read the pack")?;
    for i in 0..archive.len() {
        if archive.by_index(i)?.enclosed_name().is_none() {
            bail!("unsafe path in the pack: {}", archive.by_index(i)?.name());
        }
    }
    for i in 0..archive.len() {
        let mut f = archive.by_index(i)?;
        let Some(rel) = f.enclosed_name() else { continue };
        let dir = f.is_dir();
        each(&rel, dir, &mut f)?;
    }
    Ok(())
}

fn zip_info(zip: &[u8]) -> Result<Info> {
    let mut found = None;
    unpack(zip, |rel, _, f| {
        if rel == Path::new(INFO_FILE) {
            let mut text = String::new();
            f.read_to_string(&mut text)?;
            found = Some(text);
        }
        Ok(())
    })?;
    let text = found.with_context(|| format!("the pack contains no {INFO_FILE}"))?;
    serde_json::from_str(&text).with_context(|| format!("read {INFO_FILE}"))
}

/// The sha256 for `name` from a `SHA256SUMS.txt` (`<hex>  <file name>`).
fn sums_hash(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let mut parts = line.trim_start_matches('\u{feff}').split_whitespace();
        let (hash, file) = (parts.next()?, parts.next()?);
        (file.trim_start_matches('*') == name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| hash.to_ascii_lowercase())
    })
}

/// Verify `zip` against `sums`, unpack to `app\.<id>.partial`, check it complete, then rename.
pub fn install_zip(root: &Path, zip: &[u8], sums: &str, name: &str) -> Result<App> {
    let want = sums_hash(sums, name).with_context(|| format!("SHA256SUMS.txt has no line for {name}"))?;
    let got = format!("{:x}", Sha256::digest(zip));
    if want != got {
        bail!("SHA-256 mismatch for {name}: release says {want}, download is {got}; discarded");
    }
    let id = zip_info(zip)?.id();
    let apps = root.join(APP_DIR);
    let partial = apps.join(format!(".{id}.partial"));
    let _ = fs::remove_dir_all(&partial);
    let result = (|| -> Result<()> {
        fs::create_dir_all(&partial).with_context(|| format!("create {}", partial.display()))?;
        unpack(zip, |rel, is_dir, f| {
            let to = partial.join(rel);
            if is_dir {
                fs::create_dir_all(&to)?;
                return Ok(());
            }
            if let Some(p) = to.parent() {
                fs::create_dir_all(p)?;
            }
            let mut out = fs::File::create(&to).with_context(|| format!("write {}", to.display()))?;
            std::io::copy(f, &mut out)?;
            Ok(())
        })?;
        for needed in ["Kopuz.exe", "kopuzd.exe"] {
            if !partial.join(needed).is_file() {
                bail!("the pack contains no {needed}");
            }
        }
        let dir = apps.join(&id);
        if dir.exists() {
            fs::remove_dir_all(&dir).with_context(|| format!("replace {}", dir.display()))?;
        }
        // A virus scanner may still hold one of the new files for a moment.
        let t0 = Instant::now();
        while let Err(e) = fs::rename(&partial, &dir) {
            if t0.elapsed() > Duration::from_secs(10) {
                return Err(e).with_context(|| format!("move into {}", dir.display()));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&partial);
    }
    result?;
    app(root, &id).with_context(|| format!("{id} is not complete after unpacking"))
}

/// Make `id` current, keeping the old current as the way back and clearing tries and notice.
pub fn activate(root: &Path, id: &str, backup: Option<String>) -> Result<()> {
    app(root, id).with_context(|| format!("{id} is not installed"))?;
    let mut st = state(root);
    if let Some(old) = st.current.take()
        && old != id
    {
        // Two updates before a restart: the way back is the one that ran, not one never started.
        if st.tries > 0 || st.good.contains(&old) || st.previous.is_none() {
            st.previous = Some(old);
        }
    }
    st.current = Some(id.to_string());
    st.tries = 0;
    st.library_backup = backup;
    st.notice = None;
    st.failed.retain(|b| b != id);
    save_state(root, &st)
}

/// Remove every version but the newest `keep`, never current, previous or one running.
pub fn prune(root: &Path, keep: usize) -> Vec<String> {
    let st = state(root);
    let protected: HashSet<String> = st.current.into_iter().chain(st.previous).collect();
    installed(root)
        .into_iter()
        .skip(keep)
        .filter(|a| !protected.contains(&a.id) && !win::running_under(&a.dir))
        .filter(|a| fs::remove_dir_all(&a.dir).is_ok())
        .map(|a| a.id)
        .collect()
}

/// Put the program of version `id` at the root, where the shortcuts point. Done once that version has
/// shown its window, so a broken one can never lock anybody out. Windows lets a running program be renamed.
pub fn refresh_program(root: &Path, id: &str) {
    let Some(app) = app(root, id) else { return };
    let (from, to, old) = (app.dir.join(PROGRAM), root.join(PROGRAM), root.join("KYopuz.old.exe"));
    let Ok(new) = fs::read(&from) else { return };
    if fs::read(&to).is_ok_and(|is| is == new) {
        let _ = fs::remove_file(&old);
        return;
    }
    let fresh = root.join("KYopuz.new.exe");
    if fs::write(&fresh, &new).is_err() {
        return;
    }
    let _ = fs::remove_file(&old);
    let _ = fs::rename(&to, &old);
    if fs::rename(&fresh, &to).is_err() {
        let _ = fs::rename(&old, &to);
    }
}

// ---- choosing a version and going back -------------------------------------

struct BackupChoice {
    id: String,
    date: String,
}

/// The backup of the last update; without anyone to ask, only one from the last day.
fn usable_backup(home: &Path, st: &State, now: SystemTime, auto: bool) -> Option<BackupChoice> {
    let id = st.library_backup.as_deref()?;
    let snap = backup::list_at(home).into_iter().find(|s| s.id == id)?;
    let now_unix = now
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    if auto && now_unix.saturating_sub(snap.manifest.at_unix) > BACKUP_MAX_AGE {
        return None;
    }
    Some(BackupChoice {
        id: snap.id,
        date: snap.manifest.at,
    })
}

enum BackStep {
    Went {
        from: String,
        to: String,
        restored_library: bool,
    },
    NeedsLibrary {
        backup_date: String,
    },
    Cannot,
}

/// Mutates `st` only when it actually goes back; the caller saves state.
#[allow(clippy::too_many_arguments)]
fn go_back_state(
    root: &Path,
    st: &mut State,
    restore_library: bool,
    home: &Path,
    lib_schema: Option<i64>,
    running: &dyn Fn() -> bool,
    now: SystemTime,
    auto: bool,
) -> Result<BackStep> {
    let from = st
        .current
        .clone()
        .context("there is no current version to go back from")?;
    let to = st
        .previous
        .clone()
        .context("there is no previous version to go back to")?;
    let prev_app = app(root, &to).with_context(|| format!("the previous app {to} is not installed"))?;
    let needs_library = lib_schema.is_some_and(|s| s > prev_app.info.schema);
    if needs_library {
        let Some(b) = usable_backup(home, st, now, auto) else {
            return Ok(BackStep::Cannot);
        };
        if !restore_library {
            return Ok(BackStep::NeedsLibrary {
                backup_date: b.date,
            });
        }
        // The other Kopuz programs keep their own libraries as they are.
        if let Err(e) = backup::restore_only_at(home, &b.id, &|l| l.starts_with(backup::NIGHTLY), running) {
            if auto {
                return Ok(BackStep::Cannot);
            }
            return Err(e.context(format!("restore library backup {}", b.id)));
        }
    }
    st.current = Some(to.clone());
    st.previous = Some(from.clone());
    st.tries = 0;
    st.library_backup = None;
    st.notice = None;
    Ok(BackStep::Went {
        from,
        to,
        restored_library: needs_library,
    })
}

#[allow(clippy::too_many_arguments)]
fn choose_at(
    root: &Path,
    window_came_up_last_time: bool,
    home: &Path,
    lib_schema: Option<i64>,
    running: &dyn Fn() -> bool,
    now: SystemTime,
) -> Result<Option<App>> {
    let mut st = state(root);
    st.notice = None;
    // Nothing chosen, or its folder is gone: the newest that is here and can read the library.
    if st.current.as_deref().and_then(|c| app(root, c)).is_none() {
        let here = installed(root);
        let fits = |a: &&App| !st.failed.contains(&a.id) && lib_schema.is_none_or(|s| s <= a.info.schema);
        if let Some(id) = here.iter().find(fits).map(|a| a.id.clone()) {
            st.previous = st.previous.filter(|p| *p != id);
            st.current = Some(id);
            st.tries = 0;
        }
    }
    let current = st.current.clone();
    if window_came_up_last_time {
        if let Some(cur) = &current
            && !st.good.contains(cur)
        {
            st.good.push(cur.clone());
        }
        st.tries = 0;
        save_state(root, &st)?;
        if let Some(cur) = &current {
            refresh_program(root, cur);
        }
        return Ok(current.as_deref().and_then(|b| app(root, b)));
    }

    st.tries = st.tries.saturating_add(1);
    let is_good = current
        .as_ref()
        .is_some_and(|c| st.good.contains(c));
    let threshold = if is_good { 4 } else { 2 };
    let previous_ok = st
        .previous
        .as_deref()
        .is_some_and(|b| app(root, b).is_some());
    if st.tries >= threshold
        && current.is_some()
        && previous_ok
    {
        let tries = st.tries;
        match go_back_state(
            root,
            &mut st,
            true,
            home,
            lib_schema,
            running,
            now,
            true,
        )? {
            BackStep::Went { from, .. } => {
                st.tries = 0;
                let why = format!("{from} did not get its window up after {tries} starts");
                // The way back leads to the one before, never to the one that failed.
                st.failed.push(from.clone());
                st.previous = installed(root)
                    .into_iter()
                    .map(|a| a.id)
                    .find(|b| Some(b) != st.current.as_ref() && !st.failed.contains(b));
                st.notice = Some(Notice {
                    kind: "went-back".to_string(),
                    from: Some(from),
                    why: Some(why),
                });
            }
            BackStep::Cannot => {
                st.tries = 0;
                st.notice = Some(Notice {
                    kind: "cannot-go-back".to_string(),
                    from: None,
                    why: None,
                });
            }
            BackStep::NeedsLibrary { .. } => {}
        }
    }
    save_state(root, &st)?;
    Ok(st.current.as_deref().and_then(|b| app(root, b)))
}

/// Which app to start now. Counts the try, decides the way back, and saves the new state.
pub fn choose(root: &Path, window_came_up_last_time: bool) -> Result<Option<App>> {
    choose_at(
        root,
        window_came_up_last_time,
        &store::home(),
        backup::nightly_schema(),
        &|| library_in_use(root),
        SystemTime::now(),
    )
}

#[allow(clippy::too_many_arguments)]
fn go_back_at(
    root: &Path,
    restore_library: bool,
    home: &Path,
    lib_schema: Option<i64>,
    running: &dyn Fn() -> bool,
    now: SystemTime,
) -> Result<Back> {
    let mut st = state(root);
    match go_back_state(
        root,
        &mut st,
        restore_library,
        home,
        lib_schema,
        running,
        now,
        false,
    )? {
        BackStep::Went {
            from,
            to,
            restored_library,
        } => {
            save_state(root, &st)?;
            Ok(Back::Went {
                from,
                to,
                restored_library,
            })
        }
        BackStep::NeedsLibrary { backup_date } => Ok(Back::NeedsLibrary { backup_date }),
        BackStep::Cannot => {
            st.notice = Some(Notice {
                kind: "cannot-go-back".to_string(),
                from: None,
                why: None,
            });
            save_state(root, &st)?;
            bail!("cannot go back: the library is newer than the previous app and no fresh backup is available")
        }
    }
}

/// Go back to the previous version. Without `restore_library`, a needed library restore changes
/// nothing and returns the backup's date for the caller to confirm.
pub fn go_back(root: &Path, restore_library: bool) -> Result<Back> {
    go_back_at(
        root,
        restore_library,
        &store::home(),
        backup::nightly_schema(),
        &|| library_in_use(root),
        SystemTime::now(),
    )
}

// ---- CLI -------------------------------------------------------------------

fn short(e: &anyhow::Error) -> String {
    format!("{e:#}")
        .replace(['\r', '\n'], " ")
        .chars()
        .take(300)
        .collect()
}

fn status_json(root: &Path) -> Value {
    let st = state(root);
    json!({
        "root": root,
        "program": env!("CARGO_PKG_VERSION"),
        "current": st.current,
        "previous": st.previous,
        "tries": st.tries,
        "library_backup": st.library_backup,
        "notice": st.notice,
        "failed": st.failed,
        "installed": installed(root),
    })
}

/// `status`: what is installed, no network.
pub fn status_cli() -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&status_json(&root()?))?);
    Ok(())
}

/// `check`: status plus what each updater offers. A failed look is an answer too (`error`).
pub fn check_cli() -> Result<()> {
    let root = root()?;
    let st = state(&root);
    let now = st.current.as_deref().and_then(|id| app(&root, id));
    let (found, error) = match fetch_releases() {
        Ok(list) => (list, None),
        Err(e) => (Vec::new(), Some(short(&e))),
    };
    let newest = now
        .as_ref()
        .and_then(|now| newest(&found, Some(&now.info), &st.failed))
        .map(|r| Offer { id: r.info.id(), info: r.info.clone(), size: r.size, together: true });
    let (kopuz, ours) = now.map_or((None, None), |now| offers(&now.info, &found, &st.failed));
    let waiting = if error.is_none() { fetch_waiting() } else { None };
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "status": status_json(&root),
            "kopuz": {"next": kopuz, "waiting": waiting},
            "kyopuz": {"next": ours},
            // The newest of both at once.
            "newest": newest,
            "all": listed(&found, backup::nightly_schema()),
            "error": error,
        }))?
    );
    Ok(())
}

/// One JSON object per line for the app's Updates page.
fn step(value: Value) {
    println!("{value}");
    let _ = std::io::stdout().flush();
}

/// Download, check, unpack, back up the library, and make it the version to start next.
/// `id` picks one that `check` offered; without it, the newest of both halves.
pub fn update(root: &Path, id: Option<&str>, local: Option<(&Path, &Path)>, say: &dyn Fn(Value)) -> Result<Option<App>> {
    let (bytes, sums, name) = if let Some((zip, sums)) = local {
        let name = zip.file_name().and_then(|n| n.to_str()).context("the pack has no name")?;
        (
            fs::read(zip).with_context(|| format!("read {}", zip.display()))?,
            fs::read_to_string(sums).with_context(|| format!("read {}", sums.display()))?,
            name.to_string(),
        )
    } else {
        let st = state(root);
        let now = st.current.as_deref().and_then(|c| app(root, c)).map(|a| a.info);
        let list = fetch_releases()?;
        let pick = match id {
            Some(id) => {
                let r = list.iter().find(|r| r.info.id() == id).with_context(|| format!("{id} is not on GitHub"))?;
                if backup::nightly_schema().is_some_and(|s| s > r.info.schema) {
                    bail!("this version is too old to read your library");
                }
                Some(r)
            }
            None => newest(&list, now.as_ref(), &st.failed),
        };
        let Some(r) = pick else {
            return Ok(None);
        };
        let sums = String::from_utf8(github::download(&r.sums_url, 0, &|_, _| {})?).context("SHA256SUMS.txt is not text")?;
        let bytes = github::download(&r.url, r.size, &|done, total| say(json!({"step": "download", "done": done, "total": total})))?;
        (bytes, sums, r.name.clone())
    };
    say(json!({"step": "unpack"}));
    let app = install_zip(root, &bytes, &sums, &name)?;
    // A first install on a PC without Kopuz has no library to save yet.
    let saved = if backup::nightly_schema().is_some() {
        say(json!({"step": "backup"}));
        Some(backup::snapshot("before-update").context("save the library before updating")?.id)
    } else {
        None
    };
    activate(root, &app.id, saved)?;
    prune(root, 2);
    say(json!({"step": "ready", "id": app.id}));
    Ok(Some(app))
}

/// The newest version there is for someone who has `now`, or for a first install.
fn newest<'a>(list: &'a [Release], now: Option<&Info>, failed: &[String]) -> Option<&'a Release> {
    let fits = |r: &&Release| {
        !failed.contains(&r.info.id())
            && now.is_none_or(|n| {
                (r.info.ours > n.ours || r.info.kopuz > n.kopuz) && r.info.ours >= n.ours && r.info.kopuz >= n.kopuz
            })
    };
    let best = |test: bool| {
        list.iter()
            .filter(fits)
            .filter(|r| test || r.info.ours.pre.is_empty())
            .max_by_key(|r| (&r.info.ours, &r.info.kopuz))
    };
    // Before the first finished version there are only test ones.
    if now.is_some_and(|n| !n.ours.pre.is_empty()) { best(true) } else { best(false).or_else(|| if now.is_none() { best(true) } else { None }) }
}

/// `update [--id ID] [--zip FILE --sums FILE]`.
pub fn update_cli(id: Option<String>, zip: Option<PathBuf>, sums: Option<PathBuf>) -> Result<()> {
    let local = match (&zip, &sums) {
        (Some(z), Some(s)) => Some((z.as_path(), s.as_path())),
        (None, None) => None,
        _ => bail!("--zip and --sums must be given together"),
    };
    match update(&root()?, id.as_deref(), local, &step) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => {
            step(json!({"step": "newest"}));
            Ok(())
        }
        Err(e) => {
            step(json!({"step": "fail", "why": short(&e)}));
            Err(e)
        }
    }
}

/// `back [--restore-library]`.
pub fn back_cli(restore_library: bool) -> Result<()> {
    match go_back(&root()?, restore_library) {
        Ok(done) => {
            step(serde_json::to_value(done)?);
            Ok(())
        }
        Err(e) => {
            step(json!({"step": "fail", "why": short(&e)}));
            Err(e)
        }
    }
}

/// What this very program was made from, by the file beside it.
pub fn own_info() -> Option<Info> {
    let beside = std::env::current_exe().ok()?.with_file_name(INFO_FILE);
    serde_json::from_str(&fs::read_to_string(beside).ok()?).ok()
}

/// Held while the library may be put back or a version chosen, and while a service is started for a phone, so
/// that neither gets in the other's way. None when it stayed taken.
pub fn hold_library(root: &Path) -> Option<fs::File> {
    use std::os::windows::fs::OpenOptionsExt as _;
    fs::create_dir_all(root).ok()?;
    let t0 = Instant::now();
    loop {
        match fs::File::options().write(true).create(true).truncate(true).share_mode(0).open(root.join("library.lock")) {
            Ok(held) => return Some(held),
            Err(_) if t0.elapsed() < Duration::from_secs(5) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => return None,
        }
    }
}

// ---- what runs -------------------------------------------------------------

/// Whether a program at `path` (lower case) opens the same library: ours, the official nightly's, and the
/// app this one grew out of.
fn shares_library(path: &str, root: &str, programs: &str) -> bool {
    path.strip_prefix(root).is_some_and(|r| r.starts_with('\\'))
        || path
            .strip_prefix(programs)
            .and_then(|r| r.strip_prefix('\\'))
            .is_some_and(|r| r.contains("nightly") || r.starts_with("kopuz winui kyopuz\\"))
}

/// The programs that have the library open: pid, path, and whether it is the service.
fn users_of_library(root: &Path) -> Vec<(u32, PathBuf, bool)> {
    let programs = std::env::var_os("LOCALAPPDATA").map(|l| PathBuf::from(l).join("Programs")).unwrap_or_default();
    let (ours, programs) = (norm_path(root), norm_path(&programs));
    win::processes()
        .into_iter()
        .filter(|p| p.exe.to_ascii_lowercase().starts_with("kopuz"))
        .filter_map(|p| {
            let path = PathBuf::from(win::exe_path(p.pid)?);
            shares_library(&norm_path(&path), &ours, &programs)
                .then(|| (p.pid, path, p.exe.to_ascii_lowercase().starts_with("kopuzd")))
        })
        .collect()
}

/// The background services that have the library open.
pub fn services() -> Vec<u32> {
    let Ok(root) = root() else { return Vec::new() };
    users_of_library(&root).into_iter().filter(|(_, _, service)| *service).map(|(pid, _, _)| pid).collect()
}

/// Our app that runs now.
pub fn running(root: &Path) -> Option<(u32, PathBuf)> {
    let apps = format!("{}\\", norm_path(&root.join(APP_DIR)));
    users_of_library(root)
        .into_iter()
        .filter(|(_, path, _)| norm_path(path).starts_with(&apps))
        .find(|(_, path, _)| path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("Kopuz.exe")))
        .map(|(pid, path, _)| (pid, path))
}

/// Whether this program of ours is another version than the one to start next.
pub fn outdated(root: &Path, exe: &Path) -> bool {
    let next = state(root).current.and_then(|id| app(root, &id));
    next.is_some_and(|next| exe.parent().is_some_and(|dir| norm_path(dir) != norm_path(&next.dir)))
}

/// Where the service runs from, whatever the version.
fn service_place(root: &Path) -> PathBuf {
    root.join("service").join("kopuzd.exe")
}

/// A copy keeps the time of what it was made from.
fn same_program(a: &Path, b: &Path) -> bool {
    let of = |p: &Path| fs::metadata(p).ok().and_then(|m| Some((m.len(), m.modified().ok()?)));
    of(a).is_some_and(|a| Some(a) == of(b))
}

/// The service of the version in `app`, put in its one place. It listens for speakers in the network, and Windows'
/// firewall asks about that once for every path: from the version's own folder it asked again after each update.
/// When it can't be put there, the version's own.
pub fn service(root: &Path, app: &Path) -> PathBuf {
    let (own, place) = (app.join("kopuzd.exe"), service_place(root));
    if same_program(&own, &place) {
        return place;
    }
    let part = place.with_extension("part");
    let put = fs::create_dir_all(root.join("service")).and_then(|()| fs::copy(&own, &part)).and_then(|_| fs::rename(&part, &place));
    match put {
        Ok(()) => place,
        Err(e) => {
            let _ = fs::remove_file(&part);
            store::append_log("kyopuz", "warn", &format!("the service stays in its version's folder: {e}"));
            own
        }
    }
}

/// Ends the service that an app of ours left behind, unless another Kopuz uses it.
pub fn end_service(root: &Path) {
    library_in_use(root);
}

/// Before the app starts: ends a service it should not go on with, which is one of another version and one that
/// was started for a phone (that one leaves Discord alone). The phone finds the app's own a moment later.
pub fn end_other_service(root: &Path, next: &Path) {
    let place = service_place(root);
    let stale = !same_program(&next.join("kopuzd.exe"), &place);
    let place = norm_path(&place);
    let (apps, next) = (format!("{}\\", norm_path(&root.join(APP_DIR))), norm_path(next));
    let users = users_of_library(root);
    if users.is_empty() || users.iter().any(|(_, _, service)| !service) {
        return;
    }
    let phone = crate::phone::pid();
    let for_phone = phone.is_some() && win::processes().iter().any(|p| Some(p.parent) == phone && users.iter().any(|(pid, _, _)| *pid == p.pid));
    let other = |path: &Path| {
        (stale && norm_path(path) == place) || (norm_path(path).starts_with(&apps) && path.parent().is_some_and(|dir| norm_path(dir) != next))
    };
    if for_phone || users.iter().any(|(_, path, _)| other(path)) {
        library_in_use(root);
    }
}

/// Whether anything still uses the library. A service whose app is gone is ended first: it stays a while
/// after the app, and also after one that never got its window up.
fn library_in_use(root: &Path) -> bool {
    let users = users_of_library(root);
    if users.iter().any(|(_, _, service)| !service) {
        return true;
    }
    for (pid, _, _) in &users {
        win::kill(*pid);
    }
    let t0 = Instant::now();
    while !users_of_library(root).is_empty() {
        if t0.elapsed() > Duration::from_secs(3) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// `restart --pid N [--back-library]`: hand the waiting to a detached worker.
pub fn restart_cli(pid: u32, back_library: bool) -> Result<()> {
    let exe = std::env::current_exe().context("where is this program")?;
    let (home, pid) = (store::home().to_string_lossy().to_string(), pid.to_string());
    let mut args = vec!["--home", &home, "restart-worker", "--pid", &pid];
    if back_library {
        args.push("--back-library");
    }
    win::spawn_detached(&exe, &args)
}

/// `restart-worker`: wait out the old app, end its service, go back if that was asked, and start.
pub fn restart_worker(pid: u32, back_library: bool) -> Result<()> {
    let t0 = Instant::now();
    while win::alive(pid) && t0.elapsed() < Duration::from_secs(30) {
        std::thread::sleep(Duration::from_millis(100));
    }
    if win::alive(pid) {
        bail!("Kopuz (pid {pid}) did not close within 30 seconds");
    }
    let root = root()?;
    // The service stays 15 seconds after its app, and the new app would go on with the old one.
    // It gets a moment to write down what it has, then it is ended, unless another Kopuz uses it.
    std::thread::sleep(Duration::from_secs(1));
    end_service(&root);
    let held = if back_library { hold_library(&root) } else { None };
    if back_library && let Err(e) = go_back(&root, true) {
        // The app starts again either way and shows what it finds in the state.
        eprintln!("could not go back: {e:#}");
    }
    drop(held);
    start::start()
}

#[cfg(test)]
mod tests {
    use sha2::Digest as _;
    use zip::write::SimpleFileOptions;

    use super::*;

    fn tdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kyopuz-versions-{}-{tag}",
            crate::util::random_token()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    const V1: &str = "1.0.0+1.3.0-nightly.20261224";
    const V2: &str = "1.1.0+1.3.0-nightly.20261226";

    fn info(id: &str, schema: i64) -> Info {
        let (ours, kopuz) = id.split_once('+').unwrap();
        Info {
            ours: Version::parse(ours).unwrap(),
            kopuz: Version::parse(kopuz).unwrap(),
            schema,
            made: "2026-12-23T05:00:00Z".to_string(),
            news: News { ours: vec!["Ours".to_string()], kopuz: vec!["Theirs".to_string()], ..Default::default() },
        }
    }

    fn write_app(root: &Path, id: &str, schema: i64) {
        let dir = root.join(APP_DIR).join(id);
        fs::create_dir_all(&dir).unwrap();
        for (name, what) in [("Kopuz.exe", id), ("kopuzd.exe", "daemon"), (PROGRAM, id)] {
            fs::write(dir.join(name), what).unwrap();
        }
        fs::write(dir.join(INFO_FILE), serde_json::to_vec_pretty(&info(id, schema)).unwrap()).unwrap();
    }

    fn sums(zip: &[u8], name: &str) -> String {
        format!("{:x}  {name}\n", Sha256::digest(zip))
    }

    fn zip_release(
        id: &str,
        slip: Option<&str>,
        manifest: bool,
    ) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default();
        if let Some(slip) = slip {
            zip.start_file(slip, opts).unwrap();
            zip.write_all(b"escape").unwrap();
        }
        if manifest {
            zip.start_file(INFO_FILE, opts).unwrap();
            let text = serde_json::to_vec(&info(id, 20261221120000)).unwrap();
            zip.write_all(&text).unwrap();
        }
        zip.start_file("Kopuz.exe", opts).unwrap();
        zip.write_all(b"exe").unwrap();
        zip.start_file("kopuzd.exe", opts).unwrap();
        zip.write_all(b"daemon").unwrap();
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn kopuz_notes_pass_through_and_old_info_still_reads() {
        let with = r#"{"ours":"1.0.0","kopuz":"1.4.0","news":{"ours":[],"kopuz":["A"],"notes":[{"version":"1.4.0","summary":"S","sections":[]}]}}"#;
        let info: Info = serde_json::from_str(with).unwrap();
        let again = serde_json::to_value(&info).unwrap();
        assert_eq!(again["news"]["notes"][0]["summary"], "S");
        let old: Info = serde_json::from_str(r#"{"ours":"1.0.0","kopuz":"1.3.0","news":{"kopuz":["A"]}}"#).unwrap();
        assert!(old.news.notes.is_null());
        assert!(serde_json::to_value(&old).unwrap()["news"].get("notes").is_none(), "no empty notes are written");
    }

    #[test]
    fn a_lost_choice_is_made_again() {
        let root = tdir("choose-lost");
        let home = root.join("home");
        write_app(&root, V1, 10);
        write_app(&root, V2, 10);
        activate(&root, V2, None).unwrap();
        let start = |schema| choose_at(&root, false, &home, schema, &|| false, at(100)).unwrap().map(|a| a.id);
        fs::remove_file(root.join(STATE_FILE)).unwrap();
        assert_eq!(start(Some(10)).as_deref(), Some(V2));
        fs::remove_dir_all(root.join(APP_DIR).join(V2)).unwrap();
        assert_eq!(start(Some(10)).as_deref(), Some(V1));
        fs::write(root.join(STATE_FILE), "not json").unwrap();
        assert_eq!(start(Some(11)), None, "a library too new for it stays as it is");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn choose_counts_first_start_then_marks_good() {
        let root = tdir("choose-first");
        let home = root.join("home");
        write_app(&root, V1, 0);
        let a = choose_at(&root, false, &home, None, &|| false, at(100))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V1);
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V1));
        assert_eq!(s.tries, 1);
        assert!(s.good.is_empty());
        assert!(s.notice.is_none());
        let a = choose_at(&root, true, &home, None, &|| false, at(101))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V1);
        let s = state(&root);
        assert_eq!(s.good, vec![V1.to_string()]);
        assert_eq!(s.tries, 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn two_failed_starts_of_a_new_build_go_back() {
        let root = tdir("choose-two");
        let home = root.join("home");
        write_app(&root, V1, 0);
        write_app(&root, V2, 10);
        save_state(
            &root,
            &State {
                current: Some(V2.to_string()),
                previous: Some(V1.to_string()),
                good: vec![V1.to_string()],
                ..State::default()
            },
        )
        .unwrap();
        let a = choose_at(&root, false, &home, None, &|| false, at(100))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V2);
        let s = state(&root);
        assert_eq!(s.tries, 1);
        assert!(s.notice.is_none());
        let a = choose_at(&root, false, &home, None, &|| false, at(101))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V1);
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V1));
        assert!(s.previous.is_none(), "the way back never leads to the one that failed");
        assert_eq!(s.failed, [V2]);
        assert_eq!(s.tries, 0);
        let n = s.notice.unwrap();
        assert_eq!(n.kind, "went-back");
        assert_eq!(n.from.as_deref(), Some(V2));
        assert!(n.why.unwrap().contains(V2));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_good_build_goes_back_only_after_four_failed_starts() {
        let root = tdir("choose-good");
        let home = root.join("home");
        write_app(&root, V1, 0);
        write_app(&root, V2, 10);
        save_state(
            &root,
            &State {
                current: Some(V2.to_string()),
                previous: Some(V1.to_string()),
                good: vec![V2.to_string(), V1.to_string()],
                ..State::default()
            },
        )
        .unwrap();
        for n in 1..=3 {
            let a = choose_at(&root, false, &home, None, &|| false, at(100 + n))
                .unwrap()
                .unwrap();
            assert_eq!(a.id, V2);
            let s = state(&root);
            assert_eq!(s.tries, n as u32);
            assert!(s.notice.is_none());
        }
        let a = choose_at(&root, false, &home, None, &|| false, at(104))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V1);
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V1));
        assert!(s.previous.is_none(), "the way back never leads to the one that failed");
        assert_eq!(s.failed, [V2]);
        assert_eq!(s.tries, 0);
        let n = s.notice.unwrap();
        assert_eq!(n.kind, "went-back");
        assert_eq!(n.from.as_deref(), Some(V2));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cannot_go_back_keeps_current_when_no_fresh_backup() {
        let root = tdir("choose-cannot");
        let home = root.join("home");
        write_app(&root, V1, 0);
        write_app(&root, V2, 5);
        save_state(
            &root,
            &State {
                current: Some(V2.to_string()),
                previous: Some(V1.to_string()),
                good: vec![V1.to_string()],
                ..State::default()
            },
        )
        .unwrap();
        let a = choose_at(&root, false, &home, Some(100), &|| false, at(100))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V2);
        assert_eq!(state(&root).tries, 1);
        let a = choose_at(&root, false, &home, Some(100), &|| false, at(101))
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V2);
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V2));
        assert_eq!(s.previous.as_deref(), Some(V1));
        assert_eq!(s.tries, 0);
        let n = s.notice.unwrap();
        assert_eq!(n.kind, "cannot-go-back");
        assert!(n.from.is_none());
        assert!(n.why.is_none());
        let _ = fs::remove_dir_all(&root);
    }

    fn library_snapshot(home: &Path, live: &Path, content: &[u8]) -> String {
        fs::create_dir_all(live.parent().unwrap()).unwrap();
        fs::write(live, content).unwrap();
        let sources = vec![backup::Source {
            label: "kopuz-nightly-library".to_string(),
            path: live.to_path_buf(),
            kind: backup::Kind::File,
        }];
        backup::snapshot_at(home, &sources, &[], "before-update", backup::KEEP)
            .unwrap()
            .id
    }

    #[test]
    fn going_back_with_newer_library_needs_library_then_restores_backup() {
        let base = tdir("go-back-lib");
        let root = base.join("root");
        let home = base.join("home");
        let live = base.join("config").join("kopuz.db");
        write_app(&root, V1, 0);
        write_app(&root, V2, 5);
        let id = library_snapshot(&home, &live, b"before");
        fs::write(&live, b"after-migration").unwrap();
        save_state(
            &root,
            &State {
                current: Some(V2.to_string()),
                previous: Some(V1.to_string()),
                good: vec![V1.to_string()],
                library_backup: Some(id.clone()),
                ..State::default()
            },
        )
        .unwrap();

        // Without the flag: nothing changes, and the backup's date is reported.
        match go_back_at(&root, false, &home, Some(100), &|| false, SystemTime::now()).unwrap() {
            Back::NeedsLibrary { backup_date } => assert!(!backup_date.is_empty()),
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(fs::read(&live).unwrap(), b"after-migration");
        let st = state(&root);
        assert_eq!(st.current.as_deref(), Some(V2));
        assert_eq!(st.previous.as_deref(), Some(V1));
        assert_eq!(st.library_backup.as_deref(), Some(id.as_str()));
        assert!(st.notice.is_none());

        // With the flag: restore the backup and keep a copy of what was there now.
        match go_back_at(&root, true, &home, Some(100), &|| false, SystemTime::now()).unwrap() {
            Back::Went {
                from,
                to,
                restored_library,
            } => {
                assert_eq!(from, V2);
                assert_eq!(to, V1);
                assert!(restored_library);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(fs::read(&live).unwrap(), b"before");
        let st = state(&root);
        assert_eq!(st.current.as_deref(), Some(V1));
        assert_eq!(st.previous.as_deref(), Some(V2));
        assert_eq!(st.library_backup, None);
        assert!(st.notice.is_none());
        let snap = backup::list_at(&home)
            .into_iter()
            .find(|s| s.manifest.reason == "before-restore")
            .unwrap();
        let rec = snap
            .manifest
            .files
            .iter()
            .find(|f| f.label == "kopuz-nightly-library")
            .unwrap();
        assert_eq!(
            fs::read(snap.dir.join(&rec.file)).unwrap(),
            b"after-migration"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn choose_auto_restores_a_fresh_backup_on_rollback() {
        let base = tdir("choose-restore");
        let root = base.join("root");
        let home = base.join("home");
        let live = base.join("config").join("kopuz.db");
        write_app(&root, V1, 0);
        write_app(&root, V2, 5);
        let id = library_snapshot(&home, &live, b"before");
        fs::write(&live, b"after-migration").unwrap();
        save_state(
            &root,
            &State {
                current: Some(V2.to_string()),
                previous: Some(V1.to_string()),
                good: vec![V1.to_string()],
                library_backup: Some(id),
                ..State::default()
            },
        )
        .unwrap();
        let now = SystemTime::now();
        let a = choose_at(&root, false, &home, Some(100), &|| false, now)
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V2);
        let a = choose_at(&root, false, &home, Some(100), &|| false, now)
            .unwrap()
            .unwrap();
        assert_eq!(a.id, V1);
        assert_eq!(fs::read(&live).unwrap(), b"before");
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V1));
        assert_eq!(s.library_backup, None);
        assert_eq!(s.notice.unwrap().kind, "went-back");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn no_way_back_without_a_backup_nor_by_itself_with_an_old_one() {
        let base = tdir("go-back-stale");
        let root = base.join("root");
        let home = base.join("home");
        write_app(&root, V1, 0);
        write_app(&root, V2, 5);
        let id = "20200101-000000-before-update";
        let dir = home.join("backups").join(id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("manifest.json"),
            serde_json::to_vec(&json!({
                "id": id,
                "at": "2020-01-01T00:00:00Z",
                "at_unix": 1000i64,
                "seq": 1,
                "reason": "before-update",
                "kyopuz_version": "0",
                "kopuz_versions": [],
                "dbs": [],
                "files": [],
                "total_bytes": 0,
            }))
            .unwrap(),
        )
        .unwrap();
        save_state(
            &root,
            &State {
                current: Some(V2.to_string()),
                previous: Some(V1.to_string()),
                good: vec![V1.to_string()],
                library_backup: Some("20200101-000000-gone".to_string()),
                ..State::default()
            },
        )
        .unwrap();
        let err = go_back_at(&root, true, &home, Some(100), &|| false, at(200_000)).unwrap_err();
        assert!(format!("{err:#}").contains("cannot go back"));
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V2));
        assert_eq!(s.previous.as_deref(), Some(V1));
        assert_eq!(s.notice.clone().unwrap().kind, "cannot-go-back");

        // One is there, but from days ago: only someone who sees its date may take it.
        save_state(
            &root,
            &State {
                library_backup: Some(id.to_string()),
                notice: None,
                ..s
            },
        )
        .unwrap();
        for _ in 0..2 {
            choose_at(&root, false, &home, Some(100), &|| false, at(200_000)).unwrap();
        }
        let s = state(&root);
        assert_eq!(s.current.as_deref(), Some(V2));
        assert_eq!(s.notice.unwrap().kind, "cannot-go-back");
        match go_back_at(&root, false, &home, Some(100), &|| false, at(200_000)).unwrap() {
            Back::NeedsLibrary { backup_date } => assert!(backup_date.starts_with("2020-01-01")),
            other => panic!("unexpected {other:?}"),
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn install_zip_verifies_unpacks_and_checks_complete() {
        let root = tdir("install");
        let build = V1;
        let name = "KYopuz-1.0.0.zip".to_string();
        let zip = zip_release(build, None, true);
        let sums = sums(&zip, &name);
        let app = install_zip(&root, &zip, &sums, &name).unwrap();
        assert_eq!(app.id, build);
        assert_eq!(app.info.schema, 20261221120000);
        assert!(root.join("app").join(build).join("Kopuz.exe").is_file());
        assert!(root.join("app").join(build).join("kopuzd.exe").is_file());
        assert!(!root.join("app").join(format!(".{build}.partial")).exists());
        assert_eq!(
            installed(&root)
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec![build]
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_zip_rejects_wrong_hash_before_unpacking() {
        let root = tdir("install-hash");
        let build = V1;
        let name = "KYopuz-1.0.0.zip".to_string();
        let zip = zip_release(build, None, true);
        let bad = format!("{}  {name}\n", "0".repeat(64));
        let err = install_zip(&root, &zip, &bad, &name).unwrap_err();
        assert!(format!("{err:#}").contains("SHA-256 mismatch"));
        assert!(!root.join("app").exists(), "nothing was unpacked");
        assert!(install_zip(&root, &zip, &sums(&zip, "other.zip"), &name).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_zip_refuses_paths_outside_the_app_folder() {
        let root = tdir("install-slip");
        let build = V1;
        let name = "KYopuz-1.0.0.zip".to_string();
        let zip = zip_release(build, Some("../escape.txt"), true);
        let sums = sums(&zip, &name);
        let err = install_zip(&root, &zip, &sums, &name).unwrap_err();
        assert!(format!("{err:#}").contains("unsafe path"));
        assert!(!root.join("app").exists());
        assert!(!root.join("escape.txt").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_zip_needs_to_know_what_it_is() {
        let root = tdir("install-manifest");
        let build = V1;
        let name = "KYopuz-1.0.0.zip".to_string();
        let zip = zip_release(build, None, false);
        let sums = sums(&zip, &name);
        let err = install_zip(&root, &zip, &sums, &name).unwrap_err();
        assert!(format!("{err:#}").contains("ky-app.json"));
        assert!(!root.join("app").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_way_back_is_the_version_that_ran_and_prune_keeps_it() {
        let root = tdir("prune");
        let ids: Vec<String> = (1..=5).map(|n| format!("{n}.0.0+1.3.0")).collect();
        for id in &ids {
            write_app(&root, id, 10);
        }
        activate(&root, &ids[0], None).unwrap();
        assert_eq!(state(&root).previous, None);
        choose_at(&root, false, &root, None, &|| false, at(1)).unwrap();
        activate(&root, &ids[1], Some("snap1".to_string())).unwrap();
        // The other updater, before the restart: version 2 never ran.
        activate(&root, &ids[4], Some("snap2".to_string())).unwrap();
        let s = state(&root);
        assert_eq!((s.current.as_ref(), s.previous.as_ref()), (Some(&ids[4]), Some(&ids[0])));
        assert_eq!((s.library_backup.as_deref(), s.tries), (Some("snap2"), 0));
        let mut removed = prune(&root, 2);
        removed.sort();
        assert_eq!(removed, ids[1..3]);
        assert_eq!(installed(&root).len(), 3);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_program_at_the_root_follows_a_version_that_came_up() {
        let root = tdir("program");
        write_app(&root, V1, 0);
        write_app(&root, V2, 0);
        fs::write(root.join(PROGRAM), V1).unwrap();
        activate(&root, V2, None).unwrap();
        choose_at(&root, false, &root, None, &|| false, at(1)).unwrap();
        assert_eq!(fs::read_to_string(root.join(PROGRAM)).unwrap(), V1);
        choose_at(&root, true, &root, None, &|| false, at(2)).unwrap();
        assert_eq!(fs::read_to_string(root.join(PROGRAM)).unwrap(), V2);
        refresh_program(&root, V2);
        assert!(!root.join("KYopuz.old.exe").exists());
        let _ = fs::remove_dir_all(&root);
    }

    fn release(id: &str) -> Release {
        Release {
            info: info(id, 1),
            name: String::new(),
            url: String::new(),
            sums_url: String::new(),
            size: 1,
            published: String::new(),
        }
    }

    /// The two answers as ids, with a `*` where the other half comes along.
    fn asked(now: &str, list: &[&str], failed: &[&str]) -> (String, String) {
        let list: Vec<Release> = list.iter().map(|id| release(id)).collect();
        let failed: Vec<String> = failed.iter().map(|s| s.to_string()).collect();
        let (kopuz, ours) = offers(&info(now, 1), &list, &failed);
        let word = |o: Option<Offer>| o.map_or("-".to_string(), |o| format!("{}{}", o.id, if o.together { "*" } else { "" }));
        (word(kopuz), word(ours))
    }

    #[test]
    fn each_updater_moves_its_own_half_when_it_can() {
        let said = |a: &str, b: &str| (a.to_string(), b.to_string());
        // Both halves have something of their own.
        assert_eq!(asked("1.0.0+1.3.0", &["1.0.0+1.3.0", "1.0.0+1.3.1", "1.1.0+1.3.0"], &[]), said("1.0.0+1.3.1", "1.1.0+1.3.0"));
        // Only one pack moves on, with both halves in it: each says that the other comes along.
        assert_eq!(asked("1.0.0+1.3.0", &["1.1.0+1.3.1"], &[]), said("1.1.0+1.3.1*", "1.1.0+1.3.1*"));
        // Ours on the oldest Kopuz that has it: the least that has to change.
        assert_eq!(asked("1.0.0+1.3.0", &["1.1.0+1.3.1", "1.1.0+1.3.2"], &[]).1, "1.1.0+1.3.1*");
        // Nothing new, nothing older.
        assert_eq!(asked("1.1.0+1.3.1", &["1.1.0+1.3.1", "1.0.0+1.4.0", "1.2.0+1.3.0"], &[]), said("-", "-"));
        // Nightlies in their order, the finished one after them, and none that failed here.
        assert_eq!(
            asked("1.0.0+1.3.0-nightly.20261224", &["1.0.0+1.3.0-nightly.20261224.2", "1.0.0+1.3.0-nightly.20261230", "1.0.0+1.3.0"], &["1.0.0+1.3.0"]).0,
            "1.0.0+1.3.0-nightly.20261230"
        );
        // Test versions of ours stay with those who run one.
        assert_eq!(asked("1.0.0+1.3.0", &["1.1.0-beta.1+1.3.0"], &[]).1, "-");
        assert_eq!(asked("1.1.0-beta.1+1.3.0", &["1.1.0-beta.2+1.3.0", "1.1.0+1.3.0"], &[]).1, "1.1.0+1.3.0");
    }

    #[test]
    fn the_list_is_newest_first_and_says_what_can_read_the_library() {
        let list: Vec<Release> = ["1.0.0-beta.1+1.3.0-nightly.20261224", "1.0.0-beta.2+1.4.0-nightly.20261227", "1.0.0-beta.2+1.4.0-nightly.20261224"]
            .iter()
            .enumerate()
            .map(|(at, id)| {
                let mut r = release(id);
                r.info.schema = 10 * at as i64;
                r
            })
            .collect();
        let all = listed(&list, Some(10));
        let ids: Vec<&str> = all.iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids, ["1.0.0-beta.2+1.4.0-nightly.20261227", "1.0.0-beta.2+1.4.0-nightly.20261224", "1.0.0-beta.1+1.3.0-nightly.20261224"]);
        assert_eq!(all.iter().map(|l| l.fits).collect::<Vec<_>>(), [true, true, false]);
        assert!(listed(&list, None).iter().all(|l| l.fits));
    }

    #[test]
    fn a_first_install_takes_the_newest_finished_version_or_a_test_one_if_there_is_no_other() {
        let list: Vec<Release> = ["1.0.0-beta.1+1.3.0", "1.0.0-beta.2+1.3.0"].iter().map(|id| release(id)).collect();
        assert_eq!(newest(&list, None, &[]).unwrap().info.id(), "1.0.0-beta.2+1.3.0");
        let list: Vec<Release> = ["1.0.0+1.3.0", "1.0.0+1.3.1", "1.1.0-beta.1+1.3.1"].iter().map(|id| release(id)).collect();
        assert_eq!(newest(&list, None, &[]).unwrap().info.id(), "1.0.0+1.3.1");
        assert!(newest(&list, Some(&info("1.0.0+1.3.1", 1)), &[]).is_none());
    }

    #[test]
    fn releases_say_what_they_are_in_a_hidden_line() {
        let about = serde_json::to_string(&info(V1, 7)).unwrap();
        let assets = json!([
            {"name": "KYopuz-Setup.exe", "browser_download_url": "https://x/setup", "size": 1},
            {"name": "KYopuz-1.0.0-kopuz.20261224.zip", "browser_download_url": "https://x/pack", "size": 42},
            {"name": "SHA256SUMS.txt", "browser_download_url": "https://x/sums", "size": 1}
        ]);
        let list = json!([
            {"tag_name": "v1.0.0", "body": format!("<!-- kyopuz {about} -->\n## New"), "assets": assets, "published_at": "2026-12-24"},
            {"tag_name": "v2", "body": format!("<!-- kyopuz {about} -->"), "assets": assets, "draft": true},
            {"tag_name": "v3", "body": format!("<!-- kyopuz {about} -->"), "assets": []},
            {"tag_name": "1.2.0", "body": "one of Kopuz's own", "assets": assets}
        ]);
        let found = parse_releases(&list).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!((found[0].info.id().as_str(), found[0].url.as_str(), found[0].size), (V1, "https://x/pack", 42));
        assert!(parse_releases(&json!({"message": "rate limit"})).is_err());
    }

    #[test]
    fn a_kopuz_that_does_not_fit_yet_is_named() {
        let title = |t: &str| waiting_in(&json!([{ "title": t }]));
        assert_eq!(title("Kopuz 1.3.0-nightly.20261230 does not fit yet").as_deref(), Some("1.3.0-nightly.20261230"));
        assert_eq!(title("Something else"), None);
        assert_eq!(waiting_in(&json!([])), None);
    }

    #[test]
    fn an_app_is_outdated_once_another_version_comes_next() {
        let root = tdir("outdated");
        write_app(&root, V1, 10);
        write_app(&root, V2, 10);
        activate(&root, V2, None).unwrap();
        let exe = |id: &str| root.join(APP_DIR).join(id).join("Kopuz.exe");
        assert!(outdated(&root, &exe(V1)));
        assert!(!outdated(&root, &exe(V2)));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_service_of_every_version_runs_from_one_place() {
        use std::os::windows::fs::OpenOptionsExt as _;
        let root = tdir("service");
        write_app(&root, V1, 10);
        write_app(&root, V2, 10);
        let dir = |id: &str| root.join(APP_DIR).join(id);
        fs::write(dir(V1).join("kopuzd.exe"), "one").unwrap();
        fs::write(dir(V2).join("kopuzd.exe"), "another").unwrap();
        let place = service(&root, &dir(V1));
        assert_eq!(place, service_place(&root));
        assert_eq!(fs::read(&place).unwrap(), b"one");
        assert!(same_program(&place, &dir(V1).join("kopuzd.exe")) && !same_program(&place, &dir(V2).join("kopuzd.exe")));
        assert_eq!(service(&root, &dir(V2)), place);
        assert_eq!(fs::read(&place).unwrap(), b"another");
        // Still running, so it can't be replaced: then the version's own.
        let held = fs::File::options().read(true).share_mode(1).open(&place).unwrap();
        assert_eq!(service(&root, &dir(V1)), dir(V1).join("kopuzd.exe"));
        drop(held);
        assert_eq!(fs::read_dir(root.join("service")).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_library_is_shared_with_the_nightly_and_the_app_before_this_one() {
        let shares = |p: &str| shares_library(p, r"c:\l\kyopuz", r"c:\l\programs");
        assert!(shares(r"c:\l\kyopuz\app\1.0.0+1.3.0\kopuz.exe"));
        assert!(shares(r"c:\l\programs\kopuz winui nightly\kopuzd.exe"));
        assert!(shares(r"c:\l\programs\kopuz winui kyopuz\app\20261223.7\kopuz.exe"));
        assert!(!shares(r"c:\l\programs\kopuz\kopuz.exe"));
        assert!(!shares(r"c:\l\kyopuz2\kopuz.exe"));
    }
}



