//! Lyrics+ inside the app, in its own lyrics places.
//!
//! The app (`apps/winui/KY/KyHost.cs`) puts one WebView2 page where its lyrics view sits and starts
//! `KYopuz.exe lyrics`, which writes that page, attaches to it over DevTools and runs Lyrics+ in it. The two
//! talk over the helper's stdout (`page <file>`, `ready`, `fail <why>`); its stdin closing is the order to stop.

use std::{
    io::{Read as _, Write as _},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

use crate::{
    cdp::{self, Cdp},
    grpc,
    session::{Options, Session},
    versions, win,
};

/// Kopuz's own lyrics anchors and nothing else.
const PAGE: &str = include_str!("../assets/ky-lyrics.html");
const CSS: &str = include_str!("../assets/ky-inside.css");
const JS: &str = include_str!("../assets/ky-inside.js");
const FA_MARKER: &str = "<!-- @fa-css -->";
const FA_CSS: &str = include_str!("../assets/fa/fontawesome.css");
const FA_SOLID_URL: &str = "url(fonts/fa-solid-900.woff2)";
const FA_SOLID: &[u8] = include_bytes!("../assets/fa/fa-solid-900.woff2");
/// How long the page may take to appear after its file is written.
const PAGE_WAIT: Duration = Duration::from_secs(30);

/// The page with Font Awesome's solid font inlined: it has no address of its own to load a second file from.
fn base() -> String {
    use base64::Engine as _;
    let font = format!("url(data:font/woff2;base64,{})", base64::engine::general_purpose::STANDARD.encode(FA_SOLID));
    PAGE.replace(FA_MARKER, &format!("<style>\n{}</style>", FA_CSS.replace(FA_SOLID_URL, &font)))
}

/// The one setting this page decides itself, and never writes back.
fn overrides() -> Vec<(String, String, Value)> {
    vec![("lyrics-plus".into(), "panelMode".into(), "plus".into())]
}

/// The port on the first line of a `DevToolsActivePort` file.
fn read_port(file: &Path) -> Option<u16> {
    std::fs::read_to_string(file).ok()?.lines().next()?.trim().parse().ok()
}

// ---- the helper -----------------------------------------------------------

pub struct LyricsOpts {
    /// The WinUI app to serve.
    pub pid: u32,
    /// Where the page file goes and WebView2 keeps its profile (`webview`).
    pub data: PathBuf,
    /// The Kopuz pipe the app talks to.
    pub socket: String,
}

/// One line for the host. A closed pipe means the app is gone, which stdin tells us too.
fn say(line: &str) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

/// `lyrics`: run Lyrics+ in the page the host inside Kopuz opens, until the app or the page goes.
pub async fn lyrics(opts: LyricsOpts) -> Result<i32> {
    let done = serve(&opts).await;
    if let Err(e) = &done {
        say(&format!("fail {}", format!("{e:#}").replace(['\r', '\n'], " ")));
    }
    done.map(|()| 0)
}

async fn serve(opts: &LyricsOpts) -> Result<()> {
    let app = win::exe_path(opts.pid)
        .map(PathBuf::from)
        .with_context(|| format!("no process {}", opts.pid))?;
    if !app.with_file_name(versions::INFO_FILE).is_file() {
        bail!("{} is not our app", app.display());
    }
    // The host holds the other end for as long as it wants us.
    std::thread::spawn(|| {
        let mut rest = [0u8; 64];
        while std::io::stdin().read(&mut rest).is_ok_and(|n| n > 0) {}
        std::process::exit(0);
    });

    let pipe = grpc::resolve_pipe(Some(&opts.socket))?;
    let api = grpc::Client::connect(&pipe, &allowed_pids(opts.pid, &app))
        .await
        .context("connect to the Kopuz API")?;

    // The host opens its browser while we get ready, and has removed the file of one that is gone.
    let port_files = [
        opts.data.join(r"webview\EBWebView\DevToolsActivePort"),
        opts.data.join(r"webview\DevToolsActivePort"),
    ];
    // The title is how the page is told apart from another app's on the same browser.
    let title = format!("KYopuz Lyrics {}", opts.pid);
    let file = opts.data.join("page.html");
    std::fs::create_dir_all(&opts.data).with_context(|| format!("create {}", opts.data.display()))?;
    std::fs::write(&file, page(&base(), &title)?).with_context(|| format!("write {}", file.display()))?;
    say(&format!("page {}", file.display()));

    let url = find_page(&port_files, &title).await?;
    let (cdp, events) = Cdp::connect_url(&url).await.context("connect to the lyrics page")?;
    let t0 = Instant::now();
    while cdp.eval("document.readyState === 'complete' && !!(window.ky && ky.inside)").await? != Value::Bool(true) {
        if t0.elapsed() > PAGE_WAIT {
            bail!("the lyrics page did not finish loading");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let version = match api.call("GetStatus", &json!({})).await {
        Ok(v) => v["version"].as_str().map(str::to_owned),
        Err(_) => None,
    };
    let (session, mut task) = Session::start(
        cdp.clone(),
        events,
        api,
        Options {
            kopuz_version: version.clone(),
            watch: true,
            echo: true,
            only: Some(vec!["lyrics-plus".to_string()]),
            // This page has no lyrics view of Kopuz's behind it to switch to.
            overrides: overrides(),
            kopuz_db: None,
        },
    )
    .await
    .context("start Lyrics+ in the page")?;
    let up = session.status();
    eprintln!(
        "kopuz {} (service pid {}); plugins: {}",
        version.as_deref().unwrap_or("?"),
        session.backend.server_pid,
        up.iter().map(|p| format!("{} [{}]", p.id, p.state)).collect::<Vec<_>>().join(", ")
    );
    if !up.iter().any(|p| p.id == "lyrics-plus" && p.state == "active") {
        bail!("Lyrics+ is not running ({})", up.first().map_or("not installed", |p| p.state.as_str()));
    }
    // The host fades the page in itself.
    cdp.eval("ky.in(0)").await?;
    say("ready");

    // Asleep until the app ends. A thread of its own: the runtime would wait for a blocking task of its own at exit.
    let (gone, app_gone) = tokio::sync::oneshot::channel();
    let pid = opts.pid;
    std::thread::spawn(move || {
        win::wait_exit(pid);
        let _ = gone.send(());
    });
    tokio::select! {
        _ = app_gone => {}
        _ = &mut task => {}
    }
    task.abort();
    Ok(())
}

/// The page with its title, and with the sheet and script that make it a part of the app.
fn page(base: &str, title: &str) -> Result<String> {
    let mut html = base.to_string();
    for (from, to) in [
        ("<html lang=\"en\">", "<html lang=\"en\" class=\"ky-inside\">".to_string()),
        ("<title>KYopuz Lyrics</title>", format!("<title>{title}</title>")),
        ("</head>", format!("<style>\n{CSS}</style>\n</head>")),
        ("</body>", format!("<script>\n{JS}</script>\n</body>")),
    ] {
        if html.matches(from).count() != 1 {
            bail!("the lyrics page has no single {from}");
        }
        html = html.replacen(from, &to, 1);
    }
    Ok(html)
}

/// The DevTools address of the page called `title`, once the host has opened it.
async fn find_page(port_files: &[PathBuf], title: &str) -> Result<String> {
    let t0 = Instant::now();
    loop {
        if let Some(port) = port_files.iter().find_map(|f| read_port(f))
            && let Ok(targets) = cdp::targets(port).await
            && let Some(url) = targets
                .iter()
                .find(|t| t["type"] == "page" && t["title"] == title)
                .and_then(|t| t["webSocketDebuggerUrl"].as_str())
        {
            return Ok(url.to_string());
        }
        if t0.elapsed() > PAGE_WAIT {
            bail!("the lyrics page did not open within {PAGE_WAIT:?}");
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

/// Who may own the pipe: the app and what it started, the service beside it or the one it was pointed at
/// (`KOPUZD`), or any other service of the same library, which the app found running already.
pub fn allowed_pids(pid: u32, app: &Path) -> Vec<u32> {
    let known: Vec<String> = [Some(app.with_file_name("kopuzd.exe")), std::env::var_os("KOPUZD").map(PathBuf::from)]
        .iter()
        .flatten()
        .map(|p| versions::norm_path(p))
        .collect();
    let mut pids = win::tree(pid);
    pids.extend(versions::services());
    pids.extend(
        win::processes()
            .iter()
            .filter(|p| p.exe.eq_ignore_ascii_case("kopuzd.exe"))
            .filter(|p| win::exe_path(p.pid).is_some_and(|e| known.contains(&versions::norm_path(Path::new(&e)))))
            .map(|p| p.pid),
    );
    pids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_is_marked_as_inside_and_under_the_size_limit() {
        let html = page(&base(), "KYopuz Lyrics 42").unwrap();
        assert!(html.contains("<html lang=\"en\" class=\"ky-inside\">"));
        assert!(html.contains("<title>KYopuz Lyrics 42</title>"));
        // The page's own script defines `ky`; ours adds to it.
        assert!(html.find("window.ky = {").unwrap() < html.find("window.ky.inside =").unwrap());
        // WebView2's NavigateToString takes 2 MB (of UTF-16).
        assert!(html.encode_utf16().count() * 2 < 2 * 1024 * 1024);
        assert!(page("<html>", "x").is_err());
    }
}
