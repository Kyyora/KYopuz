//! One list of favorites for the songs on this PC and the same songs on a Jellyfin server.
//!
//! The app runs `KYopuz.exe hearts` now and then: at its start, after another source was chosen and after a
//! heart changed. A song is the same on both sides when Jellyfin names the very file Kopuz plays, never by title.
//!
//! What both sides agreed on last time is kept (`data\hearts`, one file for each library on this PC). With it a missing heart can be read:
//! a song that was agreed on and has lost its heart on one side was taken out there, and loses it on the other
//! side too. Anything else that only one side has is new, and is added to the other.
//!
//! Kopuz changes favorites only for the source it plays from. Jellyfin can also be told directly, so its side is
//! always up to date; this PC's side waits until its library is chosen again.
//!
//! Nothing is taken out on a doubt: not when the song itself is gone (a file moved, a disk not plugged in, an item
//! Jellyfin dropped), and not when many hearts vanish at once. Both lists are saved before the first change.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    time::Duration,
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{grpc, jellyfin, jellyfin::Login, lyrics, store, util, win};

/// Kopuz's name for libraries of folders on this PC; there can be more than one.
const FOLDERS: &str = "folders";
const PAGE: usize = 2000;

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct State {
    /// The server and user the rest is about; with another one everything starts anew.
    who: String,
    /// Songs with a heart on both sides: the file, as [`norm`] writes it, and Jellyfin's id for it.
    agreed: BTreeMap<String, String>,
    /// The hearts of this PC's library when it was last the chosen source, by Kopuz's keys. None: never seen.
    local: Option<Vec<String>>,
    /// Songs only one side has, so that they are not looked for on every run, and the day that was found.
    alone: BTreeSet<String>,
    day: u64,
    /// Jellyfin was told something Kopuz has not read from it yet.
    behind: bool,
}

/// One path however it is written.
pub fn norm(path: &str) -> String {
    path.replace('/', "\\").to_lowercase()
}

/// What is to be done, by [`norm`]ed path.
#[derive(Debug, Default, PartialEq)]
struct Plan {
    add_server: BTreeSet<String>,
    add_local: BTreeSet<String>,
    /// Hearts that seem to have been taken out on the other side; checked once more before they go.
    drop_server: BTreeSet<String>,
    drop_local: BTreeSet<String>,
    agreed: BTreeSet<String>,
    /// So many hearts were missing from one side that it is taken for an accident.
    held: bool,
}

/// `agreed` is what both sides had last time.
fn plan(agreed: &BTreeSet<String>, local: &BTreeSet<String>, server: &BTreeSet<String>) -> Plan {
    let mut plan = Plan::default();
    for song in agreed.iter().chain(local).chain(server) {
        match (local.contains(song), server.contains(song), agreed.contains(song)) {
            (true, true, _) => plan.agreed.insert(song.clone()),
            (true, false, false) => plan.add_server.insert(song.clone()),
            (false, true, false) => plan.add_local.insert(song.clone()),
            (true, false, true) => plan.drop_local.insert(song.clone()),
            (false, true, true) => plan.drop_server.insert(song.clone()),
            (false, false, _) => false,
        };
    }
    // An emptied or half-read list would empty the other one too: then the hearts come back instead.
    let accident = |gone: usize| gone > 5 && gone * 3 > agreed.len();
    if accident(plan.drop_local.len()) {
        plan.add_server.append(&mut plan.drop_local);
        plan.held = true;
    }
    if accident(plan.drop_server.len()) {
        plan.add_local.append(&mut plan.drop_server);
        plan.held = true;
    }
    plan
}

// ---- Jellyfin ---------------------------------------------------------------

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(5)).timeout(Duration::from_secs(60)).build()
}

struct Server {
    login: Login,
    net: ureq::Agent,
}

impl Server {
    fn ask(&self, method: &str, path: &str) -> std::result::Result<ureq::Response, Box<ureq::Error>> {
        self.net
            .request(method, &format!("{}{path}", self.login.url.trim_end_matches('/')))
            .set("X-Emby-Token", &self.login.token)
            .set("Accept", "application/json")
            .call()
            .map_err(Box::new)
    }

    /// Songs by file: all of them, or those with a heart. An error is never an empty list.
    fn songs(&self, hearts: bool) -> Result<BTreeMap<String, String>> {
        let mut songs = BTreeMap::new();
        let mut at = 0;
        loop {
            let path = format!(
                "/Items?userId={}&Recursive=true&IncludeItemTypes=Audio&Fields=Path&EnableImages=false&SortBy=SortName&StartIndex={at}&Limit={PAGE}{}",
                self.login.user_id,
                if hearts { "&Filters=IsFavorite" } else { "" }
            );
            let page: Value = self.ask("GET", &path).context("Jellyfin did not answer")?.into_json()?;
            let items = page["Items"].as_array().context("Jellyfin answered something else")?;
            for item in items {
                if let (Some(id), Some(path)) = (item["Id"].as_str(), item["Path"].as_str()) {
                    songs.insert(norm(path), id.to_string());
                }
            }
            at += items.len();
            if items.is_empty() || at as u64 >= page["TotalRecordCount"].as_u64().unwrap_or(0) {
                return Ok(songs);
            }
        }
    }

    /// Whether the song is still there and has no heart. A song that is gone was not taken out by anybody.
    fn taken_out(&self, id: &str) -> Result<bool> {
        match self.ask("GET", &format!("/Items/{id}?userId={}", self.login.user_id)) {
            Ok(answer) => Ok(answer.into_json::<Value>()?["UserData"]["IsFavorite"] == false),
            Err(e) => match *e {
                ureq::Error::Status(400 | 404, _) => Ok(false),
                e => Err(e).context("Jellyfin did not answer"),
            },
        }
    }

    fn set(&self, id: &str, heart: bool) -> Result<()> {
        let method = if heart { "POST" } else { "DELETE" };
        self.ask(method, &format!("/Users/{}/FavoriteItems/{id}", self.login.user_id))
            .context("Jellyfin did not take the favorite")?;
        Ok(())
    }
}

// ---- one run ----------------------------------------------------------------

/// Kopuz as this needs it, so that a test can stand in for it.
trait Player {
    async fn call(&self, name: &str, request: Value) -> Result<Value>;
}

impl Player for grpc::Client {
    async fn call(&self, name: &str, request: Value) -> Result<Value> {
        grpc::Client::call(self, name, &request).await
    }
}

pub struct Opts {
    pub pid: u32,
    pub socket: String,
    /// Only say what would be done.
    pub look: bool,
}

/// `hearts`: one line of JSON for the app.
pub async fn hearts(opts: Opts) -> Result<i32> {
    let app = win::exe_path(opts.pid).with_context(|| format!("no process {}", opts.pid))?;
    let pipe = grpc::resolve_pipe(Some(&opts.socket))?;
    let api = grpc::Client::connect(&pipe, &lyrics::allowed_pids(opts.pid, Path::new(&app))).await?;
    let sources = api.call("GetSources", &json!({})).await?;
    let said = match jellyfin::login_for(&sources) {
        None => json!({ "state": "no-login" }),
        Some(login) => match all(&api, &sources, login, &store::data_dir("hearts"), opts.look).await {
            Ok(said) => said,
            Err(e) => {
                store::append_log("kyopuz", "warn", &format!("favorites: {e:#}"));
                json!({ "state": "failed", "why": format!("{e:#}") })
            }
        },
    };
    println!("{said}");
    Ok(0)
}

/// The file, as [`norm`] writes it, and Jellyfin's id of every song that is a favorite on both sides.
pub fn same(dir: &Path) -> Vec<(String, String)> {
    let files = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_file());
    files.filter_map(|p| serde_json::from_slice::<State>(&std::fs::read(p).ok()?).ok()).flat_map(|state| state.agreed).collect()
}

fn file_of(dir: &Path, library: &str) -> std::path::PathBuf {
    let name: String = library.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
    dir.join(format!("{name}.json"))
}

/// The library that is chosen now; while Jellyfin is, every one that was chosen before, for the server's side of it.
async fn all(api: &impl Player, sources: &Value, login: Login, dir: &Path, look: bool) -> Result<Value> {
    let ours = sources["sources"].as_array().map(Vec::as_slice).unwrap_or_default().iter().filter(|s| s["service"]["id"] == FOLDERS);
    let mut said = json!({ "state": "waiting" });
    let here = ours.clone().find(|s| s["active"] == true).and_then(|s| s["id"].as_str());
    if let Some(id) = here {
        return run(api, sources, login, dir, id, true, look).await;
    }
    for id in ours.filter_map(|s| s["id"].as_str()).filter(|id| file_of(dir, id).is_file()) {
        let one = run(api, sources, login.clone(), dir, id, false, look).await?;
        if said["state"] == "waiting" {
            said = one;
            continue;
        }
        for (name, value) in one.as_object().into_iter().flatten() {
            match (said[name].as_u64(), value.as_u64()) {
                (Some(a), Some(b)) => said[name] = json!(a + b),
                _ if *value == true => said[name] = json!(true),
                _ => {}
            }
        }
    }
    Ok(said)
}

async fn run(api: &impl Player, sources: &Value, login: Login, dir: &Path, library_id: &str, here: bool, look: bool) -> Result<Value> {
    let file = file_of(dir, library_id);
    let who = format!("{} {}", login.url.trim_end_matches('/').to_lowercase(), login.user_id);
    let mut state: State = match std::fs::read(&file) {
        // A file that can't be read is no reason to forget what was agreed on: then nothing is done.
        Ok(bytes) => serde_json::from_slice(&bytes).with_context(|| format!("read {}", file.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
        Err(e) => return Err(e).with_context(|| format!("read {}", file.display())),
    };
    let first = state.who != who;
    if first {
        state = State { who, ..State::default() };
    }
    let there = jellyfin::active_is(sources, &login);

    if here {
        let list = api.call("GetFavorites", json!({})).await?;
        let refs = list["refs"].as_array().map(Vec::as_slice).unwrap_or_default();
        state.local = Some(refs.iter().filter_map(Value::as_str).map(str::to_string).collect());
    }
    let Some(local_keys) = state.local.clone() else {
        return Ok(json!({ "state": "waiting" }));
    };
    let server = Server { login, net: agent() };
    let loved = tokio::task::block_in_place(|| server.songs(true))?;

    let keys: BTreeMap<String, String> = local_keys.iter().map(|k| (norm(k), k.clone())).collect();
    let mut todo = plan(
        &state.agreed.keys().cloned().collect(),
        &keys.keys().cloned().collect(),
        &loved.keys().cloned().collect(),
    );

    // What only one side has is looked up again once a day.
    let today = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() / 86_400;
    if state.day != today {
        state.alone.clear();
        state.day = today;
    }
    let mut ids = loved.clone();
    todo.add_server.retain(|song| !state.alone.contains(song));
    if !todo.add_server.is_empty() {
        let all = tokio::task::block_in_place(|| server.songs(false))?;
        todo.add_server.retain(|song| all.contains_key(song) || !state.alone.insert(song.clone()));
        ids.extend(all);
    }
    // The songs of this PC's library can only be asked for while it is the chosen one.
    let mut names = keys.clone();
    let mut wait = 0;
    if here {
        todo.add_local.retain(|song| !state.alone.contains(song));
        if !todo.add_local.is_empty() {
            names.extend(library(api).await?);
            todo.add_local.retain(|song| names.contains_key(song) || !state.alone.insert(song.clone()));
        }
    } else {
        wait = todo.add_local.iter().filter(|song| !state.alone.contains(*song)).count() + todo.drop_local.len();
    }

    if look {
        return Ok(json!({ "state": "look", "first": first, "server": todo.add_server.len(), "local": todo.add_local.len(), "both": todo.agreed.len(), "here": here }));
    }
    if first && (!keys.is_empty() || !loved.is_empty()) {
        let copy = json!({ "saved": util::now_iso(), "local": local_keys, "jellyfin": loved });
        let name = format!("{}-{}", util::now_iso().replace([':', '.'], "-"), file.file_name().unwrap_or_default().to_string_lossy());
        store::write_atomic(&dir.join("before").join(name), &serde_json::to_vec_pretty(&copy)?).context("save both lists first")?;
    }

    // Each step is written down as it happens, so a run that breaks off leaves nothing to guess.
    let mut agreed: BTreeMap<String, String> = state.agreed.clone();
    agreed.retain(|song, _| todo.agreed.contains(song) || todo.drop_local.contains(song) || todo.drop_server.contains(song));
    for song in &todo.agreed {
        agreed.insert(song.clone(), loved[song].clone());
    }
    state.agreed = agreed;
    let (mut hearted, mut removed) = (0, 0);
    let done: Result<()> = async {
        for song in &todo.add_server {
            let id = ids[song].clone();
            tell_server(api, &server, there, &id, true, &mut state.behind).await?;
            state.agreed.insert(song.clone(), id);
            hearted += 1;
        }
        for song in &todo.drop_server {
            // Only when the file is still here did somebody take the heart away.
            if Path::new(song).is_file() {
                tell_server(api, &server, there, &loved[song], false, &mut state.behind).await?;
                removed += 1;
            }
            state.agreed.remove(song);
        }
        if here {
            for song in &todo.add_local {
                api.call("SetFavorite", json!({ "key": names[song], "favorite": true })).await?;
                state.agreed.insert(song.clone(), loved[song].clone());
                if let Some(list) = &mut state.local {
                    list.push(names[song].clone());
                }
                hearted += 1;
            }
            for song in &todo.drop_local {
                if tokio::task::block_in_place(|| server.taken_out(&state.agreed[song]))? {
                    api.call("SetFavorite", json!({ "key": keys[song], "favorite": false })).await?;
                    if let Some(list) = &mut state.local {
                        list.retain(|k| norm(k) != *song);
                    }
                    removed += 1;
                } else {
                    // Jellyfin no longer has the song at all: the heart here stays, and is not looked for there.
                    state.alone.insert(song.clone());
                }
                state.agreed.remove(song);
            }
        }
        // Kopuz keeps its own copy of the server's list, which does not know yet what we told the server.
        if there && state.behind {
            api.call("StartJob", json!({ "kind": "JOB_KIND_FAVORITES_SYNC" })).await?;
            state.behind = false;
        }
        Ok(())
    }
    .await;
    store::write_atomic(&file, &serde_json::to_vec(&state)?)?;
    done?;
    Ok(json!({ "state": "ok", "hearted": hearted, "removed": removed, "waiting": wait, "held": todo.held }))
}

/// Through Kopuz while it plays from that server, so that its own list is right at once; otherwise directly.
async fn tell_server(api: &impl Player, server: &Server, there: bool, id: &str, heart: bool, behind: &mut bool) -> Result<()> {
    if there && api.call("SetFavorite", json!({ "key": id, "favorite": heart })).await.is_ok() {
        return Ok(());
    }
    tokio::task::block_in_place(|| server.set(id, heart))?;
    *behind = true;
    Ok(())
}

/// Every song of the chosen library: the file and Kopuz's key for it.
async fn library(api: &impl Player) -> Result<BTreeMap<String, String>> {
    let mut songs = BTreeMap::new();
    let mut at = 0u64;
    loop {
        let page = api.call("GetTracks", json!({ "page": { "offset": at, "limit": 1000 } })).await?;
        let items = page["items"].as_array().map(Vec::as_slice).unwrap_or_default();
        for key in items.iter().filter_map(|t| t["key"].as_str()) {
            songs.insert(norm(key), key.to_string());
        }
        at += items.len() as u64;
        if items.is_empty() || at >= page["total"].as_u64().unwrap_or(0) {
            break;
        }
    }
    if songs.is_empty() {
        bail!("the library on this PC is empty");
    }
    Ok(songs)
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read as _, Write as _},
        path::PathBuf,
        sync::{Arc, Mutex},
    };

    use super::*;

    fn set(songs: &[&str]) -> BTreeSet<String> {
        songs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_first_time_nothing_is_lost() {
        let p = plan(&set(&[]), &set(&["a", "b"]), &set(&["b", "c"]));
        assert_eq!((p.add_server, p.add_local, p.agreed), (set(&["a"]), set(&["c"]), set(&["b"])));
        assert!(p.drop_local.is_empty() && p.drop_server.is_empty());
    }

    #[test]
    fn a_heart_taken_out_on_one_side_goes_on_the_other() {
        let p = plan(&set(&["a", "b", "c"]), &set(&["a", "b"]), &set(&["a", "c"]));
        assert_eq!((p.drop_local, p.drop_server, p.agreed), (set(&["b"]), set(&["c"]), set(&["a"])));
        assert!(!p.held);
    }

    #[test]
    fn many_at_once_come_back_instead() {
        let all: BTreeSet<String> = (0..20).map(|i| format!("s{i}")).collect();
        let p = plan(&all, &all, &set(&[]));
        assert!(p.held && p.drop_local.is_empty());
        assert_eq!(p.add_server, all);
    }

    // ---- a made-up Kopuz and a made-up Jellyfin -----------------------------

    struct Fake {
        songs: Vec<String>,
        hearts: Mutex<BTreeSet<String>>,
        jobs: Mutex<usize>,
    }

    impl Player for Fake {
        async fn call(&self, name: &str, r: Value) -> Result<Value> {
            Ok(match name {
                "GetFavorites" => json!({ "refs": *self.hearts.lock().unwrap() }),
                "GetTracks" => json!({ "total": self.songs.len(), "items": self.songs.iter().skip(r["page"]["offset"].as_u64().unwrap() as usize).map(|k| json!({ "key": k })).collect::<Vec<_>>() }),
                "SetFavorite" => {
                    let key = r["key"].as_str().unwrap().to_string();
                    if !self.songs.contains(&key) {
                        bail!("no such song");
                    }
                    let mut hearts = self.hearts.lock().unwrap();
                    if r["favorite"] == true { hearts.insert(key) } else { hearts.remove(&key) };
                    json!({})
                }
                "StartJob" => {
                    *self.jobs.lock().unwrap() += 1;
                    json!({})
                }
                _ => bail!("{name}?"),
            })
        }
    }

    /// Id -> (file, heart).
    type Items = Arc<Mutex<BTreeMap<String, (String, bool)>>>;

    fn jellyfin(items: Items) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for socket in listener.incoming() {
                let mut socket = socket.unwrap();
                let mut head = Vec::new();
                let mut buf = [0u8; 2048];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buf) {
                        Ok(n) if n > 0 => head.extend_from_slice(&buf[..n]),
                        _ => break,
                    }
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                let mut words = head.split_whitespace();
                let (method, target) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
                let (path, query) = target.split_once('?').unwrap_or((target, ""));
                let mut items = items.lock().unwrap();
                let id = path.rsplit('/').next().unwrap().to_string();
                let answer = if path == "/Items" {
                    let list: Vec<Value> = items
                        .iter()
                        .filter(|(_, (_, heart))| *heart || !query.contains("IsFavorite"))
                        .map(|(id, (file, _))| json!({ "Id": id, "Path": file }))
                        .collect();
                    Some(json!({ "TotalRecordCount": list.len(), "Items": list }))
                } else if let Some(item) = items.get_mut(&id) {
                    match method {
                        "POST" => item.1 = true,
                        "DELETE" => item.1 = false,
                        _ => {}
                    }
                    Some(json!({ "Id": id, "UserData": { "IsFavorite": item.1 } }))
                } else {
                    None
                };
                let (status, body) = answer.map_or((404, "{}".to_string()), |a| (200, a.to_string()));
                let _ = write!(socket, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        url
    }

    struct World {
        dir: PathBuf,
        songs: Vec<String>,
        pc: Fake,
        items: Items,
        login: Login,
    }

    impl World {
        /// `pc` and `server` name the songs (0 to 3, which are real files) with a heart on each side.
        fn new(pc: &[usize], server: &[usize]) -> Self {
            let dir = std::env::temp_dir().join(format!("kyopuz-hearts-{}", util::random_token()));
            std::fs::create_dir_all(dir.join("Music")).unwrap();
            let songs: Vec<String> = (0..4).map(|i| dir.join("Music").join(format!("Song {i}.flac")).to_string_lossy().into_owned()).collect();
            for song in &songs {
                std::fs::write(song, b"x").unwrap();
            }
            let items: Items = Arc::new(Mutex::new(
                // Jellyfin may write the same path in another way.
                songs.iter().enumerate().map(|(i, s)| (format!("id{i}"), (s.replace('\\', "/").to_uppercase(), server.contains(&i)))).collect(),
            ));
            let login = Login { url: jellyfin(items.clone()), user_id: "u1".into(), token: "t".into() };
            let hearts = pc.iter().map(|&i| songs[i].clone()).collect();
            Self { pc: Fake { songs: songs.clone(), hearts: Mutex::new(hearts), jobs: Mutex::new(0) }, dir, songs, items, login }
        }

        async fn go(&self, active: &str) -> Value {
            let sources = json!({ "sources": [
                { "id": "local", "service": { "id": "folders" }, "active": active == "local" },
                { "id": "jf", "service": { "id": "jellyfin" }, "detail": self.login.url, "active": active == "jf" },
            ] });
            // While Jellyfin is chosen, Kopuz speaks of its songs: this one knows none, so the server is told directly.
            let elsewhere = Fake { songs: vec![], hearts: Mutex::default(), jobs: Mutex::default() };
            let api = if active == "local" { &self.pc } else { &elsewhere };
            let said = all(api, &sources, self.login.clone(), &self.dir, false).await.unwrap();
            *self.pc.jobs.lock().unwrap() += *elsewhere.jobs.lock().unwrap();
            said
        }

        fn pc(&self) -> Vec<usize> {
            let hearts = self.pc.hearts.lock().unwrap();
            (0..4).filter(|&i| hearts.contains(&self.songs[i])).collect()
        }

        fn server(&self) -> Vec<usize> {
            self.items.lock().unwrap().values().enumerate().filter(|(_, v)| v.1).map(|(i, _)| i).collect()
        }

        fn heart(&self, id: usize, on: bool) {
            self.items.lock().unwrap().get_mut(&format!("id{id}")).unwrap().1 = on;
        }
    }

    impl Drop for World {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn both_lists_become_one_and_stay_one() {
        let w = World::new(&[0, 1], &[1, 2]);
        let said = w.go("local").await;
        assert_eq!((w.pc(), w.server()), (vec![0, 1, 2], vec![0, 1, 2]), "{said}");
        let saved = std::fs::read_dir(w.dir.join("before")).unwrap().flatten().next().expect("both lists were saved");
        let saved: Value = serde_json::from_slice(&std::fs::read(saved.path()).unwrap()).unwrap();
        assert_eq!((saved["local"].as_array().unwrap().len(), saved["jellyfin"].as_object().unwrap().len()), (2, 2));

        // Nothing changed: nothing is done.
        assert_eq!(w.go("local").await, json!({ "state": "ok", "hearted": 0, "removed": 0, "waiting": 0, "held": false }));

        // Taken out here: gone there. Taken out there: gone here.
        w.pc.hearts.lock().unwrap().remove(&w.songs[0]);
        w.heart(1, false);
        w.go("local").await;
        assert_eq!((w.pc(), w.server()), (vec![2], vec![2]));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_happens_on_jellyfin_waits_for_the_local_library() {
        let w = World::new(&[0, 1], &[0, 1]);
        w.go("local").await;
        w.heart(3, true);
        w.heart(0, false);
        let said = w.go("jf").await;
        assert_eq!(said["waiting"], 2, "{said}");
        assert_eq!((w.pc(), w.server()), (vec![0, 1], vec![1, 3]), "nothing is undone meanwhile");
        w.go("local").await;
        assert_eq!((w.pc(), w.server()), (vec![1, 3], vec![1, 3]));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_song_that_is_gone_was_not_taken_out() {
        let w = World::new(&[0, 1, 2], &[0, 1, 2]);
        w.go("local").await;
        // Jellyfin lost one song, and the file of another is not there now (the disk is not plugged in).
        w.items.lock().unwrap().remove("id0");
        std::fs::remove_file(&w.songs[1]).unwrap();
        w.pc.hearts.lock().unwrap().remove(&w.songs[1]);
        w.go("local").await;
        assert!(w.pc().contains(&0), "the heart here stays");
        assert!(w.items.lock().unwrap()["id1"].1, "the heart there stays");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn kopuz_reads_the_servers_list_again_after_it_was_told_directly() {
        let w = World::new(&[0], &[]);
        w.go("local").await;
        assert_eq!((w.server(), *w.pc.jobs.lock().unwrap()), (vec![0], 0));
        w.go("jf").await;
        w.go("jf").await;
        assert_eq!(*w.pc.jobs.lock().unwrap(), 1, "once");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_server_that_does_not_answer_changes_nothing() {
        let mut w = World::new(&[0], &[0]);
        w.go("local").await;
        let state = std::fs::read(w.dir.join("local.json")).unwrap();
        let url = std::mem::replace(&mut w.login.url, "http://127.0.0.1:9".into());
        let sources = json!({ "sources": [{ "id": "local", "service": { "id": "folders" }, "active": true }] });
        // The same server as before, only out of reach.
        let mut old: State = serde_json::from_slice(&state).unwrap();
        old.who = old.who.replace(&url, &w.login.url);
        std::fs::write(w.dir.join("local.json"), serde_json::to_vec(&old).unwrap()).unwrap();
        assert!(all(&w.pc, &sources, w.login.clone(), &w.dir, false).await.is_err());
        assert_eq!((w.pc(), w.server()), (vec![0], vec![0]));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_library_never_chosen_waits() {
        let w = World::new(&[0], &[1]);
        assert_eq!(w.go("jf").await["state"], "waiting");
        assert_eq!((w.pc(), w.server()), (vec![0], vec![1]));
    }

    /// With Kopuz's real service on a library of its own: `KYOPUZ_TEST_KOPUZD=<kopuzd.exe> cargo test real_kopuz -- --ignored`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs kopuzd.exe"]
    async fn with_the_real_kopuz() {
        let mut w = World::new(&[], &[1, 2]);
        for (i, song) in w.songs.iter().enumerate() {
            // Half a second of silence, each file a little longer than the one before.
            let data = 8000 + 800 * i as u32;
            let mut wav = b"RIFF".to_vec();
            wav.extend((36 + data).to_le_bytes());
            wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data");
            wav.extend(data.to_le_bytes());
            wav.resize(44 + data as usize, 0);
            std::fs::remove_file(song).unwrap();
            std::fs::write(Path::new(song).with_extension("wav"), wav).unwrap();
        }
        for song in &mut w.songs {
            *song = Path::new(song).with_extension("wav").to_string_lossy().into_owned();
        }
        for (item, song) in w.items.lock().unwrap().values_mut().zip(&w.songs) {
            item.0 = song.to_uppercase();
        }
        let (home, pipe) = (w.dir.join("home"), format!(r"\\.\pipe\kyopuz-hearts-{}", util::random_token()));
        for d in ["AppData/Roaming", "AppData/Local/Temp"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let mut kopuz = std::process::Command::new(std::env::var_os("KYOPUZ_TEST_KOPUZD").expect("KYOPUZ_TEST_KOPUZD"))
            .args(["--socket", &pipe])
            // Else it begins with the PC's own Music folder.
            .env("KOPUZ_CONFIG_MUSIC_DIRECTORY", json!([w.dir.join("Music")]).to_string())
            .env("USERPROFILE", &home)
            .env("APPDATA", home.join("AppData/Roaming"))
            .env("LOCALAPPDATA", home.join("AppData/Local"))
            .env("TEMP", home.join("AppData/Local/Temp"))
            .env("TMP", home.join("AppData/Local/Temp"))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let done = tokio::spawn({
            let (dir, login, songs, items, pid) = (w.dir.clone(), w.login.clone(), w.songs.clone(), w.items.clone(), kopuz.id());
            async move {
                let mut api = None;
                for _ in 0..40 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if let Ok(client) = grpc::Client::connect(&pipe, &[pid]).await {
                        api = Some(client);
                        break;
                    }
                }
                let api = api.expect("kopuzd answers");
                for _ in 0..80 {
                    if library(&api).await.is_ok_and(|all| all.len() == 4) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                let keys = library(&api).await.unwrap();
                assert_eq!(keys.keys().cloned().collect::<BTreeSet<_>>(), songs.iter().map(|s| norm(s)).collect(), "Kopuz's keys are the files");
                let key = |i: usize| keys[&norm(&songs[i])].clone();
                Player::call(&api, "SetFavorite", json!({ "key": key(0), "favorite": true })).await.unwrap();

                let sources = Player::call(&api, "GetSources", json!({})).await.unwrap();
                let said = all(&api, &sources, login.clone(), &dir, false).await.unwrap();
                assert_eq!((said["state"].as_str(), said["hearted"].as_u64()), (Some("ok"), Some(3)), "{said}");
                let hearts = |list: Value| list["refs"].as_array().unwrap().iter().map(|k| norm(k.as_str().unwrap())).collect::<BTreeSet<_>>();
                let now = hearts(Player::call(&api, "GetFavorites", json!({})).await.unwrap());
                assert_eq!(now, (0..3).map(|i| norm(&songs[i])).collect());
                assert!(items.lock().unwrap()["id0"].1);

                Player::call(&api, "SetFavorite", json!({ "key": key(1), "favorite": false })).await.unwrap();
                items.lock().unwrap().get_mut("id2").unwrap().1 = false;
                let said = all(&api, &sources, login, &dir, false).await.unwrap();
                assert_eq!(said["removed"], 2, "{said}");
                assert_eq!(hearts(Player::call(&api, "GetFavorites", json!({})).await.unwrap()), BTreeSet::from([norm(&songs[0])]));
                assert!(!items.lock().unwrap()["id1"].1);
            }
        })
        .await;
        let _ = kopuz.kill();
        let _ = kopuz.wait();
        done.unwrap();
    }
}
