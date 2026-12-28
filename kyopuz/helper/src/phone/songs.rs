//! A song's bytes and its lyric files. A song of this PC and one of a Jellyfin server that keeps its files on this
//! PC both come straight from the disk; only a server elsewhere is asked for the song itself.

use std::{
    collections::HashMap,
    io::{Read as _, SeekFrom},
    os::windows::fs::OpenOptionsExt as _,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use anyhow::Result;
use futures_util::stream;
use http_body_util::{BodyExt as _, StreamBody};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Frame},
    header::{self, HeaderValue},
};
use rusqlite::{Connection, OpenFlags, OptionalExtension as _};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};

use super::server::{Body, Phones, Problem, decode, empty, json_answer, plain};
use crate::{backup, jellyfin::Login, lyricfiles, store};

/// Read at once: few trips to a hard disk, and little to hold for each phone.
const PIECE: usize = 256 * 1024;
const MANY: usize = 1000;
const LONGEST_KEY: usize = 4096;

#[derive(Clone)]
enum Song {
    File(PathBuf),
    Server(Login, String),
}

/// A server that did not answer is left alone this long, or every song of a list would wait for it.
const DOWN: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct Songs {
    /// Where songs were found. A player asks for a song in many pieces, and only the first has to look.
    found: Mutex<HashMap<String, Song>>,
    down: Arc<Mutex<Option<Instant>>>,
}

impl Songs {
    fn down(&self) -> bool {
        self.down.lock().unwrap().is_some_and(|since| since.elapsed() < DOWN)
    }
}

/// The file on this PC that is the same song as this one of a server: same title and album, and as long. The library
/// knows it at once, also while the server is off.
fn twin(library: &Path, id: &str) -> Option<String> {
    let db = Connection::open_with_flags(library, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    db.busy_timeout(Duration::from_secs(1)).ok()?;
    let mut ask = db
        .prepare(
            "SELECT here.track_key, here.artist = there.artist FROM tracks there JOIN tracks here ON here.source = 'local' \
             AND here.title = there.title AND here.album = there.album AND abs(here.duration - there.duration) <= 1 \
             WHERE there.track_key = ?1 AND there.source <> 'local' AND there.title <> '' AND there.album <> '' AND there.duration > 0",
        )
        .ok()?;
    let all: Vec<(String, bool)> = ask.query_map([id], |row| Ok((row.get(0)?, row.get(1)?))).ok()?.flatten().collect();
    let mut same = all.iter().filter(|(_, artist)| *artist);
    match (all.as_slice(), same.next(), same.next()) {
        ([(only, _)], ..) => Some(only.clone()),
        // Two on one album with one name and length: then the artist has to tell them apart.
        (_, Some((one, _)), None) => Some(one.clone()),
        _ => None,
    }
}

fn good_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= LONGEST_KEY && !key.chars().any(char::is_control)
}

async fn find(phones: &Arc<Phones>, key: &str) -> Result<Option<Song>> {
    if let Some(song) = phones.songs.found.lock().unwrap().get(key) {
        return Ok(Some(song.clone()));
    }
    for again in [false, true] {
        let known = phones.library.known(again).await?;
        let wanted = key.to_string();
        let down = phones.songs.down();
        let song = tokio::task::spawn_blocking(move || {
            if lyricfiles::is_path(&wanted) {
                return lyricfiles::song_under(&wanted, &known.roots).map(Song::File);
            }
            let here = backup::nightly_library().and_then(|library| twin(&library, &wanted));
            if let Some(file) = here.and_then(|file| lyricfiles::song_under(&file, &known.roots)) {
                return Some(Song::File(file));
            }
            let login = known.login.clone()?;
            Some(match (!down).then(|| lyricfiles::song_of(&login, &wanted)).flatten() {
                Some(file) => Song::File(file),
                None => Song::Server(login, wanted),
            })
        })
        .await?;
        if let Some(Song::File(file)) = &song
            && kind(file).is_none()
        {
            return Ok(None);
        }
        // Not kept while the server is off: it may still name a file here.
        if down && matches!(song, Some(Song::Server(..))) {
            return Ok(song);
        }
        if let Some(song) = song {
            let mut found = phones.songs.found.lock().unwrap();
            if found.len() >= MANY {
                found.clear();
            }
            found.insert(key.to_string(), song.clone());
            return Ok(Some(song));
        }
    }
    Ok(None)
}

/// `GET /v1/audio/<key>`, whole or in part.
pub async fn audio<B>(phones: &Arc<Phones>, key: &str, request: &Request<B>) -> Response<Body> {
    if !good_key(key) {
        return plain(StatusCode::BAD_REQUEST, "the key is malformed");
    }
    let head = request.method() == Method::HEAD;
    let range = request.headers().get(header::RANGE).and_then(|value| value.to_str().ok()).map(str::to_string);
    match find(phones, key).await {
        Ok(Some(Song::File(path))) => match file(&path, range.as_deref(), head).await {
            Ok(answer) => answer,
            Err(_) => {
                // Moved or renamed since: the next request looks again.
                phones.songs.found.lock().unwrap().remove(key);
                plain(StatusCode::NOT_FOUND, "the song's file can't be opened")
            }
        },
        Ok(Some(Song::Server(..))) if phones.songs.down() => plain(StatusCode::BAD_GATEWAY, "Jellyfin can't be reached"),
        Ok(Some(Song::Server(login, id))) => server(login, id, range, head, phones.songs.down.clone()).await,
        Ok(None) => plain(StatusCode::UNSUPPORTED_MEDIA_TYPE, "this song can't be played from here"),
        Err(e) => plain(StatusCode::BAD_GATEWAY, &format!("{e:#}")),
    }
}

async fn file(path: &Path, range: Option<&str>, head: bool) -> std::io::Result<Response<Body>> {
    // Tells Windows to read ahead.
    const SEQUENTIAL: u32 = 0x0800_0000;
    let mut file = tokio::fs::File::from_std({
        let path = path.to_path_buf();
        tokio::task::spawn_blocking(move || std::fs::File::options().read(true).custom_flags(SEQUENTIAL).open(path)).await??
    });
    let len = file.metadata().await?.len();
    let part = match range.map(|range| parse_range(range, len)) {
        Some(Err(())) => {
            let mut answer = plain(StatusCode::RANGE_NOT_SATISFIABLE, "");
            set(&mut answer, header::CONTENT_RANGE, &format!("bytes */{len}"));
            return Ok(answer);
        }
        Some(Ok(part)) => part,
        None => None,
    };
    let (start, end) = part.unwrap_or((0, len));
    let body = if head || start == end {
        empty()
    } else {
        if start > 0 {
            file.seek(SeekFrom::Start(start)).await?;
        }
        file.set_max_buf_size(PIECE);
        let pieces = stream::unfold((file, end - start), |(mut file, left)| async move {
            if left == 0 {
                return None;
            }
            let mut piece = Vec::with_capacity(left.min(PIECE as u64) as usize);
            match (&mut file).take(left).read_buf(&mut piece).await {
                // Cut short: the phone must not take that for the end of the song.
                Ok(0) => Some((Err(Problem::from("the file ended early")), (file, 0))),
                Ok(read) => Some((Ok(Frame::data(Bytes::from(piece))), (file, left - read as u64))),
                Err(e) => Some((Err(Problem::from(e)), (file, 0))),
            }
        });
        StreamBody::new(pieces).boxed_unsync()
    };
    let mut answer = Response::new(body);
    set(&mut answer, header::CONTENT_TYPE, kind(path).unwrap_or("application/octet-stream"));
    set(&mut answer, header::ACCEPT_RANGES, "bytes");
    set(&mut answer, header::CONTENT_LENGTH, &(end - start).to_string());
    if part.is_some() {
        *answer.status_mut() = StatusCode::PARTIAL_CONTENT;
        set(&mut answer, header::CONTENT_RANGE, &format!("bytes {start}-{}/{len}", end - 1));
    }
    Ok(answer)
}

fn set(answer: &mut Response<Body>, name: header::HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        answer.headers_mut().insert(name, value);
    }
}

/// The first byte and the one after the last. None means the whole file: no range, or more than one.
fn parse_range(value: &str, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(spec) = value.trim().strip_prefix("bytes=").filter(|spec| !spec.contains(',')) else { return Ok(None) };
    let (first, last) = spec.split_once('-').ok_or(())?;
    let number = |text: &str| text.trim().parse::<u64>().map_err(|_| ());
    let (start, end) = match (first.trim(), last.trim()) {
        ("", last) => (len.saturating_sub(number(last)?), len),
        (first, "") => (number(first)?, len),
        (first, last) => (number(first)?, number(last)?.saturating_add(1).min(len)),
    };
    if start < end { Ok(Some((start, end))) } else { Err(()) }
}

/// None for what is no song, or one no phone can play.
fn kind(path: &Path) -> Option<&'static str> {
    let ext = path.extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
    Some(match ext.as_str() {
        "flac" => "audio/flac",
        "mp3" => "audio/mpeg",
        "m4a" | "m4b" | "mp4" | "alac" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "aif" | "aiff" => "audio/aiff",
        "webm" => "audio/webm",
        _ => return None,
    })
}

/// The song as the server has it. Its token goes in a header only, never to the phone and never into an address.
async fn server(login: Login, id: String, range: Option<String>, head: bool, down: Arc<Mutex<Option<Instant>>>) -> Response<Body> {
    static NET: OnceLock<ureq::Agent> = OnceLock::new();
    // A song may take minutes to go through, but each piece of it must come within one.
    let net = NET.get_or_init(|| ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(10)).timeout_read(Duration::from_secs(60)).build());
    let (said, hear) = tokio::sync::oneshot::channel();
    let (put, mut pieces) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, Problem>>(4);
    tokio::task::spawn_blocking(move || {
        let url = format!("{}/Audio/{}/stream?static=true", login.url.trim_end_matches('/'), lyricfiles::encode_segment(&id));
        let mut ask = net.request(if head { "HEAD" } else { "GET" }, &url).set("X-Emby-Token", &login.token);
        if let Some(range) = &range {
            ask = ask.set("Range", range);
        }
        let answer = match ask.call() {
            Ok(answer) | Err(ureq::Error::Status(_, answer)) => answer,
            Err(ureq::Error::Transport(_)) => {
                *down.lock().unwrap() = Some(Instant::now());
                return;
            }
        };
        let names = [header::CONTENT_TYPE, header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES];
        let heads: Vec<_> = names.into_iter().filter_map(|name| Some((name.clone(), answer.header(name.as_str())?.to_string()))).collect();
        if said.send((answer.status(), heads)).is_err() || head {
            return;
        }
        let mut from = answer.into_reader();
        loop {
            let mut piece = vec![0; 64 * 1024];
            let piece = match from.read(&mut piece) {
                Ok(0) => return,
                Ok(read) => {
                    piece.truncate(read);
                    Ok(Frame::data(Bytes::from(piece)))
                }
                Err(e) => Err(Problem::from(e)),
            };
            let last = piece.is_err();
            if put.blocking_send(piece).is_err() || last {
                return;
            }
        }
    });
    let Ok((status, heads)) = hear.await else {
        return plain(StatusCode::BAD_GATEWAY, "Jellyfin can't be reached");
    };
    let body = if head { empty() } else { StreamBody::new(stream::poll_fn(move |cx| pieces.poll_recv(cx))).boxed_unsync() };
    let mut answer = Response::new(body);
    *answer.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    for (name, value) in heads {
        set(&mut answer, name, &value);
    }
    answer
}

/// `GET /v1/lyrics/files/<key>?song=…`: the lyric files beside a song, and the one chosen for it in Lyrics+.
pub async fn lyrics(phones: &Arc<Phones>, key: &str, query: &str) -> Response<Body> {
    if !good_key(key) {
        return plain(StatusCode::BAD_REQUEST, "the key is malformed");
    }
    // What the phone asks once per connection, to learn whether there is this route at all.
    if key == "none" {
        return json_answer(&json!({ "files": [], "chosen": null }));
    }
    let files = async {
        let known = phones.library.known(false).await?;
        let mut key = key.to_string();
        if !lyricfiles::is_path(&key) {
            let id = key.clone();
            let here = tokio::task::spawn_blocking(move || backup::nightly_library().and_then(|library| twin(&library, &id))).await?;
            key = here.unwrap_or(key);
        }
        lyricfiles::files_for(&key, known.roots.clone(), known.login.clone()).await
    };
    let names = songs(query);
    let chosen = tokio::task::spawn_blocking(move || chosen(&store::data_dir("lyrics-plus").join("db.sqlite"), &names));
    match tokio::join!(files, chosen) {
        (Ok(files), chosen) => json_answer(&json!({ "files": files["files"], "chosen": chosen.ok().flatten() })),
        (Err(e), _) => {
            let mut answer = json_answer(&json!({ "error": format!("{e:#}") }));
            *answer.status_mut() = StatusCode::BAD_GATEWAY;
            answer
        }
    }
}

fn songs(query: &str) -> Vec<String> {
    let mut songs: Vec<String> = query.split('&').filter_map(|pair| pair.strip_prefix("song=")).map(decode).filter(|song| !song.is_empty()).collect();
    songs.truncate(8);
    songs
}

/// The first of these songs that has a file chosen for it. No answer is no error: most songs have none.
fn chosen(db: &Path, songs: &[String]) -> Option<Value> {
    if songs.is_empty() || !db.is_file() {
        return None;
    }
    let db = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    db.busy_timeout(Duration::from_secs(1)).ok()?;
    let mut ask = db.prepare("SELECT value FROM kv WHERE tbl = 'local' AND key = ?1").ok()?;
    songs.iter().find_map(|id| {
        let row: String = ask.query_row([id], |row| row.get(0)).optional().ok()??;
        let row: Value = serde_json::from_str(&row).ok()?;
        let text = row["text"].as_str().filter(|text| !text.is_empty())?;
        Some(json!({ "id": id, "name": row["name"].as_str().unwrap_or_default(), "text": text, "durationMs": row["durationMs"].as_i64() }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_is_cut_to_the_file() {
        assert_eq!(parse_range("bytes=0-1", 100), Ok(Some((0, 2))));
        assert_eq!(parse_range("bytes=10-", 100), Ok(Some((10, 100))));
        assert_eq!(parse_range("bytes=90-500", 100), Ok(Some((90, 100))));
        assert_eq!(parse_range("bytes=-30", 100), Ok(Some((70, 100))));
        assert_eq!(parse_range("bytes=-300", 100), Ok(Some((0, 100))));
        assert_eq!(parse_range("bytes=0-18446744073709551615", 100), Ok(Some((0, 100))));
        for wrong in ["bytes=100-", "bytes=5-2", "bytes=-0", "bytes=a-b", "bytes=7"] {
            assert_eq!(parse_range(wrong, 100), Err(()), "{wrong}");
        }
        assert_eq!(parse_range("bytes=0-", 0), Err(()));
        assert_eq!(parse_range("bytes=0-1,5-6", 100), Ok(None));
        assert_eq!(parse_range("lines=1-2", 100), Ok(None));
    }

    #[tokio::test]
    async fn a_file_comes_whole_in_part_or_as_its_head() {
        let path = std::env::temp_dir().join(format!("kyopuz-song-{}.FLAC", crate::util::random_token()));
        let song: Vec<u8> = (0..PIECE * 2 + 77).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &song).unwrap();
        let get = async |range: Option<&str>, head: bool| {
            let (parts, body) = file(&path, range, head).await.unwrap().into_parts();
            (parts, body.collect().await.unwrap().to_bytes())
        };
        let (whole, bytes) = get(None, false).await;
        assert_eq!((whole.status, bytes.as_ref()), (StatusCode::OK, song.as_slice()));
        assert_eq!(whole.headers["content-type"], "audio/flac");
        assert_eq!(whole.headers["content-length"], song.len().to_string());
        let from = PIECE - 5;
        let (part, bytes) = get(Some(&format!("bytes={from}-{}", from + PIECE)), false).await;
        assert_eq!((part.status, bytes.as_ref()), (StatusCode::PARTIAL_CONTENT, &song[from..=from + PIECE]));
        assert_eq!(part.headers["content-range"], format!("bytes {from}-{}/{}", from + PIECE, song.len()));
        let (head, bytes) = get(Some("bytes=0-0"), true).await;
        assert_eq!((head.status, bytes.len()), (StatusCode::PARTIAL_CONTENT, 0));
        assert_eq!(head.headers["content-length"], "1");
        assert_eq!(get(Some("bytes=999999999-"), false).await.0.status, StatusCode::RANGE_NOT_SATISFIABLE);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_server_s_song_is_found_among_the_files_only_when_it_is_the_same() {
        let path = std::env::temp_dir().join(format!("kyopuz-twin-{}.sqlite", crate::util::random_token()));
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            r"CREATE TABLE tracks(source TEXT, track_key TEXT, title TEXT, artist TEXT, album TEXT, duration INTEGER);
              INSERT INTO tracks VALUES
                ('local', 'C:\a.flac', 'A', 'X, Y', 'One', 200), ('srv', 'a', 'A', 'X; Y', 'One', 201),
                ('srv', 'live', 'A', 'X, Y', 'One', 260), ('srv', 'else', 'A', 'X, Y', 'Two', 200),
                ('local', 'C:\i1.flac', 'Intro', 'P', 'Mix', 30), ('local', 'C:\i2.flac', 'Intro', 'Q', 'Mix', 30),
                ('srv', 'q', 'Intro', 'Q', 'Mix', 30), ('srv', 'r', 'Intro', 'R', 'Mix', 30), ('srv', 'bare', '', '', '', 0);",
        )
        .unwrap();
        drop(db);
        let of = |id: &str| twin(&path, id);
        assert_eq!(of("a").as_deref(), Some(r"C:\a.flac"));
        assert_eq!(of("q").as_deref(), Some(r"C:\i2.flac"));
        for none in ["live", "else", "r", "bare", "nobody", r"C:\a.flac"] {
            assert_eq!(of(none), None, "{none}");
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn the_chosen_lyrics_are_the_first_that_exist() {
        let path = std::env::temp_dir().join(format!("kyopuz-chosen-{}.sqlite", crate::util::random_token()));
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            r#"CREATE TABLE kv(tbl TEXT, key TEXT, value TEXT);
               INSERT INTO kv VALUES ('local', 'b|x|2', '{"name":"b.lrc","text":"[00:01]hi","durationMs":8000}'), ('sync', 'a|x|1', '{"text":"no"}');"#,
        )
        .unwrap();
        drop(db);
        let asked = songs("song=a%7Cx%7C1&x=1&song=b%7Cx%7C2&song=");
        assert_eq!(asked, ["a|x|1", "b|x|2"]);
        assert_eq!(chosen(&path, &asked).unwrap(), json!({"id": "b|x|2", "name": "b.lrc", "text": "[00:01]hi", "durationMs": 8000}));
        assert_eq!(chosen(&path, &songs("song=c")), None);
        std::fs::remove_file(path).unwrap();
    }
}
