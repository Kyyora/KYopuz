//! When songs were added, for the date beside each song: Kopuz knows it but does not tell its apps.
//!
//! `KYopuz.exe dates --source <id>` reads Kopuz's library, read-only, and says for every song of that source when it
//! came into the library and, for a favorite, when it became one. A favorite that [`crate::hearts`] took over from the
//! other side is as old as it is there, not as new as the day the two lists were made one.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

use crate::{backup, hearts, store};

pub fn cli(source: &str) -> Result<()> {
    let library = std::env::var_os("KOPUZ_DB_PATH").map(PathBuf::from).or_else(backup::nightly_library).context("no library")?;
    println!("{}", read(&library, source, &hearts::same(&store::data_dir("hearts")))?);
    Ok(())
}

/// `same`: the file and the server's id of each song that is a favorite on both sides.
fn read(library: &Path, source: &str, same: &[(String, String)]) -> Result<Value> {
    let db = Connection::open_with_flags(library, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .with_context(|| format!("open {}", library.display()))?;
    db.busy_timeout(Duration::from_secs(2))?;

    let mut added = serde_json::Map::new();
    let mut ask = db.prepare("SELECT track_key, added_at FROM tracks WHERE source = ?1 AND added_at > 0")?;
    for row in ask.query_map([source], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))? {
        let (key, at) = row?;
        added.insert(key, json!(at));
    }

    // 2: taken out here, and the server has not been told yet.
    let mut ask = db.prepare("SELECT server_id, ref, created_at FROM favorites WHERE dirty <> 2")?;
    let all = ask
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut twins: HashMap<&str, &str> = HashMap::new();
    for (file, id) in same {
        twins.insert(file, id);
        twins.insert(id, file);
    }
    let mut elsewhere: HashMap<String, i64> = HashMap::new();
    for (_, key, at) in all.iter().filter(|(of, ..)| of != source) {
        elsewhere.entry(hearts::norm(key)).and_modify(|first| *first = (*first).min(*at)).or_insert(*at);
    }
    let mut liked = serde_json::Map::new();
    for (_, key, at) in all.iter().filter(|(of, ..)| of == source) {
        let there = twins.get(hearts::norm(key).as_str()).and_then(|twin| elsewhere.get(*twin));
        liked.insert(key.clone(), json!(there.map_or(*at, |there| *at.min(there))));
    }
    Ok(json!({ "added": added, "liked": liked }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_favorite_is_as_old_as_on_the_side_that_had_it_first() {
        let path = std::env::temp_dir().join(format!("kyopuz-dates-{}.sqlite", crate::util::random_token()));
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            r"CREATE TABLE tracks (source TEXT, track_key TEXT, added_at INTEGER);
              CREATE TABLE favorites (server_id TEXT, ref TEXT, dirty INTEGER, created_at INTEGER);
              INSERT INTO tracks VALUES ('local', 'C:\Ü\A.flac', 100), ('local', 'C:\b.flac', 0), ('jelly', 'aa', 300);
              INSERT INTO favorites VALUES ('local', 'C:\Ü\A.flac', 0, 900), ('jelly', 'aa', 0, 500),
                ('local', 'C:\b.flac', 0, 700), ('jelly', 'bb', 0, 800),
                ('local', 'C:\c.flac', 0, 600), ('jelly', 'cc', 0, 10), ('local', 'C:\d.flac', 2, 600);",
        )
        .unwrap();
        drop(db);
        let same = [(r"c:\ü\a.flac".to_string(), "aa".to_string()), (r"c:\b.flac".to_string(), "bb".to_string())];
        let here = read(&path, "local", &same).unwrap();
        let there = read(&path, "jelly", &same).unwrap();
        let _ = std::fs::remove_file(&path);
        // Not dated yet: left out. Only on one side, or not known to be the same song: its own date.
        assert_eq!(here, json!({ "added": { r"C:\Ü\A.flac": 100 }, "liked": { r"C:\Ü\A.flac": 500, r"C:\b.flac": 700, r"C:\c.flac": 600 } }));
        assert_eq!(there, json!({ "added": { "aa": 300 }, "liked": { "aa": 500, "bb": 700, "cc": 10 } }));
    }
}
