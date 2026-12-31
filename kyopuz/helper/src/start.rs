//! Starting the app: the chosen version, with what it needs from us in its environment.

use std::{
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, bail};

use crate::{setup, store, versions, win};

/// Start KYopuz, or bring its window back when it runs already. Without an installed version this is a
/// downloaded `KYopuz-Setup.exe` somebody opened.
pub fn start() -> Result<()> {
    let root = versions::root()?;
    if versions::installed(&root).is_empty() {
        return setup::install(false);
    }
    store::adopt_old_home();
    let marker = store::home().join("app").join("starting");
    if let Some((pid, app)) = versions::running(&root) {
        // Closed to the tray while an update came in: the icon should open the new version, not that one.
        let old = versions::outdated(&root, &app) && !win::has_visible_window(pid);
        if !old && !hung(pid, &marker) {
            // It runs already, maybe only in the tray: a second start brings its window back. That
            // is no new start, so it must not count as one that failed.
            quiet(Command::new(&app)).spawn().with_context(|| format!("start {}", app.display()))?;
            return Ok(());
        }
        win::kill(pid);
        std::thread::sleep(Duration::from_millis(500));
        versions::end_service(&root);
    }
    start_version(&root, &marker)
}

fn quiet(mut cmd: Command) -> Command {
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd
}

/// Whether the running app is stuck in its start: it has not reported its window for over a minute, and
/// there is no window. An app that was up and closed to the tray has no marker.
fn hung(pid: u32, marker: &Path) -> bool {
    let waiting = std::fs::read_to_string(marker).is_ok_and(|m| m.trim() != versions::NO_LYRICS_MARKER);
    let old = std::fs::metadata(marker)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age > Duration::from_secs(60));
    waiting && old && !win::has_visible_window(pid)
}

/// Start the version `choose` picks. The app deletes `marker` once its window is up; a start that finds it
/// still there follows one that failed. After two of those in a row it goes without Lyrics+, so the app
/// always opens in the end.
fn start_version(root: &Path, marker: &Path) -> Result<()> {
    let data = marker.parent().context("the marker has a folder")?;
    std::fs::create_dir_all(data).with_context(|| format!("create {}", data.display()))?;
    let before = versions::state(root);
    let left = std::fs::read_to_string(marker).ok();
    // Only a marker the app deleted proves that the last start came up; a first start has no history yet.
    let came_up = left.is_none() && before.current.as_ref().is_some_and(|c| before.tries > 0 || before.good.contains(c));
    let _still = versions::hold_library(root);
    let app = versions::choose(root, came_up)?.context("the installed version is not complete; run KYopuz-Setup again")?;
    versions::end_other_service(root, &app.dir);
    let cannot_go_back = versions::state(root).notice.is_some_and(|n| n.kind == "cannot-go-back");
    let failed = failed_starts(left.as_deref(), &app.id);
    let plain = cannot_go_back || failed >= 2;

    let exe = app.dir.join("Kopuz.exe");
    let own = app.dir.join(versions::PROGRAM);
    let program = if own.is_file() { own } else { std::env::current_exe().context("where is this program")? };
    let mut cmd = quiet(Command::new(&exe));
    cmd.current_dir(&app.dir)
        .env("KOPUZD", versions::service(root, &app.dir))
        .env("KYOPUZ_PROGRAM", program)
        .env("KYOPUZ_HOME", store::home());
    if plain {
        std::fs::write(marker, versions::NO_LYRICS_MARKER).context("write the start marker")?;
        eprintln!("the last {failed} starts did not finish; starting without Lyrics+ this once");
    } else {
        std::fs::write(marker, format!("{} {}", failed + 1, app.id)).context("write the start marker")?;
        cmd.env("KYOPUZ_DATA", data);
    }
    if !exe.is_file() {
        bail!("{} is missing", exe.display());
    }
    win::keep_our_output();
    let child = cmd.spawn().with_context(|| format!("start {}", exe.display()))?;
    println!("started {} (pid {})", exe.display(), child.id());
    Ok(())
}

/// How many starts in a row of this same version never got the app's window up.
fn failed_starts(marker: Option<&str>, id: &str) -> u32 {
    marker
        .and_then(|m| m.split_once(' '))
        .filter(|(_, of)| of.trim() == id)
        .and_then(|(n, _)| n.parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_starts_of_the_same_version_count_as_failed() {
        assert_eq!(failed_starts(None, "1+2"), 0);
        assert_eq!(failed_starts(Some("2 1+2"), "1+2"), 2);
        assert_eq!(failed_starts(Some("2 1+2"), "1+3"), 0);
        assert_eq!(failed_starts(Some("junk"), "1+2"), 0);
    }
}
