//! What the phone plays, told on to Jellyfin (which counts it) and to Discord. In the order it came, one after the
//! other, and the phone never waits for it.

use std::{sync::Arc, time::Duration};

use hyper::body::Bytes;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{discord::Card, library::Library, server::log};
use crate::{jellyfin::Login, lyricfiles};

/// This long without a word means the phone paused or is gone.
const SILENCE: Duration = Duration::from_secs(90);

#[derive(Clone, Copy, Debug, PartialEq)]
enum What {
    Start,
    Progress,
    Stop,
}

struct Play {
    what: What,
    key: String,
    ms: u64,
    library: Arc<Library>,
}

pub struct Plays(mpsc::UnboundedSender<Play>);

impl Plays {
    pub fn begin() -> Self {
        let (send, get) = mpsc::unbounded_channel();
        tokio::spawn(work(get));
        Self(send)
    }

    /// The body of `POST /v1/played`: `{key, event, positionMs}`.
    pub fn tell(&self, body: &Bytes, library: &Arc<Library>) -> Result<(), &'static str> {
        let (what, key, ms) = parse(body)?;
        let _ = self.0.send(Play { what, key, ms, library: library.clone() });
        Ok(())
    }
}

fn parse(body: &[u8]) -> Result<(What, String, u64), &'static str> {
    let said: Value = serde_json::from_slice(body).map_err(|_| "the body is not JSON")?;
    let what = match said["event"].as_str() {
        Some("start") => What::Start,
        Some("progress") => What::Progress,
        Some("stop") => What::Stop,
        _ => return Err("event must be start, progress or stop"),
    };
    let key = said["key"].as_str().filter(|key| !key.is_empty()).ok_or("key is missing")?;
    let ms = said["positionMs"].as_u64().ok_or("positionMs must be a whole number of milliseconds")?;
    Ok((what, key.to_string(), ms))
}

async fn work(mut plays: mpsc::UnboundedReceiver<Play>) {
    let mut card = Card::default();
    let mut failed = false;
    loop {
        let next = if card.shows() {
            tokio::time::timeout(SILENCE, plays.recv()).await
        } else {
            Ok(plays.recv().await)
        };
        let play = match next {
            Ok(Some(play)) => play,
            Ok(None) => return,
            Err(_) => {
                card = tokio::task::spawn_blocking(move || card.clear()).await.unwrap_or_default();
                continue;
            }
        };
        let login = if lyricfiles::is_path(&play.key) { None } else { play.library.known(false).await.ok().and_then(|known| known.login.clone()) };
        let done = tokio::task::spawn_blocking(move || {
            let told = login.map_or(Ok(()), |login| report(&login, &play));
            let card = if play.what == What::Stop { card.clear() } else { card.show(&play.key, play.ms) };
            (card, told)
        })
        .await;
        let told;
        (card, told) = done.unwrap_or_else(|_| (Card::default(), Ok(())));
        if let Err(why) = &told
            && !failed
        {
            log("warn", &format!("Jellyfin was not told what plays: {why}"));
        }
        failed = told.is_err();
    }
}

fn report(login: &Login, play: &Play) -> Result<(), String> {
    let path = match play.what {
        What::Start => "",
        What::Progress => "/Progress",
        What::Stop => "/Stopped",
    };
    let said = json!({ "ItemId": play.key, "PositionTicks": play.ms.saturating_mul(10_000), "CanSeek": true, "IsPaused": false, "PlayMethod": "DirectPlay" });
    let answer = ureq::post(&format!("{}/Sessions/Playing{path}", login.url.trim_end_matches('/')))
        .timeout(Duration::from_secs(10))
        .set("X-Emby-Token", &login.token)
        .send_json(said);
    match answer {
        Ok(_) => Ok(()),
        // Never the address or the server's own words.
        Err(ureq::Error::Status(code, _)) => Err(format!("it answered {code}")),
        Err(ureq::Error::Transport(e)) => Err(e.kind().to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_play_has_a_song_an_event_and_a_place() {
        assert_eq!(parse(br#"{"key":"a","event":"progress","positionMs":1500}"#), Ok((What::Progress, "a".into(), 1500)));
        for wrong in ["", "{}", r#"{"key":"","event":"start","positionMs":0}"#, r#"{"key":"a","event":"pause","positionMs":0}"#, r#"{"key":"a","event":"stop"}"#] {
            assert!(parse(wrong.as_bytes()).is_err(), "{wrong}");
        }
    }
}
