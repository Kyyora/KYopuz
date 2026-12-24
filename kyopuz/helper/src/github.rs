//! Reading our public repository on GitHub. Nobody needs an account or a key for it.

use std::{io::Read as _, time::Duration};

use anyhow::{Context, Result, anyhow, bail};
use serde_json::Value;

pub const REPO: &str = "Kyyora/KYopuz";
const UA: &str = concat!("KYopuz/", env!("CARGO_PKG_VERSION"));

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent(UA)
        .build()
}

/// What went wrong, in words for the Updates page.
fn note(e: ureq::Error) -> anyhow::Error {
    match e {
        ureq::Error::Status(403 | 429, _) => anyhow!("GitHub wants us to ask less often; it works again within the hour"),
        ureq::Error::Status(code, _) => anyhow!("GitHub answered with error {code}"),
        ureq::Error::Transport(_) => anyhow!("GitHub can't be reached; is the internet there?"),
    }
}

/// `GET /repos/<ours>/<what>`.
pub fn api(what: &str) -> Result<Value> {
    // A copy of GitHub for tests, on this computer only.
    let base = std::env::var("KYOPUZ_API")
        .ok()
        .filter(|a| a.starts_with("http://127.0.0.1:"))
        .unwrap_or_else(|| "https://api.github.com".to_string());
    agent()
        .get(&format!("{base}/repos/{REPO}/{what}"))
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(note)?
        .into_json()
        .context("GitHub's answer can't be read")
}

/// A release's file. `size` is what GitHub says it is, 0 when that is not known.
pub fn download(url: &str, size: u64, progress: &dyn Fn(u64, u64)) -> Result<Vec<u8>> {
    let resp = agent().get(url).call().map_err(note)?;
    let total = if size > 0 { size } else { resp.header("content-length").and_then(|l| l.parse().ok()).unwrap_or(0) };
    let mut from = resp.into_reader();
    let (mut body, mut buf, mut told) = (Vec::with_capacity(total as usize), vec![0u8; 64 * 1024], 0);
    progress(0, total);
    loop {
        let n = from.read(&mut buf).context("the download broke off")?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&buf[..n]);
        if body.len() - told >= 512 * 1024 {
            told = body.len();
            progress(told as u64, total);
        }
    }
    if size > 0 && body.len() as u64 != size {
        bail!("the download broke off ({} of {size} bytes)", body.len());
    }
    progress(body.len() as u64, total);
    Ok(body)
}
