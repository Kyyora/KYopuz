//! `kopuz.db`: a small per-plugin SQLite key-value store (see docs/plugin-api.md).
//!
//! Plugins pass table names, never SQL, so there is exactly one real table
//! (`kv`), every parameter is bound, and a plugin cannot reach another file or
//! run migrations. Each plugin gets its own database file and its own worker
//! thread: the bridge's async dispatch sends a job and awaits the reply, so the
//! CDP loop never blocks on SQLite. The worker, connection and file are created
//! lazily on the plugin's first `kopuz.db` call.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock, mpsc},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, anyhow, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

use crate::store;

/// Hard cap on one plugin's database file (bytes). Enforced by `max_page_count`.
const MAX_DB_BYTES: i64 = 1 << 30; // 1 GiB
/// A `get` only rewrites `used_at` when the stored stamp is this old.
const TOUCH_AFTER_SECS: i64 = 86_400;
/// Largest accepted value, in bytes of serialized JSON.
const MAX_VALUE_BYTES: usize = 16 << 20; // 16 MiB
/// Longest accepted key, in bytes.
const MAX_KEY_BYTES: usize = 1024;
/// Maximum number of keys or entries in one `getMany`/`setMany` batch.
const MAX_BATCH: usize = 500;

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Table names are the plugin's namespaces: `^[a-z][a-z0-9_]{0,31}$`.
fn check_table(table: &str) -> Result<()> {
    let mut b = table.bytes();
    let first = matches!(b.next(), Some(b'a'..=b'z'));
    let rest = b.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
    if table.len() <= 32 && first && rest {
        Ok(())
    } else {
        bail!("db: table name '{table}' must match ^[a-z][a-z0-9_]{{0,31}}$")
    }
}

fn check_key(key: &str) -> Result<()> {
    if key.is_empty() {
        bail!("db: key must not be empty");
    }
    if key.len() > MAX_KEY_BYTES {
        bail!(
            "db: key is {} bytes; the limit is {MAX_KEY_BYTES}",
            key.len()
        );
    }
    Ok(())
}

/// One plugin's open database. The connection lives on the plugin's worker
/// thread; nothing else touches it, so ordinary `rusqlite` calls are enough.
struct Store {
    conn: Connection,
}

impl Store {
    fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("db: could not create {}", dir.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("db: could not open {}", path.display()))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        // `auto_vacuum` must be set before the table exists to apply to a new file.
        conn.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
        // journal_mode returns a row, so read it rather than ignore results.
        conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        // `max_page_count` is in pages; 1 GiB / page_size. A write past it fails
        // with SQLITE_FULL instead of growing the file without bound.
        let page: i64 = conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .unwrap_or(4096)
            .max(1);
        conn.pragma_update(None, "max_page_count", MAX_DB_BYTES / page)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS kv(
                 tbl TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
                 bytes INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
                 used_at INTEGER NOT NULL, PRIMARY KEY(tbl,key)) WITHOUT ROWID;",
        )?;
        Ok(Store { conn })
    }

    /// A write that hits the file-size cap becomes a clear error.
    fn write_err(e: rusqlite::Error) -> anyhow::Error {
        let msg = e.to_string();
        if msg.contains("database or disk is full") || msg.contains("database is full") {
            anyhow!("db: the 1 GiB limit for this plugin's database has been reached")
        } else {
            anyhow!("db: write failed: {msg}")
        }
    }

    fn get(&self, table: &str, key: &str) -> Result<Value> {
        check_table(table)?;
        check_key(key)?;
        let row: Option<(String, i64)> = self
            .conn
            .query_row(
                "SELECT value, used_at FROM kv WHERE tbl=?1 AND key=?2",
                params![table, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((value, used_at)) = row else {
            return Ok(Value::Null);
        };
        // Ordinary reads must not write: only refresh a stale stamp.
        let now = now_secs();
        if now - used_at > TOUCH_AFTER_SECS {
            // Best effort: a full database must not fail the read.
            let _ = self.conn.execute(
                "UPDATE kv SET used_at=?3 WHERE tbl=?1 AND key=?2",
                params![table, key, now],
            );
        }
        serde_json::from_str(&value)
            .map_err(|e| anyhow!("db: stored value for '{table}/{key}' is not valid JSON: {e}"))
    }

    fn set(&self, table: &str, key: &str, value: &Value, pinned: Option<bool>) -> Result<Value> {
        check_table(table)?;
        check_key(key)?;
        let text = serde_json::to_string(value)?;
        if text.len() > MAX_VALUE_BYTES {
            bail!(
                "db: value for '{table}/{key}' is {} bytes; the limit is {MAX_VALUE_BYTES}",
                text.len()
            );
        }
        let bytes = text.len() as i64;
        let now = now_secs();
        match pinned {
            // Setting `pinned` explicitly (in either direction).
            Some(p) => self
                .conn
                .execute(
                    "INSERT INTO kv(tbl,key,value,bytes,pinned,used_at) VALUES(?1,?2,?3,?4,?5,?6)
                     ON CONFLICT(tbl,key) DO UPDATE SET value=excluded.value, bytes=excluded.bytes,
                         pinned=excluded.pinned, used_at=excluded.used_at",
                    params![table, key, text, bytes, p as i64, now],
                )
                .map_err(Self::write_err)?,
            // Omitted: a new row is unpinned, an existing row keeps its flag.
            None => self
                .conn
                .execute(
                    "INSERT INTO kv(tbl,key,value,bytes,pinned,used_at) VALUES(?1,?2,?3,?4,0,?5)
                     ON CONFLICT(tbl,key) DO UPDATE SET value=excluded.value, bytes=excluded.bytes,
                         used_at=excluded.used_at",
                    params![table, key, text, bytes, now],
                )
                .map_err(Self::write_err)?,
        };
        Ok(Value::Null)
    }

    fn get_many(&self, table: &str, keys: &[String]) -> Result<Value> {
        check_table(table)?;
        if keys.len() > MAX_BATCH {
            bail!(
                "db: batch of {} keys exceeds the limit of {MAX_BATCH}",
                keys.len()
            );
        }
        for key in keys {
            check_key(key)?;
        }
        let mut out = Map::new();
        if keys.is_empty() {
            return Ok(Value::Object(out));
        }
        let now = now_secs();
        let mut stale: Vec<&str> = Vec::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT value, used_at FROM kv WHERE tbl=?1 AND key=?2")?;
            for key in keys {
                if out.contains_key(key) {
                    continue;
                }
                let row: Option<(String, i64)> = stmt
                    .query_row(params![table, key], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;
                let Some((value, used_at)) = row else {
                    continue;
                };
                if now - used_at > TOUCH_AFTER_SECS {
                    stale.push(key.as_str());
                }
                let parsed = serde_json::from_str(&value).map_err(|e| {
                    anyhow!("db: stored value for '{table}/{key}' is not valid JSON: {e}")
                })?;
                out.insert(key.clone(), parsed);
            }
        }
        if !stale.is_empty() {
            // Best effort: a full database must not fail the read.
            let _ = (|| -> rusqlite::Result<()> {
                let tx = self.conn.unchecked_transaction()?;
                {
                    let mut upd = tx.prepare("UPDATE kv SET used_at=?3 WHERE tbl=?1 AND key=?2")?;
                    for key in stale {
                        upd.execute(params![table, key, now])?;
                    }
                }
                tx.commit()
            })();
        }
        Ok(Value::Object(out))
    }

    fn set_many(&self, table: &str, entries: &[(String, Value, Option<bool>)]) -> Result<Value> {
        check_table(table)?;
        if entries.len() > MAX_BATCH {
            bail!(
                "db: batch of {} entries exceeds the limit of {MAX_BATCH}",
                entries.len()
            );
        }
        let mut prepared = Vec::with_capacity(entries.len());
        for (key, value, pinned) in entries {
            check_key(key)?;
            let text = serde_json::to_string(value)?;
            if text.len() > MAX_VALUE_BYTES {
                bail!(
                    "db: value for '{table}/{key}' is {} bytes; the limit is {MAX_VALUE_BYTES}",
                    text.len()
                );
            }
            prepared.push((key.as_str(), text, *pinned));
        }
        if prepared.is_empty() {
            return Ok(Value::Null);
        }
        let now = now_secs();
        let tx = self.conn.unchecked_transaction()?;
        {
            let mut with_pin = tx.prepare_cached(
                "INSERT INTO kv(tbl,key,value,bytes,pinned,used_at) VALUES(?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(tbl,key) DO UPDATE SET value=excluded.value, bytes=excluded.bytes,
                     pinned=excluded.pinned, used_at=excluded.used_at",
            )?;
            let mut keep_pin = tx.prepare_cached(
                "INSERT INTO kv(tbl,key,value,bytes,pinned,used_at) VALUES(?1,?2,?3,?4,0,?5)
                 ON CONFLICT(tbl,key) DO UPDATE SET value=excluded.value, bytes=excluded.bytes,
                     used_at=excluded.used_at",
            )?;
            for (key, text, pinned) in &prepared {
                let bytes = text.len() as i64;
                match pinned {
                    Some(p) => with_pin
                        .execute(params![table, key, text, bytes, *p as i64, now])
                        .map_err(Self::write_err)?,
                    None => keep_pin
                        .execute(params![table, key, text, bytes, now])
                        .map_err(Self::write_err)?,
                };
            }
        }
        tx.commit().map_err(Self::write_err)?;
        Ok(Value::Null)
    }

    fn delete(&self, table: &str, key: &str) -> Result<Value> {
        check_table(table)?;
        check_key(key)?;
        self.conn.execute(
            "DELETE FROM kv WHERE tbl=?1 AND key=?2",
            params![table, key],
        )?;
        Ok(Value::Null)
    }

    fn clear(&self, table: &str) -> Result<Value> {
        check_table(table)?;
        self.conn
            .execute("DELETE FROM kv WHERE tbl=?1", params![table])?;
        self.reclaim()?;
        Ok(Value::Null)
    }

    fn stats(&self) -> Result<Value> {
        let mut stmt = self
            .conn
            .prepare("SELECT tbl, COUNT(*), COALESCE(SUM(bytes),0) FROM kv GROUP BY tbl")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        let mut out = Map::new();
        for row in rows {
            let (table, count, bytes) = row?;
            out.insert(table, json!({"rows": count, "bytes": bytes}));
        }
        Ok(Value::Object(out))
    }

    /// Evict least recently used unpinned rows, across all tables, until the
    /// total stored value bytes are at or below `max_bytes`.
    fn trim(&self, max_bytes: i64) -> Result<Value> {
        if max_bytes < 0 {
            bail!("db.trim(maxBytes): maxBytes must be zero or more");
        }
        let total: i64 = self
            .conn
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM kv", [], |r| r.get(0))?;
        let victims: Vec<(String, String, i64)> = {
            let mut stmt = self.conn.prepare(
                "SELECT tbl, key, bytes FROM kv WHERE pinned=0 ORDER BY used_at ASC, tbl ASC, key ASC",
            )?;
            let it = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?;
            let mut v = Vec::new();
            for row in it {
                v.push(row?);
            }
            v
        };
        let mut remaining = total;
        let mut evicted = 0i64;
        let tx = self.conn.unchecked_transaction()?;
        for (table, key, bytes) in victims {
            if remaining <= max_bytes {
                break;
            }
            tx.execute(
                "DELETE FROM kv WHERE tbl=?1 AND key=?2",
                params![table, key],
            )?;
            remaining -= bytes;
            evicted += 1;
        }
        tx.commit()?;
        if evicted > 0 {
            self.reclaim()?;
        }
        Ok(json!({"evicted": evicted, "bytes": remaining}))
    }

    /// Hand freed pages back so the file really shrinks (needs `auto_vacuum`).
    fn reclaim(&self) -> Result<()> {
        // One result row per freed page: stop stepping and the rest stay free.
        let mut stmt = self.conn.prepare("PRAGMA incremental_vacuum")?;
        let mut rows = stmt.query([])?;
        while rows.next()?.is_some() {}
        // In WAL mode the main file is only truncated by a checkpoint.
        self.checkpoint();
        Ok(())
    }

    /// Fold the WAL back into the main file, so no `-wal`/`-shm` remains.
    fn checkpoint(&self) {
        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
}

/// One request for a plugin's worker thread. The reply is an async channel, so
/// the awaiting dispatch task never touches SQLite itself.
enum Job {
    Get {
        table: String,
        key: String,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    GetMany {
        table: String,
        keys: Vec<String>,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    Set {
        table: String,
        key: String,
        value: Value,
        pinned: Option<bool>,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    SetMany {
        table: String,
        entries: Vec<(String, Value, Option<bool>)>,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    Delete {
        table: String,
        key: String,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    Clear {
        table: String,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    Stats {
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    Trim {
        max: i64,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    },
    Close {
        reply: tokio::sync::oneshot::Sender<()>,
    },
}

fn worker(rx: mpsc::Receiver<Job>, store: Store) {
    // FIFO: earlier calls complete first, including across a close.
    while let Ok(job) = rx.recv() {
        match job {
            Job::Get { table, key, reply } => {
                let _ = reply.send(store.get(&table, &key));
            }
            Job::GetMany { table, keys, reply } => {
                let _ = reply.send(store.get_many(&table, &keys));
            }
            Job::Set {
                table,
                key,
                value,
                pinned,
                reply,
            } => {
                let _ = reply.send(store.set(&table, &key, &value, pinned));
            }
            Job::SetMany {
                table,
                entries,
                reply,
            } => {
                let _ = reply.send(store.set_many(&table, &entries));
            }
            Job::Delete { table, key, reply } => {
                let _ = reply.send(store.delete(&table, &key));
            }
            Job::Clear { table, reply } => {
                let _ = reply.send(store.clear(&table));
            }
            Job::Stats { reply } => {
                let _ = reply.send(store.stats());
            }
            Job::Trim { max, reply } => {
                let _ = reply.send(store.trim(max));
            }
            Job::Close { reply } => {
                store.checkpoint();
                drop(store); // closes the file, removing -wal/-shm
                let _ = reply.send(());
                return;
            }
        }
    }
    store.checkpoint();
}

struct DbHandle {
    tx: mpsc::Sender<Job>,
    join: Option<thread::JoinHandle<()>>,
}

fn registry() -> &'static Mutex<HashMap<String, DbHandle>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, DbHandle>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The worker for `id`, started on first use. A plugin that never calls
/// `kopuz.db` gets no thread, no file and no folder.
async fn sender(id: &str) -> Result<mpsc::Sender<Job>> {
    let locked = || registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(h) = locked().get(id) {
        return Ok(h.tx.clone());
    }
    // Opening can be slow (WAL recovery), so it stays off the async runtime.
    let path: PathBuf = store::data_dir(id).join("db.sqlite");
    let store = tokio::task::spawn_blocking(move || Store::open(&path))
        .await
        .context("db: opening the database stopped early")??;
    let mut reg = locked();
    // A concurrent first call may have won; its worker serves this call too.
    if let Some(h) = reg.get(id) {
        return Ok(h.tx.clone());
    }
    let (tx, rx) = mpsc::channel();
    let join = thread::Builder::new()
        .name(format!("kyopuz-db-{id}"))
        .spawn(move || worker(rx, store))
        .context("db: could not start the database worker")?;
    reg.insert(
        id.to_string(),
        DbHandle {
            tx: tx.clone(),
            join: Some(join),
        },
    );
    Ok(tx)
}

fn str_param<'a>(params: &'a Value, method: &str, name: &str) -> Result<&'a str> {
    params
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{method}({name}): {name} must be a string"))
}

fn parse_keys(params: &Value) -> Result<Vec<String>> {
    let arr = params
        .get("keys")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("db.getMany(table, keys): keys must be an array of strings"))?;
    if arr.len() > MAX_BATCH {
        bail!(
            "db: batch of {} keys exceeds the limit of {MAX_BATCH}",
            arr.len()
        );
    }
    arr.iter()
        .map(|v| {
            v.as_str()
                .map(str::to_string)
                .ok_or_else(|| anyhow!("db.getMany(table, keys): keys must be an array of strings"))
        })
        .collect()
}

fn parse_entries(params: &Value) -> Result<Vec<(String, Value, Option<bool>)>> {
    let arr = params
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("db.setMany(table, entries): entries must be an array"))?;
    if arr.len() > MAX_BATCH {
        bail!(
            "db: batch of {} entries exceeds the limit of {MAX_BATCH}",
            arr.len()
        );
    }
    arr.iter()
        .map(|item| {
            let key = item
                .get("key")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("db.setMany(table, entries): each entry needs a string key"))?
                .to_string();
            let value = item.get("value").cloned().unwrap_or(Value::Null);
            let pinned = item.get("pinned").and_then(Value::as_bool);
            Ok((key, value, pinned))
        })
        .collect()
}

/// Handle a `db.*` bridge call for plugin `id`. No permission is needed (like
/// `storage`); the database is keyed by the caller's plugin id, so a plugin can
/// only ever reach its own file.
pub async fn call(id: &str, method: &str, params: &Value) -> Result<Value> {
    let tx = sender(id).await?;
    let (reply, rx) = tokio::sync::oneshot::channel();
    let job = match method {
        "db.get" => Job::Get {
            table: str_param(params, "db.get(table, key)", "table")?.to_string(),
            key: str_param(params, "db.get(table, key)", "key")?.to_string(),
            reply,
        },
        "db.getMany" => Job::GetMany {
            table: str_param(params, "db.getMany(table, keys)", "table")?.to_string(),
            keys: parse_keys(params)?,
            reply,
        },
        "db.set" => Job::Set {
            table: str_param(params, "db.set(table, key, value)", "table")?.to_string(),
            key: str_param(params, "db.set(table, key, value)", "key")?.to_string(),
            value: params.get("value").cloned().unwrap_or(Value::Null),
            pinned: params.get("pinned").and_then(Value::as_bool),
            reply,
        },
        "db.setMany" => Job::SetMany {
            table: str_param(params, "db.setMany(table, entries)", "table")?.to_string(),
            entries: parse_entries(params)?,
            reply,
        },
        "db.delete" => Job::Delete {
            table: str_param(params, "db.delete(table, key)", "table")?.to_string(),
            key: str_param(params, "db.delete(table, key)", "key")?.to_string(),
            reply,
        },
        "db.clear" => Job::Clear {
            table: str_param(params, "db.clear(table)", "table")?.to_string(),
            reply,
        },
        "db.stats" => Job::Stats { reply },
        "db.trim" => Job::Trim {
            max: params
                .get("maxBytes")
                .and_then(Value::as_i64)
                .ok_or_else(|| anyhow!("db.trim(maxBytes): maxBytes must be a number"))?,
            reply,
        },
        other => bail!("unknown host method '{other}'"),
    };
    tx.send(job)
        .map_err(|_| anyhow!("db: the database worker for '{id}' has stopped"))?;
    rx.await
        .map_err(|_| anyhow!("db: the database worker for '{id}' did not reply"))?
}

/// Close one plugin's database (checkpoint, then drop the connection) and stop
/// its worker thread. Called when a plugin unloads or is removed.
pub async fn close(id: &str) {
    let handle = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    let Some(DbHandle { tx, join }) = handle else {
        return;
    };
    let (reply, done) = tokio::sync::oneshot::channel();
    // If the worker is gone the send fails and there is nothing to wait for.
    if tx.send(Job::Close { reply }).is_ok() {
        let _ = done.await;
    }
    drop(tx);
    if let Some(join) = join {
        let _ = tokio::task::spawn_blocking(move || join.join()).await;
    }
}

/// Close every open database (host shutdown).
pub async fn close_all() {
    let ids: Vec<String> = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .cloned()
        .collect();
    for id in ids {
        close(&id).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What tests of an earlier run left is cleared first: a database is still open when its own test ends.
    fn temp_path() -> PathBuf {
        static FRESH: std::sync::Once = std::sync::Once::new();
        let all = std::env::temp_dir().join("kyopuz-db-test");
        FRESH.call_once(|| {
            let _ = std::fs::remove_dir_all(&all);
        });
        all.join(crate::util::random_token()).join("db.sqlite")
    }

    fn temp_db() -> Store {
        Store::open(&temp_path()).unwrap()
    }

    #[test]
    fn trim_shrinks_the_file_and_pinned_data_survives_reopen() {
        let path = temp_path();
        let s = Store::open(&path).unwrap();
        let blob = json!("x".repeat(1 << 20));
        for i in 0..8 {
            s.set("t", &i.to_string(), &blob, None).unwrap();
        }
        s.set("t", "keep", &json!(1), Some(true)).unwrap();
        s.checkpoint();
        let full = std::fs::metadata(&path).unwrap().len();
        s.trim(0).unwrap();
        let small = std::fs::metadata(&path).unwrap().len();
        assert!(small * 4 < full, "{full} -> {small}");
        drop(s);
        assert!(!path.with_extension("sqlite-wal").exists());
        let s = Store::open(&path).unwrap();
        assert_eq!(s.get("t", "keep").unwrap(), json!(1));
    }

    #[test]
    fn a_corrupt_file_is_an_error() {
        let path = temp_path();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, vec![0x5a; 8192]).unwrap();
        assert!(Store::open(&path).is_err());
    }

    #[test]
    fn round_trip_and_delete() {
        let s = temp_db();
        assert_eq!(s.get("lyrics", "song").unwrap(), Value::Null);
        s.set("lyrics", "song", &json!({"a": 1, "b": [2, 3]}), None)
            .unwrap();
        assert_eq!(
            s.get("lyrics", "song").unwrap(),
            json!({"a": 1, "b": [2, 3]})
        );
        s.delete("lyrics", "song").unwrap();
        assert_eq!(s.get("lyrics", "song").unwrap(), Value::Null);
        s.set("tracks", "k", &json!(true), None).unwrap();
        s.clear("tracks").unwrap();
        assert_eq!(s.get("tracks", "k").unwrap(), Value::Null);
    }

    #[test]
    fn stats_counts_every_table() {
        let s = temp_db();
        s.set("a", "1", &json!("x"), None).unwrap();
        s.set("a", "2", &json!("yy"), None).unwrap();
        s.set("b", "1", &json!(5), None).unwrap();
        let st = s.stats().unwrap();
        assert_eq!(st["a"]["rows"], json!(2));
        assert_eq!(st["a"]["bytes"], json!(7)); // "\"x\"" (3) + "\"yy\"" (4)
        assert_eq!(st["b"]["rows"], json!(1));
        assert_eq!(st["b"]["bytes"], json!(1));
    }

    #[test]
    fn pinned_rows_survive_trim() {
        let s = temp_db();
        s.set("t", "keep", &json!("pinned"), Some(true)).unwrap();
        s.set("t", "drop", &json!("free"), None).unwrap();
        assert!(s.get("t", "drop").unwrap() != Value::Null);
        let r = s.trim(0).unwrap();
        assert_eq!(r["evicted"], json!(1));
        assert_eq!(s.get("t", "keep").unwrap(), json!("pinned"));
        assert_eq!(s.get("t", "drop").unwrap(), Value::Null);
    }

    #[test]
    fn explicit_pinned_false_unpins() {
        let s = temp_db();
        s.set("t", "k", &json!(1), Some(true)).unwrap();
        s.set("t", "k", &json!(2), Some(false)).unwrap();
        assert_eq!(s.trim(0).unwrap()["evicted"], json!(1));
        assert_eq!(s.get("t", "k").unwrap(), Value::Null);
    }

    #[test]
    fn trim_evicts_least_recently_used_first() {
        let s = temp_db();
        s.set("t", "old", &json!("old"), None).unwrap();
        s.set("t", "mid", &json!("mid"), None).unwrap();
        s.set("t", "new", &json!("new"), None).unwrap();
        // Pin the stamps so the order is exact, not clock-dependent.
        for (k, at) in [("old", 100), ("mid", 200), ("new", 300)] {
            s.conn
                .execute(
                    "UPDATE kv SET used_at=?2 WHERE tbl='t' AND key=?1",
                    params![k, at],
                )
                .unwrap();
        }
        // Keep only the newest: room for one 5-byte value.
        let r = s.trim(5).unwrap();
        assert_eq!(r["evicted"], json!(2));
        assert_eq!(r["bytes"], json!(5));
        assert_eq!(s.get("t", "new").unwrap(), json!("new"));
        assert_eq!(s.get("t", "old").unwrap(), Value::Null);
        assert_eq!(s.get("t", "mid").unwrap(), Value::Null);
    }

    #[test]
    fn reads_do_not_refresh_a_fresh_stamp() {
        let s = temp_db();
        s.set("t", "k", &json!(1), None).unwrap();
        let at = || -> i64 {
            s.conn
                .query_row(
                    "SELECT used_at FROM kv WHERE tbl='t' AND key='k'",
                    [],
                    |r| r.get(0),
                )
                .unwrap()
        };
        let before = at();
        s.get("t", "k").unwrap();
        assert_eq!(at(), before);
        // A stale stamp is refreshed by a read.
        s.conn
            .execute("UPDATE kv SET used_at=0 WHERE tbl='t'", [])
            .unwrap();
        s.get("t", "k").unwrap();
        assert!(at() > 0);
    }

    #[test]
    fn validation_rejects_bad_names_keys_and_values() {
        let s = temp_db();
        assert!(s.get("Bad", "k").is_err());
        assert!(s.get("9bad", "k").is_err());
        assert!(s.get("a".repeat(33).as_str(), "k").is_err());
        assert!(s.set("ok", "", &json!(1), None).is_err());
        assert!(
            s.set("ok", &"k".repeat(MAX_KEY_BYTES + 1), &json!(1), None)
                .is_err()
        );
        let big = Value::String("x".repeat(MAX_VALUE_BYTES));
        assert!(s.set("ok", "k", &big, None).is_err());
        assert!(s.trim(-1).is_err());
        // Bounds are accepted.
        assert!(s.set("ok", "k", &json!(1), None).is_ok());
        assert!(s.get("ok", "k").is_ok());
    }

    #[test]
    fn get_many_and_set_many_round_trip() {
        let s = temp_db();
        let timeout: i64 = s
            .conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        assert_eq!(timeout, 5000);

        assert_eq!(s.get_many("t", &[]).unwrap(), json!({}));
        assert_eq!(s.set_many("t", &[]).unwrap(), Value::Null);

        s.set_many(
            "t",
            &[
                ("a".into(), json!(1), Some(true)),
                ("b".into(), json!("two"), None),
                ("c".into(), json!({"x": true}), Some(false)),
            ],
        )
        .unwrap();
        // Omitting `pinned` on an existing pinned row preserves the pin.
        s.set_many("t", &[("a".into(), json!(10), None)]).unwrap();
        assert_eq!(s.trim(0).unwrap()["evicted"], json!(2));

        let got = s
            .get_many(
                "t",
                &[
                    "a".into(),
                    "missing".into(),
                    "b".into(),
                    "a".into(),
                    "c".into(),
                ],
            )
            .unwrap();
        assert_eq!(got, json!({"a": 10}));

        // Stale `used_at` is refreshed by `get_many`.
        s.conn
            .execute("UPDATE kv SET used_at=0 WHERE tbl='t' AND key='a'", [])
            .unwrap();
        assert_eq!(s.get_many("t", &["a".into()]).unwrap(), json!({"a": 10}));
        let used_at: i64 = s
            .conn
            .query_row(
                "SELECT used_at FROM kv WHERE tbl='t' AND key='a'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(used_at > 0);
    }

    #[test]
    fn get_many_and_set_many_are_atomic_and_enforce_limits() {
        let s = temp_db();
        let too_many_keys: Vec<String> = (0..=MAX_BATCH).map(|i| format!("k{i}")).collect();
        assert!(s.get_many("t", &too_many_keys).is_err());

        let too_many_entries: Vec<(String, Value, Option<bool>)> = (0..=MAX_BATCH)
            .map(|i| (format!("k{i}"), json!(i), None))
            .collect();
        assert!(s.set_many("t", &too_many_entries).is_err());

        assert!(s.get_many("Bad", &["k".into()]).is_err());
        assert!(s.set_many("Bad", &[("k".into(), json!(1), None)]).is_err());

        // Bad key later in the batch must leave earlier entries unwritten.
        assert!(
            s.set_many(
                "t",
                &[
                    ("good".into(), json!(1), None),
                    ("".into(), json!(2), None),
                ]
            )
            .is_err()
        );
        assert_eq!(s.get("t", "good").unwrap(), Value::Null);

        // Oversized value later in the batch must leave earlier entries unwritten.
        let big = Value::String("x".repeat(MAX_VALUE_BYTES));
        assert!(
            s.set_many(
                "t",
                &[("good".into(), json!(1), None), ("big".into(), big, None)]
            )
            .is_err()
        );
        assert_eq!(s.get("t", "good").unwrap(), Value::Null);

        // Param parsers reject wrong shapes and oversized batches.
        assert!(parse_keys(&json!({"keys": [1]})).is_err());
        assert!(parse_keys(&json!({"keys": too_many_keys})).is_err());
        assert!(parse_entries(&json!({"entries": [{"value": 1}]})).is_err());
        assert_eq!(
            parse_entries(&json!({"entries": [{"key": "a", "value": 2, "pinned": true}]}))
                .unwrap(),
            vec![("a".to_string(), json!(2), Some(true))]
        );
    }
}
