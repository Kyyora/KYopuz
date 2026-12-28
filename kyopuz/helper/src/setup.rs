//! Installing and removing KYopuz for one user, without administrator rights.
//!
//! `KYopuz-Setup.exe` is this same program under another name: opened where nothing is installed yet, it asks
//! once, downloads the newest pack through the ordinary updater, and starts it.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result, bail};
use serde_json::Value;

use crate::{dialog, phone, reg, start, store, versions, win};

const NAME: &str = "KYopuz";
/// The app's own identity (`App.AppUserModelId`): with it, a pinned icon keeps pointing at the shortcut.
const IDENTITY: &str = "Kyyora.KYopuz";
const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\KYopuz";

/// `quiet` neither asks nor starts the app (`setup --quiet`).
pub fn install(quiet: bool) -> Result<()> {
    let root = versions::root()?;
    let desktop = if quiet {
        true
    } else {
        match dialog::ask(
            "Install KYopuz?",
            "The Kopuz music player with more looks, Lyrics+ and updates that fit together.\n\n\
             It is installed for you only and needs no administrator rights. About 100 MB are downloaded. \
             A Kopuz you already have stays as it is.",
            "Install",
            "Put an icon on the desktop",
        ) {
            Some(desktop) => desktop,
            None => return Ok(()),
        }
    };
    let done = if quiet {
        bring(&root, desktop, &|_, _| {})
    } else {
        let into = root.clone();
        dialog::work("Installing KYopuz", move |tell| bring(&into, desktop, &|what, share| tell(what, share)))
    };
    match done {
        Ok(()) if quiet => Ok(()),
        Ok(()) => start::start(),
        Err(e) if quiet => Err(e),
        Err(e) => {
            dialog::sorry("KYopuz could not be installed", &format!("{e:#}\n\nNothing was changed. You can simply try again."));
            Err(e)
        }
    }
}

fn bring(root: &Path, desktop: bool, tell: &dyn Fn(&str, Option<f64>)) -> Result<()> {
    store::adopt_old_home();
    tell("Looking for the newest version…", None);
    let app = versions::update(root, None, None, &|step: Value| match step["step"].as_str() {
        Some("download") => {
            let (done, total) = (step["done"].as_f64().unwrap_or(0.0), step["total"].as_f64().unwrap_or(0.0));
            let mb = 1024.0 * 1024.0;
            tell(&format!("Downloading: {:.0} of {:.0} MB", done / mb, total / mb), (total > 0.0).then(|| done / total));
        }
        Some("unpack") => tell("Unpacking…", None),
        Some("backup") => tell("Saving a copy of your library…", None),
        _ => {}
    })?
    .context("there is no version of KYopuz to download yet")?;
    tell("Almost done…", None);
    // The program of the version just installed, which may be newer than the setup that brought it.
    let own = app.dir.join(versions::PROGRAM);
    let from = if own.is_file() { own } else { std::env::current_exe().context("where is this program")? };
    let program = root.join(versions::PROGRAM);
    fs::copy(&from, &program).with_context(|| format!("write {}", program.display()))?;
    let menu = shortcut_in("Programs")?;
    make_shortcut(&menu, &program)?;
    if desktop && let Ok(at) = shortcut_in("Desktop") {
        make_shortcut(&at, &program)?;
    }
    let text = |name: &str, value: &str| reg::write_string(UNINSTALL, name, value);
    text("DisplayName", NAME)?;
    text("DisplayVersion", &app.info.ours.to_string())?;
    text("Publisher", "Kyyora")?;
    text("DisplayIcon", &program.to_string_lossy())?;
    text("InstallLocation", &root.to_string_lossy())?;
    text("URLInfoAbout", &format!("https://github.com/{}", crate::github::REPO))?;
    text("UninstallString", &format!("\"{}\" uninstall", program.display()))
}

/// Remove the program. The music library and what the other Kopuz apps use stay; `purge` also removes our
/// own settings and saved lyrics.
pub fn uninstall(purge: bool, quiet: bool) -> Result<()> {
    let root = versions::root()?;
    let mut purge = purge;
    if !quiet {
        match dialog::ask(
            "Remove KYopuz?",
            "The program and its icons go. Your music, your library and any other Kopuz stay as they are.",
            "Remove",
            "Also delete my saved lyrics and KYopuz's settings",
        ) {
            Some(also) => purge |= also,
            None => return Ok(()),
        }
    }
    if let Some((pid, _)) = versions::running(&root) {
        if !quiet {
            dialog::sorry("KYopuz is still open", "Close it first (also its icon beside the clock), then try again.");
        }
        bail!("KYopuz runs (pid {pid})");
    }
    let _ = phone::off();
    versions::end_service(&root);
    for place in ["Programs", "Desktop"] {
        if let Ok(at) = shortcut_in(place) {
            let _ = fs::remove_file(at);
        }
    }
    reg::delete_tree(UNINSTALL);
    if purge {
        let _ = fs::remove_dir_all(store::home());
    }
    let _ = fs::remove_dir_all(root.join("app"));
    // This very program may be the last file in there: a hidden prompt removes it once it has ended.
    // Only ever our own folder: it holds our state file.
    if root.join("app.json").is_file() {
        let line = format!("ping -n 3 127.0.0.1 >nul & rd /s /q \"{}\"", root.display());
        win::spawn_raw("cmd.exe", &format!("/d /c \"{line}\""))?;
    }
    Ok(())
}

/// `KYopuz.lnk` in one of the user's own folders, wherever Windows keeps that (OneDrive moves the desktop).
fn shortcut_in(folder: &str) -> Result<PathBuf> {
    // A sandbox keeps its icons to itself.
    if let Some(at) = std::env::var_os("KYOPUZ_SHORTCUTS").filter(|a| !a.is_empty()) {
        let dir = PathBuf::from(at).join(folder);
        fs::create_dir_all(&dir)?;
        return Ok(dir.join("KYopuz.lnk"));
    }
    let dir = reg::read_string(r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders", folder)
        .map(PathBuf::from)
        .filter(|d| d.is_dir())
        .with_context(|| format!("Windows names no {folder} folder"))?;
    Ok(dir.join("KYopuz.lnk"))
}

/// Windows' own scripting makes the icon and stamps the app's identity on it.
fn make_shortcut(at: &Path, program: &Path) -> Result<()> {
    let script = include_str!("../assets/shortcut.ps1");
    let out = win::powershell(script, &[("KY_AT", at.as_os_str()), ("KY_TO", program.as_os_str()), ("KY_ID", IDENTITY.as_ref())])?;
    if !at.is_file() {
        bail!("Windows did not make the icon {}: {}", at.display(), out.trim());
    }
    Ok(())
}

/// What the installing thread last said, for the window to show.
pub type Told = Arc<Mutex<(String, Option<f64>)>>;
