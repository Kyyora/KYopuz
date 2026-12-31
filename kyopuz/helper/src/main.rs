//! KYopuz's helper: starts the app, keeps its versions and runs Lyrics+ inside it.
//! What the app itself shows of all this is in `apps/winui/KY`.

#![cfg_attr(not(test), windows_subsystem = "windows")]

mod audio;
mod backup;
mod cdp;
mod dates;
mod db;
mod dialog;
mod github;
mod grpc;
mod hearts;
mod jellyfin;
mod kopuzdb;
mod lyricfiles;
mod lyrics;
mod manifest;
mod net;
mod phone;
mod reg;
mod session;
mod setup;
mod start;
mod store;
mod util;
mod versions;
mod win;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "KYopuz", version = env!("CARGO_PKG_VERSION"), about = "Starts KYopuz and looks after it")]
struct Cli {
    /// Keep settings, lyrics and logs in this folder instead of %APPDATA%\KYopuz.
    #[arg(long, global = true, value_name = "DIR")]
    home: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Start the app, or bring its window back (also without any command).
    Start,
    /// The installed versions (no network).
    Status,
    /// The installed versions and what is new on GitHub.
    Check,
    /// Get a version ready: download, check, back up the library, use it from the next start on.
    Update {
        /// One that `check` names. Without it, the newest.
        #[arg(long)]
        id: Option<String>,
        /// A local pack instead of GitHub's.
        #[arg(long)]
        zip: Option<PathBuf>,
        /// The SHA256SUMS.txt that names `--zip`.
        #[arg(long)]
        sums: Option<PathBuf>,
    },
    /// Go back to the version before.
    Back {
        /// With the library as it was before the update, when the older version needs that.
        #[arg(long)]
        restore_library: bool,
    },
    /// Wait for the app to close, then start it again.
    Restart {
        /// The app's process, waited for and never ended.
        #[arg(long)]
        pid: u32,
        #[arg(long)]
        back_library: bool,
    },
    #[command(hide = true)]
    RestartWorker {
        #[arg(long)]
        pid: u32,
        #[arg(long)]
        back_library: bool,
    },
    /// Run Lyrics+ in the page the app opens for it. The app starts this itself.
    #[command(hide = true)]
    Lyrics {
        #[arg(long)]
        pid: u32,
        #[arg(long)]
        data: PathBuf,
        #[arg(long, value_name = "PIPE")]
        socket: String,
    },
    /// Make the favorites of this PC's library and of Jellyfin one list. The app starts this itself.
    #[command(hide = true)]
    Hearts {
        #[arg(long)]
        pid: u32,
        #[arg(long, value_name = "PIPE")]
        socket: String,
        /// Only say what would be done.
        #[arg(long)]
        look: bool,
    },
    /// When the songs of one source were added, and its favorites. The app asks this itself.
    #[command(hide = true)]
    Dates {
        #[arg(long)]
        source: String,
    },
    /// Let the KYopuz app on a phone in the same Tailscale network use this PC's library.
    Phone {
        #[command(subcommand)]
        cmd: phone::Cmd,
    },
    /// Copies of the music library and the lyrics settings.
    Backup {
        #[command(subcommand)]
        cmd: BackupCmd,
    },
    /// Install for this user. A downloaded `KYopuz-Setup.exe` does this when it is opened.
    Setup {
        /// Ask nothing, show nothing and don't start the app.
        #[arg(long)]
        quiet: bool,
    },
    /// Remove the program. The music library stays.
    Uninstall {
        /// Also remove KYopuz's own settings and saved lyrics.
        #[arg(long)]
        purge: bool,
        #[arg(long)]
        quiet: bool,
    },
}

#[derive(Subcommand)]
enum BackupCmd {
    Now {
        #[arg(long, default_value = "manual")]
        reason: String,
    },
    List {
        #[arg(long)]
        json: bool,
    },
    /// Close Kopuz first.
    Restore { id: String },
}

// Two dozen threads on a big processor would only wait here.
#[tokio::main(worker_threads = 4)]
async fn main() {
    // We are a program without a console, so that no black window flashes up. Typed into one, we use it.
    // SAFETY: attaching to the parent's console has no preconditions; it fails where there is none.
    unsafe { windows_sys::Win32::System::Console::AttachConsole(u32::MAX) };
    let cli = Cli::parse();
    if let Some(home) = cli.home {
        store::set_home(home);
    }
    let code = match run(cli.cmd.unwrap_or(Cmd::Start)).await {
        Ok(code) => code,
        Err(e) => {
            eprintln!("error: {e:#}");
            2
        }
    };
    // Checkpoint every open database so no -wal/-shm is left behind.
    db::close_all().await;
    std::process::exit(code);
}

async fn run(cmd: Cmd) -> Result<i32> {
    match cmd {
        Cmd::Start => start::start()?,
        Cmd::Status => versions::status_cli()?,
        Cmd::Check => versions::check_cli()?,
        Cmd::Update { id, zip, sums } => versions::update_cli(id, zip, sums)?,
        Cmd::Back { restore_library } => versions::back_cli(restore_library)?,
        Cmd::Restart { pid, back_library } => versions::restart_cli(pid, back_library)?,
        Cmd::RestartWorker { pid, back_library } => versions::restart_worker(pid, back_library)?,
        Cmd::Lyrics { pid, data, socket } => return lyrics::lyrics(lyrics::LyricsOpts { pid, data, socket }).await,
        Cmd::Hearts { pid, socket, look } => return hearts::hearts(hearts::Opts { pid, socket, look }).await,
        Cmd::Dates { source } => dates::cli(&source)?,
        Cmd::Phone { cmd } => return phone::run(cmd).await,
        Cmd::Backup { cmd } => backup::cli(match cmd {
            BackupCmd::Now { reason } => backup::Cli::Now { reason },
            BackupCmd::List { json } => backup::Cli::List { json },
            BackupCmd::Restore { id } => backup::Cli::Restore { id },
        })?,
        Cmd::Setup { quiet } => setup::install(quiet)?,
        Cmd::Uninstall { purge, quiet } => setup::uninstall(purge, quiet)?,
    }
    Ok(0)
}
