//! Lyric files lying beside a song, for the `library.lyricFiles` host method.
//!
//! A plugin supplies the track key, so the key is untrusted. The order matters:
//! [`under_roots`] decides **before any file-system access** whether the key is
//! lexically under one of Kopuz's library folders; only then is anything opened.
//! Without that order a key such as `\\evil\share\x` would make Windows contact
//! `evil` while canonicalizing it. After that, [`confine`] canonicalizes both the
//! song's folder and every lyric file found, so a symlink cannot escape a root.
//!
//! A **Jellyfin** key has no local path of its own, so [`files_for`] asks the
//! server (with the login saved for that) for the item's file path and for
//! the server's library folders, then reads beside that path exactly as it does
//! for a local song. The path is cached per item for the session; file contents
//! never are. No login, no answer.
//!
//! In the song's own folder the file must share the song's stem (ASCII
//! case-insensitive) and be `ttml`, `elrc` or `lrc`, in that order. Kopuz itself
//! (1.0.1, `daemon/server/src/lyrics/local.rs`) also reads `<song>.mp3.lrc` and
//! only knows `lrc`; those appended names are answered too, after the
//! same-stem files of the same extension. Kopuz looks nowhere else on disk.
//!
//! `name` is the bare file name, `ext` lower case without the dot, and `text` is
//! UTF-8 (BOM stripped), UTF-16 by BOM, or lossy UTF-8. Files over 1 MiB are
//! skipped, and the file work runs on the blocking pool.

use std::{
    collections::HashMap,
    path::{Path as FsPath, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};

use anyhow::Context as _;
use serde_json::{Value, json};

use crate::jellyfin::Login;

/// The most one lyric file may be; anything larger is skipped.
const MAX_BYTES: u64 = 1024 * 1024;
/// The accepted extensions, in the order they are answered.
const EXTS: [&str; 3] = ["ttml", "elrc", "lrc"];

/// Handle `library.lyricFiles`. `roots` are Kopuz's library folders: empty when
/// the session has no library (the playground and other simulated targets).
pub async fn call(key: &str, roots: Vec<PathBuf>) -> anyhow::Result<Value> {
    if !is_candidate(key, &roots) {
        return Ok(empty());
    }
    let key = key.to_string();
    let files = tokio::task::spawn_blocking(move || collect(&key, &roots))
        .await
        .context("library.lyricFiles: the file read panicked")?;
    Ok(json!({ "files": files }))
}

/// The answer for one key, a local key reads beside the file (under Kopuz's folders), a Jellyfin key asks
/// the server where its file is and reads beside that.
pub async fn files_for(
    key: &str,
    roots: Vec<PathBuf>,
    jellyfin: Option<Login>,
) -> anyhow::Result<Value> {
    if is_path(key) {
        return call(key, roots).await;
    }
    match jellyfin {
        Some(login) => Ok(json!({ "files": jellyfin_files(&login, key).await })),
        None => Ok(empty()),
    }
}

/// Lyric files beside one Jellyfin item, through the server's API. Empty when
/// the item has no readable path, is outside the server's folders, or no file
/// matches. Nothing is written and the token stays in a header.
pub async fn jellyfin_files(login: &Login, item_id: &str) -> Vec<Value> {
    let login = login.clone();
    let item_id = item_id.to_string();
    tokio::task::spawn_blocking(move || jellyfin_blocking(&login, &item_id))
        .await
        .unwrap_or_default()
}

fn jellyfin_blocking(login: &Login, item_id: &str) -> Vec<Value> {
    let Some(song) = item_path(login, item_id) else {
        return Vec::new();
    };
    let song = song.to_string_lossy().into_owned();
    let mut roots = library_folders(login);
    if roots.is_empty() {
        // The folders could not be read: the song's own folder is the only root,
        // which still allows just the files beside it.
        if let Some(parent) = FsPath::new(&song).parent() {
            roots = vec![parent.to_path_buf()];
        }
    }
    if !is_candidate(&song, &roots) {
        return Vec::new();
    }
    collect(&song, &roots)
}

/// The song's own file, if it lies in one of these folders.
pub fn song_under(key: &str, roots: &[PathBuf]) -> Option<PathBuf> {
    if !is_candidate(key, roots) {
        return None;
    }
    confine(FsPath::new(key), roots).filter(|song| song.is_file())
}

/// The file of a Jellyfin song, if the server keeps it on this PC.
pub fn song_of(login: &Login, item_id: &str) -> Option<PathBuf> {
    song_under(&item_path(login, item_id)?.to_string_lossy(), &library_folders(login))
}

fn empty() -> Value {
    json!({ "files": [] })
}

/// The whole check before the first file-system access: a local key, lexically
/// under a root.
fn is_candidate(key: &str, roots: &[PathBuf]) -> bool {
    is_path(key) && under_roots(key, roots)
}

/// Whether `key` lies under a root, decided from the text alone.
///
/// The comparison is component by component, ASCII case-insensitive, with `/`
/// and `\` equal. A `.` or `..` component refuses the key outright, so nothing
/// can climb out, and `C:\Music2` never passes for a root of `C:\Music`. This
/// function touches no file system on purpose: it runs before canonicalization.
pub fn under_roots(key: &str, roots: &[PathBuf]) -> bool {
    let Some(parts) = components(key) else {
        return false;
    };
    roots.iter().any(|root| {
        let Some(root_parts) = components(&root.to_string_lossy()) else {
            return false;
        };
        // Empty components are dropped above, so `\\C:\Music` (a host) must not read as `C:\Music`.
        is_unc(key) == is_unc(&root.to_string_lossy())
            && parts.len() >= root_parts.len()
            && parts
                .iter()
                .zip(&root_parts)
                .all(|(a, b)| a.eq_ignore_ascii_case(b))
    })
}

fn is_unc(path: &str) -> bool {
    path.starts_with(['/', '\\']) && path[1..].starts_with(['/', '\\'])
}

/// The path's components as text, or `None` when it carries `.` or `..`.
fn components(path: &str) -> Option<Vec<String>> {
    let parts: Vec<String> = path
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect();
    if parts.is_empty() || parts.iter().any(|part| part == "." || part == "..") {
        return None;
    }
    Some(parts)
}

/// The lyric files beside `key`, in answer order. Blocking; the caller must
/// have passed [`is_candidate`].
fn collect(key: &str, roots: &[PathBuf]) -> Vec<Value> {
    let song = FsPath::new(key);
    let (Some(folder), Some(stem), Some(song_name)) =
        (song.parent(), song.file_stem(), song.file_name())
    else {
        return Vec::new();
    };
    // The folder must be a real, canonical directory inside a root; a symlinked
    // folder pointing elsewhere is refused here.
    let Some(folder) = confine(folder, roots) else {
        return Vec::new();
    };
    let stem = stem.to_string_lossy();
    let appended = song_name.to_string_lossy().to_ascii_lowercase();
    let Ok(entries) = std::fs::read_dir(&folder) else {
        return Vec::new();
    };

    // (order, extension rank, file name, path): the order puts the extension
    // first, then the same-stem form before Kopuz's appended one.
    let mut found: Vec<(usize, usize, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let path = entry.path();
            let rank = EXTS
                .iter()
                .position(|ext| {
                    path.extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case(ext))
                })?;
            let same_stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case(&stem));
            let is_appended = name.to_ascii_lowercase() == format!("{appended}.{}", EXTS[rank]);
            (same_stem || is_appended)
                .then_some((rank * 2 + usize::from(!same_stem), rank, name, path))
        })
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));

    found
        .into_iter()
        .filter_map(|(_, rank, name, path)| {
            // Every file must still be inside a root once canonicalized, so a
            // symlinked lyric file cannot lead out.
            let real = confine(&path, roots)?;
            let meta = std::fs::metadata(&real).ok()?;
            if !meta.is_file() || meta.len() > MAX_BYTES {
                return None;
            }
            let bytes = std::fs::read(&real).ok()?;
            Some(json!({
                "name": name,
                "ext": EXTS[rank],
                "text": decode(&bytes),
            }))
        })
        .collect()
}

/// UTF-8 with a stripped BOM, UTF-16 LE/BE by BOM, otherwise lossy UTF-8.
fn decode(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return utf16(rest, true);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return utf16(rest, false);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

fn utf16(bytes: &[u8], little_endian: bool) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect();
    String::from_utf16_lossy(&units)
        .trim_start_matches('\u{feff}')
        .to_string()
}

/// The item's file path on this PC, cached per server and item id: a path
/// rarely moves, while the lyric files beside it are always re-read.
fn item_path(login: &Login, item_id: &str) -> Option<PathBuf> {
    let key = format!("{}\n{item_id}", login.url);
    if let Some(path) = item_paths().lock().unwrap().get(&key).cloned() {
        return Some(path);
    }
    let item = encode_segment(item_id);
    let user = encode_segment(&login.user_id);
    // Jellyfin 12 reads an item through `/Items` with a userId; 10.x had the
    // user-scoped route. Either answer carries the path when the token may see it.
    let view = get_json(
        login,
        &format!("/Items/{item}?userId={user}&Fields=Path,MediaSources"),
    )
    .or_else(|| {
        get_json(
            login,
            &format!("/Users/{user}/Items/{item}?Fields=Path,MediaSources"),
        )
    })?;
    let path = path_of(&view)?;
    item_paths().lock().unwrap().insert(key, path.clone());
    Some(path)
}

/// `Path`, or the first media source's path (some servers answer only that).
fn path_of(view: &Value) -> Option<PathBuf> {
    let direct = view.get("Path").and_then(Value::as_str);
    let source = view
        .get("MediaSources")
        .and_then(Value::as_array)
        .and_then(|sources| sources.first())
        .and_then(|source| source.get("Path"))
        .and_then(Value::as_str);
    direct
        .or(source)
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
}

/// The server's library folders. `/Library/VirtualFolders` needs an admin token;
/// `/Library/MediaFolders` is the ordinary user's view. Only a non-empty answer
/// is cached, so a transient refusal is asked again next time.
fn library_folders(login: &Login) -> Vec<PathBuf> {
    let key = format!("{}\n{}", login.url, login.user_id);
    if let Some(folders) = server_folders().lock().unwrap().get(&key).cloned() {
        return folders;
    }
    let mut folders: Vec<PathBuf> = Vec::new();
    if let Some(view) = get_json(login, "/Library/VirtualFolders") {
        for folder in view.as_array().cloned().unwrap_or_default() {
            for location in folder
                .get("Locations")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
            {
                if let Some(path) = location.as_str() {
                    push_unique(&mut folders, path);
                }
            }
        }
    }
    if folders.is_empty()
        && let Some(view) = get_json(login, "/Library/MediaFolders")
    {
        for item in view
            .get("Items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            if let Some(path) = item.get("Path").and_then(Value::as_str) {
                push_unique(&mut folders, path);
            }
        }
    }
    if !folders.is_empty() {
        server_folders()
            .lock()
            .unwrap()
            .insert(key, folders.clone());
    }
    folders
}

fn push_unique(folders: &mut Vec<PathBuf>, path: &str) {
    let path = PathBuf::from(path);
    if !folders.contains(&path) {
        folders.push(path);
    }
}

fn http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .build()
    })
}

/// One read-only GET with the token in a header. Any refusal or
/// transport error is simply `None`: a song without a readable path has no
/// sidecar files, which is not an error.
fn get_json(login: &Login, path_and_query: &str) -> Option<Value> {
    let url = format!("{}{}", login.url.trim_end_matches('/'), path_and_query);
    let text = http_agent()
        .get(&url)
        .set("X-Emby-Token", &login.token)
        .set("Accept", "application/json")
        .call()
        .ok()?
        .into_string()
        .ok()?;
    serde_json::from_str(&text).ok()
}

fn item_paths() -> &'static Mutex<HashMap<String, PathBuf>> {
    static CACHE: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn server_folders() -> &'static Mutex<HashMap<String, Vec<PathBuf>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Vec<PathBuf>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A song's key in Kopuz is its path when it is a file here, and the server's id for it otherwise.
pub fn is_path(key: &str) -> bool {
    let b = key.as_bytes();
    let drive = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/');
    drive || key.starts_with(r"\\")
}

/// Library roots from `GetConfig`'s `config.folderSources[].directories`.
pub fn roots_from_config(view: &Value) -> Vec<PathBuf> {
    let Some(config) = view.get("config") else {
        return Vec::new();
    };
    let Some(sources) =
        config.get("folderSources").or_else(|| config.get("folder_sources")).and_then(Value::as_array)
    else {
        return Vec::new();
    };
    sources
        .iter()
        .flat_map(|source| {
            source
                .get("directories")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default()
        })
        .filter_map(Value::as_str)
        .map(PathBuf::from)
        .collect()
}
/// Canonical path under one of the roots, compared component-wise so a sibling
/// like `C:\Music2` never passes for a root of `C:\Music`.
fn confine(path: &FsPath, roots: &[PathBuf]) -> Option<PathBuf> {
    let real = path.canonicalize().ok()?;
    roots
        .iter()
        .any(|root| {
            root.canonicalize()
                .map(|root| real.starts_with(&root))
                .unwrap_or(false)
        })
        .then_some(real)
}
/// Percent-encode one path segment (item ids are usually bare hex).
pub fn encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kyopuz-{tag}-{}", crate::util::random_token()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn widened(text: &str, little_endian: bool) -> Vec<u8> {
        let mut out = Vec::from(if little_endian {
            [0xFF, 0xFE]
        } else {
            [0xFE, 0xFF]
        });
        for unit in text.encode_utf16() {
            out.extend_from_slice(&if little_endian {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        out
    }

    #[test]
    fn finds_lyrics_beside_the_song_in_order_and_decodes_them() {
        let dir = temp("lyricfiles");
        let root = dir.join("Music");
        let folder = root.join("Artist");
        std::fs::create_dir_all(&folder).unwrap();
        let song = folder.join("Song.mp3");
        std::fs::write(&song, b"audio").unwrap();
        std::fs::write(folder.join("Song.ttml"), b"\xEF\xBB\xBFSynced").unwrap();
        std::fs::write(folder.join("Song.ELRC"), widened("Timed", true)).unwrap();
        std::fs::write(folder.join("Song.lrc"), widened("Plain", false)).unwrap();
        // Kopuz's own appended form comes after the same-stem files.
        std::fs::write(folder.join("Song.mp3.lrc"), b"Appended").unwrap();
        // Another extension is never opened.
        std::fs::write(folder.join("Song.txt"), b"no").unwrap();

        let files = collect(&song.to_string_lossy(), std::slice::from_ref(&root));
        let names: Vec<&str> = files.iter().map(|f| f["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            ["Song.ttml", "Song.ELRC", "Song.lrc", "Song.mp3.lrc"],
            "extension order, then the same-stem file before the appended one"
        );
        let exts: Vec<&str> = files.iter().map(|f| f["ext"].as_str().unwrap()).collect();
        assert_eq!(exts, ["ttml", "elrc", "lrc", "lrc"], "lower case, no dot");
        let texts: Vec<&str> = files.iter().map(|f| f["text"].as_str().unwrap()).collect();
        assert_eq!(
            texts,
            ["Synced", "Timed", "Plain", "Appended"],
            "UTF-8 BOM stripped, UTF-16 LE and BE by BOM"
        );
        assert!(
            files.iter().all(|f| !f["name"].as_str().unwrap().contains('\\')),
            "a name is never a path"
        );

        // Over 1 MiB is skipped, the small file beside it still answers.
        let big = folder.join("Big.flac");
        std::fs::write(&big, b"audio").unwrap();
        std::fs::write(folder.join("Big.ttml"), vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        std::fs::write(folder.join("Big.lrc"), b"small").unwrap();
        let files = collect(&big.to_string_lossy(), std::slice::from_ref(&root));
        assert_eq!(files.len(), 1, "the oversized ttml is skipped");
        assert_eq!(files[0]["name"], "Big.lrc");

        // Bytes that are not UTF-8 still answer, lossily.
        let other = folder.join("Other.flac");
        std::fs::write(&other, b"audio").unwrap();
        std::fs::write(folder.join("Other.lrc"), b"a\xFFb").unwrap();
        let files = collect(&other.to_string_lossy(), &[root]);
        assert_eq!(files[0]["text"], "a\u{fffd}b", "lossy UTF-8");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_key_check_is_lexical_and_stays_under_a_root() {
        // These roots and keys need not exist: the check reads no file system.
        let roots = vec![
            PathBuf::from(r"C:\Music"),
            PathBuf::from(r"\\nas\audio"),
        ];
        assert!(under_roots(r"C:\Music\Artist\01.mp3", &roots));
        assert!(
            under_roots("c:/MUSIC/Artist/01.mp3", &roots),
            "`/` and `\\` are equal and the comparison is ASCII case-insensitive"
        );
        assert!(
            under_roots(r"\\NAS\Audio\a\b.flac", &roots),
            "a UNC root works too"
        );
        assert!(
            !under_roots(r"C:\Music2\01.mp3", &roots),
            "a sibling whose name starts with the root's is outside"
        );
        assert!(
            !under_roots(r"C:\Music\..\Secret\01.mp3", &roots),
            "`..` is refused"
        );
        assert!(!under_roots(r"C:\Music\.\01.mp3", &roots), "`.` is refused");
        assert!(
            !under_roots(r"\\evil\share\x.mp3", &roots),
            "another host is outside"
        );
        assert!(!under_roots(r"\\C:\Music\01.mp3", &roots), "a host named like a drive");
        assert!(!under_roots(r"D:\Music\01.mp3", &roots), "another drive");
        assert!(!under_roots(r"C:\Musi\01.mp3", &roots), "a prefix is not a root");
        assert!(
            !under_roots(r"C:\Music\01.mp3", &[]),
            "no library roots, no answer"
        );
    }

    #[test]
    fn a_hidden_system_lyric_file_is_still_found() {
        let dir = temp("lyrics-hidden");
        let root = dir.join("Music");
        std::fs::create_dir_all(&root).unwrap();
        let song = root.join("Hidden.mp3");
        std::fs::write(&song, b"audio").unwrap();
        let lrc = root.join("Hidden.lrc");
        std::fs::write(&lrc, b"[00:01.00]hidden").unwrap();
        let status = std::process::Command::new("attrib")
            .args(["+h", "+s"])
            .arg(&lrc)
            .status()
            .expect("attrib runs");
        assert!(status.success());

        // The attributes are really set, or the test proves nothing.
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt as _;
            let attributes = std::fs::metadata(&lrc).unwrap().file_attributes();
            assert_eq!(attributes & 0x2, 0x2, "the file is hidden");
            assert_eq!(attributes & 0x4, 0x4, "the file is a system file");
        }

        let files = collect(&song.to_string_lossy(), std::slice::from_ref(&root));
        assert_eq!(files.len(), 1, "a hidden file is listed like any other");
        assert_eq!(files[0]["name"], "Hidden.lrc");
        assert_eq!(files[0]["text"], "[00:01.00]hidden");

        let _ = std::fs::remove_dir_all(dir);
    }

    /// A stub Jellyfin: answers each request from `routes` (path without query,
    /// status, body) until every route was served, then stops.
    fn stub(routes: Vec<(&'static str, u16, String)>) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read as _, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind the stub");
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let mut served = 0;
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while served < routes.len() && std::time::Instant::now() < deadline {
                let (mut socket, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(_) => {
                        std::thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                };
                // On Windows an accepted socket inherits the listener's
                // nonblocking mode; make it blocking again before reading.
                socket.set_nonblocking(false).unwrap();
                let _ = socket.set_read_timeout(Some(Duration::from_secs(2)));
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    match socket.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => request.extend_from_slice(&buf[..read]),
                    }
                }
                let head = String::from_utf8_lossy(&request).into_owned();
                let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let path = target.split('?').next().unwrap_or("/");
                let (status, body) = routes
                    .iter()
                    .find(|(route, _, _)| *route == path)
                    .map(|(_, status, body)| (*status, body.clone()))
                    .unwrap_or((404, "{}".to_string()));
                let response = format!(                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).ok();
                socket.flush().ok();
                served += 1;
            }
        });
        (base, handle)
    }

    #[tokio::test]
    async fn jellyfin_items_get_the_lyrics_beside_their_files() {
        let dir = temp("lyrics-jellyfin");
        let music = dir.join("Music");
        let artist = music.join("Artist");
        std::fs::create_dir_all(&artist).unwrap();
        let song = artist.join("Song.mp3");
        std::fs::write(&song, b"audio").unwrap();
        std::fs::write(artist.join("Song.lrc"), b"[00:01.00]jellyfin").unwrap();
        // A second item outside the server's library folders.
        let other = dir.join("Other");
        std::fs::create_dir_all(&other).unwrap();
        let secret = other.join("Secret.mp3");
        std::fs::write(&secret, b"audio").unwrap();
        std::fs::write(other.join("Secret.lrc"), b"[00:01.00]outside").unwrap();

        let (base, server) = stub(vec![
            ("/Items/item-1", 200, json!({"Path": song.to_string_lossy()}).to_string()),
            ("/Items/item-2", 200, json!({"Path": secret.to_string_lossy()}).to_string()),
            (
                "/Library/VirtualFolders",
                200,
                json!([{"Name": "Music", "Locations": [music.to_string_lossy()]}]).to_string(),
            ),
        ]);
        let login = Login {
            url: base,
            user_id: "u1".into(),
            token: "test-token".into(),
        };
        let files = files_for("item-1", Vec::new(), Some(login.clone()))
            .await
            .unwrap();
        let files = files["files"].as_array().cloned().unwrap_or_default();
        assert_eq!(files.len(), 1, "the sidecar beside the server's path answers");
        assert_eq!(files[0]["name"], "Song.lrc");
        assert_eq!(files[0]["text"], "[00:01.00]jellyfin");
        // Same server, path outside its folders: nothing, although a file sits
        // beside it on disk.
        let answer = files_for("item-2", Vec::new(), Some(login)).await.unwrap();
        assert_eq!(answer["files"], json!([]));
        server.join().expect("the stub finished");

        // Folders refused: the song's own folder is the only root, which still
        // finds the file right beside it.
        let solo = dir.join("Solo");
        std::fs::create_dir_all(&solo).unwrap();
        let lone = solo.join("Lone.flac");
        std::fs::write(&lone, b"audio").unwrap();
        std::fs::write(solo.join("Lone.lrc"), b"lone").unwrap();
        let (base, server) = stub(vec![
            ("/Items/item-3", 200, json!({"Path": lone.to_string_lossy()}).to_string()),
            ("/Library/VirtualFolders", 403, "{}".to_string()),
            ("/Library/MediaFolders", 403, "{}".to_string()),
        ]);
        let login = Login {
            url: base,
            user_id: "u2".into(),
            token: "test-token".into(),
        };
        let files = files_for("item-3", Vec::new(), Some(login)).await.unwrap();
        let files = files["files"].as_array().cloned().unwrap_or_default();
        assert_eq!(files.len(), 1, "the fallback root is the song's folder");
        assert_eq!(files[0]["name"], "Lone.lrc");
        server.join().expect("the stub finished");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn http_agent_is_reused() {
        assert!(std::ptr::eq(http_agent(), http_agent()));
    }
}
