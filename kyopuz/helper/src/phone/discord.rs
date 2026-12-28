//! "Listening to" on Discord for what the phone plays. While the app is open its own card is the one that counts.
//! Everything here blocks for a moment and runs where that is allowed.

use std::{
    fs::File,
    io::{Read as _, Write as _},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

use crate::{backup, versions};

/// Kopuz's own at Discord.
const CLIENT: &str = "1470087339639443658";
/// Discord is looked for again this long after it was not there.
const LATER: Duration = Duration::from_secs(60);
/// Further than this from where the song should be by now, somebody has jumped.
const JUMP: u64 = 4;

#[derive(Default)]
pub struct Card {
    line: Option<File>,
    /// The song that shows and the second it began at.
    shown: Option<(String, u64)>,
    later: Option<Instant>,
}

impl Card {
    pub fn shows(&self) -> bool {
        self.line.is_some()
    }

    /// Discord takes the card away when the line closes.
    pub fn clear(self) -> Self {
        Self { later: self.later, ..Self::default() }
    }

    pub fn show(mut self, key: &str, ms: u64) -> Self {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let start = now.saturating_sub(ms) / 1000;
        let same = self.shown.as_ref().is_some_and(|(song, _)| song == key);
        if versions::root().is_ok_and(|root| versions::running(&root).is_some()) {
            return self.clear();
        }
        if same && self.line.is_some() && self.shown.as_ref().is_some_and(|(_, at)| at.abs_diff(start) <= JUMP) {
            return self;
        }
        if self.line.is_none() && self.later.is_some_and(|later| Instant::now() < later) {
            return self;
        }
        let Some(library) = backup::nightly_library().filter(|library| wanted(&library.with_file_name("settings.toml"))) else {
            return self.clear();
        };
        let Some((title, artist, seconds)) = track(&library, key) else { return self.clear() };
        let mut card = json!({ "type": 2, "details": fit(&title), "timestamps": { "start": start } });
        if !artist.is_empty() {
            card["state"] = json!(fit(&artist));
        }
        if seconds > 0 {
            card["timestamps"]["end"] = json!(start + seconds);
        }
        let Some(mut line) = self.line.take().or_else(open) else {
            return Self { later: Some(Instant::now() + LATER), ..Self::default() };
        };
        let said = json!({ "cmd": "SET_ACTIVITY", "nonce": start.to_string(), "args": { "pid": std::process::id(), "activity": card } });
        match say(&mut line, 1, &said) {
            Ok(_) => Self { line: Some(line), shown: Some((key.to_string(), start)), later: None },
            Err(_) => Self::default(), // Discord was closed; the next word of the phone tries again
        }
    }
}

/// Discord refuses less than 2 and more than 128 letters.
fn fit(text: &str) -> String {
    let mut text: String = text.chars().take(128).collect();
    while text.chars().count() < 2 {
        text.push('\u{200b}');
    }
    text
}

/// Kopuz's own switch for the card; without a word about it, it is on.
fn wanted(settings: &Path) -> bool {
    let text = std::fs::read_to_string(settings).unwrap_or_default();
    let above = text.lines().take_while(|line| !line.trim_start().starts_with('['));
    !above.filter_map(|line| line.split_once('=')).any(|(name, value)| name.trim() == "discord_presence" && value.trim().starts_with("false"))
}

/// From the library itself, so that a phone playing on needs no service for it.
fn track(library: &PathBuf, key: &str) -> Option<(String, String, u64)> {
    let db = Connection::open_with_flags(library, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    db.busy_timeout(Duration::from_secs(1)).ok()?;
    db.query_row("SELECT title, artist, duration FROM tracks WHERE track_key = ?1 LIMIT 1", [key], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?.max(0) as u64))
    })
    .ok()
    .filter(|(title, ..)| !title.is_empty())
}

fn open() -> Option<File> {
    let pipe = std::env::var("KYOPUZ_DISCORD").ok().filter(|name| !name.is_empty()).unwrap_or_else(|| "discord-ipc-".into());
    (0..10).find_map(|n| {
        let mut line = File::options().read(true).write(true).open(format!(r"\\.\pipe\{pipe}{n}")).ok()?;
        say(&mut line, 0, &json!({ "v": 1, "client_id": CLIENT })).ok()?;
        Some(line)
    })
}

/// One message and Discord's answer to it.
fn say(line: &mut File, kind: u32, what: &Value) -> std::io::Result<Value> {
    let what = what.to_string();
    let mut frame = Vec::with_capacity(8 + what.len());
    frame.extend(kind.to_le_bytes());
    frame.extend((what.len() as u32).to_le_bytes());
    frame.extend(what.as_bytes());
    line.write_all(&frame)?;
    let mut head = [0u8; 8];
    line.read_exact(&mut head)?;
    let [.., a, b, c, d] = head;
    let long = u32::from_le_bytes([a, b, c, d]) as usize;
    if head[0] != 1 || long > 1 << 20 {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut answer = vec![0u8; long];
    line.read_exact(&mut answer)?;
    Ok(serde_json::from_slice(&answer)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_card_follows_kopuz_s_own_switch() {
        let path = std::env::temp_dir().join(format!("kyopuz-settings-{}.toml", crate::util::random_token()));
        let says = |text: &str| {
            std::fs::write(&path, text).unwrap();
            wanted(&path)
        };
        assert!(says(""));
        assert!(says("discord_presence = true\n"));
        assert!(!says("a = 1\n discord_presence = false # no\n[x]\n"));
        assert!(says("discord_presence_upload_cover = false\n[x]\ndiscord_presence = false\n"));
        std::fs::remove_file(path).unwrap();
        assert_eq!(fit("A").chars().count(), 2);
        assert_eq!(fit(&"é".repeat(300)).chars().count(), 128);
    }
}
