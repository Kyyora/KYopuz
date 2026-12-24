//! Read-only reads of Kopuz's own library database for the `library.dates`
//! bridge method.
//!
//! A track row carries no key in the DOM, so a plugin matches on the text it can
//! see: title, artist, album when the list shows one, and the duration in whole
//! seconds. This module answers those with the two dates the DB keeps:
//! `tracks.added_at` (unix seconds, 0 = unstamped) and the matching
//! `favorites.created_at` (unix seconds, `dirty = 2` is a pending removal and is
//! ignored). For a server row it also returns the service and the track key, so
//! a plugin can ask that service for its own date.
//!
//! The database belongs to Kopuz, so it is opened read-only on every call and
//! closed at the end: `SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only`, a 2 s busy
//! timeout, no writes, no file created, no `immutable=1` (which would ignore the
//! WAL while Kopuz runs). The work runs on the blocking pool, never on the CDP
//! loop.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};

/// The most rows one call accepts (a screenful is ~40; 200 leaves room for a
/// burst while scrolling).
const MAX_ROWS: usize = 200;

/// The path of Kopuz's library DB for a session.
///
/// `KOPUZ_DB_PATH` wins, as it does for Kopuz itself; otherwise it is
/// `<roaming>\kopuz\kopuz\config\kopuz.db`. A sandbox passes its own roaming
/// directory, so it reads the sandbox's DB and never the owner's.
pub fn db_path(roaming: Option<&Path>) -> PathBuf {
    if let Some(p) = std::env::var_os("KOPUZ_DB_PATH") {
        return PathBuf::from(p);
    }
    let roaming = roaming
        .map(Path::to_path_buf)
        .or_else(|| std::env::var_os("APPDATA").map(PathBuf::from))
        .unwrap_or_default();
    roaming
        .join("kopuz")
        .join("kopuz")
        .join("config")
        .join("kopuz.db")
}

#[derive(Clone, Debug)]
struct Ask {
    title: String,
    artist: String,
    album: Option<String>,
    duration: i64,
}

#[derive(Clone, Debug, Default)]
struct Hit {
    added: Option<i64>,
    favorited: Option<i64>,
    service: Option<String>,
    key: Option<String>,
}

impl Hit {
    fn to_json(&self) -> Value {
        json!({
            "added": self.added,
            "favorited": self.favorited,
            "service": self.service,
            "key": self.key,
        })
    }
}

/// Handle `library.dates`. `db` is `None` when the session has no Kopuz DB (the
/// playground and other simulated targets), which answers all-null rows.
pub async fn call(db: Option<&Path>, params: &Value) -> Result<Value> {
    let asks = parse(params)?;
    let Some(db) = db.map(Path::to_path_buf) else {
        let unknown = vec![Hit::default(); asks.len()];
        return Ok(response(&unknown));
    };
    if !db.is_file() {
        // Not "an error": a fresh or empty profile simply has no dates yet.
        let unknown = vec![Hit::default(); asks.len()];
        return Ok(response(&unknown));
    }
    let path = db;
    let hits = tokio::task::spawn_blocking(move || query(&path, &asks))
        .await
        .context("library.dates: the database read panicked")??;
    Ok(response(&hits))
}

fn response(hits: &[Hit]) -> Value {
    json!({ "rows": hits.iter().map(Hit::to_json).collect::<Vec<_>>() })
}

fn parse(params: &Value) -> Result<Vec<Ask>> {
    let rows = params
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("library.dates(rows): \"rows\" must be an array"))?;
    if rows.len() > MAX_ROWS {
        bail!(
            "library.dates: {} rows in one call; the limit is {MAX_ROWS}",
            rows.len()
        );
    }
    rows.iter()
        .enumerate()
        .map(|(i, r)| {
            let text = |key: &str| {
                r.get(key)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| anyhow::anyhow!("library.dates: row {i} needs a string \"{key}\""))
            };
            let album = r
                .get("album")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|a| !a.is_empty())
                .map(str::to_owned);
            let duration = match r.get("duration") {
                Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f.round() as i64)),
                _ => None,
            }
            .filter(|d| *d >= 0)
            .ok_or_else(|| {
                anyhow::anyhow!("library.dates: row {i} needs a non-negative number \"duration\"")
            })?;
            Ok(Ask {
                title: text("title")?,
                artist: text("artist")?,
                album,
                duration,
            })
        })
        .collect()
}

fn query(path: &Path, asks: &[Ask]) -> Result<Vec<Hit>> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| {
        format!(
            "library.dates: could not open {} read-only",
            path.display()
        )
    })?;
    conn.busy_timeout(Duration::from_secs(2))?;
    conn.pragma_update(None, "query_only", true)?;
    asks.iter().map(|a| find(&conn, a)).collect()
}

/// One row's dates. Several tracks can share title, artist, album and duration
/// (the same song in two sources), so a match that is a favourite wins;
/// otherwise the earliest known `added_at` does. A `0` (never stamped) row sorts
/// after a dated one, because it is unknown rather than 1970.
fn find(conn: &Connection, ask: &Ask) -> Result<Hit> {
    let select = "SELECT t.added_at, t.service, t.track_key, \
         (SELECT f.created_at FROM favorites f \
           WHERE f.server_id = t.source AND f.ref = t.track_key AND f.dirty != 2 \
           ORDER BY f.created_at LIMIT 1) AS fav \
         FROM tracks t WHERE t.title = ?1 AND t.artist = ?2 AND t.duration = ?3";
    let order = " ORDER BY (fav IS NULL), (t.added_at = 0), t.added_at, t.rowid_pk LIMIT 1";
    let (sql, binds): (String, Vec<&dyn rusqlite::ToSql>) = match &ask.album {
        Some(album) => (
            format!("{select} AND t.album = ?4{order}"),
            vec![&ask.title, &ask.artist, &ask.duration, album],
        ),
        None => (format!("{select}{order}"), vec![&ask.title, &ask.artist, &ask.duration]),
    };
    let hit = conn
        .prepare_cached(&sql)?
        .query_row(binds.as_slice(), |r| {
            let added: i64 = r.get(0)?;
            let service: Option<String> = r.get(1)?;
            let key: String = r.get(2)?;
            let favorited: Option<i64> = r.get(3)?;
            Ok(Hit {
                added: (added > 0).then_some(added),
                favorited,
                key: service.as_ref().map(|_| key.clone()),
                service,
            })
        })
        .optional()?;
    Ok(hit.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One minimal schema as Kopuz 1.0.1 has it for the columns this reads.
    const SCHEMA: &str = "
        CREATE TABLE tracks (
            rowid_pk  INTEGER PRIMARY KEY,
            source    TEXT NOT NULL,
            track_key TEXT NOT NULL,
            path      TEXT,
            service   TEXT,
            title     TEXT NOT NULL,
            artist    TEXT NOT NULL,
            album     TEXT NOT NULL,
            duration  INTEGER NOT NULL,
            added_at  INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE favorites (
            server_id  TEXT NOT NULL,
            ref        TEXT NOT NULL,
            dirty      INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            PRIMARY KEY (server_id, ref)
        );
    ";

    fn seeded() -> (PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("kyopuz-kopuzdb-{}", crate::util::random_token()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kopuz.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        // A local track, added 2026-01-02.
        conn.execute(
            "INSERT INTO tracks (source, track_key, path, service, title, artist, album, duration, added_at) \
             VALUES ('local', 'C:\\Music\\a.flac', 'C:\\Music\\a.flac', NULL, 'Alpha', 'Ada', 'One', 180, 1767312000)",
            [],
        )
        .unwrap();
        // The same song from Jellyfin, added later, and favourited.
        conn.execute(
            "INSERT INTO tracks (source, track_key, path, service, title, artist, album, duration, added_at) \
             VALUES ('jellyfin', 'jf-1', NULL, 'jellyfin', 'Alpha', 'Ada', 'One', 180, 1768000000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (server_id, ref, dirty, created_at) VALUES ('jellyfin', 'jf-1', 0, 1770000000)",
            [],
        )
        .unwrap();
        // A duplicate title with its own duration, added earliest of all.
        conn.execute(
            "INSERT INTO tracks (source, track_key, path, service, title, artist, album, duration, added_at) \
             VALUES ('local', 'C:\\Music\\b.flac', 'C:\\Music\\b.flac', NULL, 'Alpha', 'Ada', 'Two', 200, 1700000000)",
            [],
        )
        .unwrap();
        // A pending removal: it must not count as a favourite.
        conn.execute(
            "INSERT INTO tracks (source, track_key, path, service, title, artist, album, duration, added_at) \
             VALUES ('jellyfin', 'jf-2', NULL, 'jellyfin', 'Beta', 'Bob', 'One', 90, 1769000000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (server_id, ref, dirty, created_at) VALUES ('jellyfin', 'jf-2', 2, 1771000000)",
            [],
        )
        .unwrap();
        // An unstamped server row: unknown, so it sorts after a dated match.
        conn.execute(
            "INSERT INTO tracks (source, track_key, path, service, title, artist, album, duration, added_at) \
             VALUES ('jellyfin', 'jf-3', NULL, 'jellyfin', 'Gamma', 'Gus', 'One', 60, 0)",
            [],
        )
        .unwrap();
        drop(conn);
        (dir, path)
    }

    #[test]
    fn reads_both_dates_and_leaves_the_file_untouched() {
        let (dir, path) = seeded();
        let before = std::fs::metadata(&path).unwrap();
        let asks = vec![
            // The favourited copy wins over the earlier local one.
            Ask { title: "Alpha".into(), artist: "Ada".into(), album: Some("One".into()), duration: 180 },
            // No favourite: the earliest dated match.
            Ask { title: "Alpha".into(), artist: "Ada".into(), album: Some("Two".into()), duration: 200 },
            // dirty = 2 is a pending removal, not a favourite.
            Ask { title: "Beta".into(), artist: "Bob".into(), album: None, duration: 90 },
            Ask { title: "Gamma".into(), artist: "Gus".into(), album: None, duration: 60 },
            Ask { title: "None".into(), artist: "Nobody".into(), album: None, duration: 1 },
        ];
        let hits = query(&path, &asks).unwrap();
        assert_eq!(hits[0].added, Some(1768000000));
        assert_eq!(hits[0].favorited, Some(1770000000));
        assert_eq!(hits[0].service.as_deref(), Some("jellyfin"));
        assert_eq!(hits[0].key.as_deref(), Some("jf-1"));
        assert_eq!(hits[1].added, Some(1700000000));
        assert_eq!(hits[1].favorited, None);
        assert_eq!(hits[1].service, None, "a local row has no service");
        assert_eq!(hits[1].key, None, "a local row has no key");
        assert_eq!(hits[2].favorited, None);
        assert_eq!(hits[2].added, Some(1769000000));
        assert_eq!(hits[3].added, None, "0 means unstamped");
        assert_eq!(hits[3].key.as_deref(), Some("jf-3"));
        assert_eq!(hits[4].to_json(), json!({"added": null, "favorited": null, "service": null, "key": null}));

        let after = std::fs::metadata(&path).unwrap();
        assert_eq!(before.len(), after.len(), "the DB file size changed");
        assert_eq!(
            before.modified().unwrap(),
            after.modified().unwrap(),
            "the DB file mtime changed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_database_answers_all_null() {
        let (dir, path) = seeded();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(!path.is_file());
        let v = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(call(Some(&path), &json!({"rows": [{"title": "a", "artist": "b", "duration": 1}]})))
            .unwrap();
        assert_eq!(
            v["rows"][0],
            json!({"added": null, "favorited": null, "service": null, "key": null})
        );
    }

    #[test]
    fn refuses_more_than_the_limit() {
        let rows: Vec<Value> = (0..=MAX_ROWS)
            .map(|i| json!({"title": i.to_string(), "artist": "a", "duration": 1}))
            .collect();
        let err = parse(&json!({ "rows": rows })).unwrap_err().to_string();
        assert!(err.contains("limit is 200"), "unexpected error: {err}");
    }
}
