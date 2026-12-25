//! What Windows is playing, as a few numbers a plugin can draw: the sound visualizer of Lyrics+.
//!
//! A loopback capture of the default output, read on a thread of its own only while a plugin listens
//! (`audio.listen`). About thirty times a second it hands over 24 bands from low to high, each 0 to 1, and
//! the loudness of the lows. The whole mix is heard, other programs included: listening to Kopuz alone
//! needs Windows 11 (process loopback). When nothing plays, Windows sends nothing and the bands fall to 0.

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow};

pub const BANDS: usize = 24;
const N: usize = 1024; // samples per look: about 21 ms at 48 kHz
const STEP: Duration = Duration::from_millis(33);
const LOW_HZ: f32 = 40.0;
const HIGH_HZ: f32 = 16_000.0;
const FLOOR_DB: f32 = -72.0;
const TOP_DB: f32 = -12.0;

/// One look at the sound.
#[derive(Clone, Debug, PartialEq)]
pub struct Levels {
    pub bands: [f32; BANDS],
    pub low: f32,
}

/// The listening thread; dropped, it stops.
pub struct Listener {
    stop: Arc<AtomicBool>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Start listening. `send` is called from the thread about thirty times a second, and once more with silence
/// when it stops. An error to open the output ends the thread quietly after one call of `fail`.
pub fn listen(
    send: impl Fn(&Levels) + Send + 'static,
    fail: impl FnOnce(String) + Send + 'static,
) -> Listener {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    let _ = thread::Builder::new()
        .name("KYopuz audio".into())
        .spawn(move || {
            if let Err(e) = run(&flag, &send) {
                fail(format!("{e:#}"));
            }
            send(&Levels {
                bands: [0.0; BANDS],
                low: 0.0,
            });
        });
    Listener { stop }
}

fn run(stop: &AtomicBool, send: &dyn Fn(&Levels)) -> Result<()> {
    use wasapi::{AudioClient, Direction, SampleType, StreamMode, WaveFormat};
    let hr = wasapi::initialize_mta();
    if hr.is_err() {
        return Err(anyhow!("COM: {hr:?}"));
    }
    // A client on the default output that Windows moves along when the default output changes.
    let mut client = AudioClient::new_default_device_client(Direction::Render)
        .map_err(|e| anyhow!("default output: {e}"))?;
    let rate = 48_000usize;
    let format = WaveFormat::new(32, 32, SampleType::Float, rate, 2, None);
    // Polling: Windows signals no events for a loopback stream on some versions.
    let mode = StreamMode::PollingShared {
        autoconvert: true,
        buffer_duration_hns: 2_000_000,
    };
    client
        .initialize_client(&format, Direction::Capture, mode, None)
        .map_err(|e| anyhow!("loopback: {e}"))?;
    let capture = client
        .get_audiocaptureclient()
        .map_err(|e| anyhow!("capture: {e}"))?;
    client.start_stream().map_err(|e| anyhow!("start: {e}"))?;

    let mut raw: VecDeque<u8> = VecDeque::with_capacity(rate * 8);
    let mut mono: VecDeque<f32> = VecDeque::with_capacity(N * 2);
    let mut shaper = Shaper::new(rate as f32);
    let mut next = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        next += STEP;
        let now = Instant::now();
        if next > now {
            thread::sleep(next - now);
        } else {
            next = now;
        }
        raw.clear();
        while let Ok(Some(frames)) = capture.get_next_packet_size() {
            if frames == 0 {
                break;
            }
            if capture.read_from_device_to_deque(&mut raw).is_err() {
                break;
            }
        }
        // Two 32-bit float channels per frame, averaged.
        let bytes = raw.make_contiguous();
        for frame in bytes.chunks_exact(8) {
            let l = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
            let r = f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]);
            mono.push_back((l + r) * 0.5);
        }
        while mono.len() > N {
            mono.pop_front();
        }
        let heard = mono.len() == N && !raw.is_empty();
        let levels = shaper.step(if heard {
            Some(mono.make_contiguous())
        } else {
            None
        });
        send(&levels);
    }
    let _ = client.stop_stream();
    Ok(())
}

/// Turns samples into bands that rise fast and fall slowly, so the bars move like sound and not like noise.
struct Shaper {
    window: Vec<f32>,
    edges: Vec<usize>,
    out: Levels,
}

impl Shaper {
    fn new(rate: f32) -> Self {
        let window = (0..N)
            .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (N - 1) as f32).cos())
            .collect();
        let bin = |hz: f32| ((hz / rate * N as f32).round() as usize).clamp(1, N / 2 - 1);
        let edges = (0..=BANDS)
            .map(|k| bin(LOW_HZ * (HIGH_HZ / LOW_HZ).powf(k as f32 / BANDS as f32)))
            .collect();
        Self {
            window,
            edges,
            out: Levels {
                bands: [0.0; BANDS],
                low: 0.0,
            },
        }
    }

    fn step(&mut self, samples: Option<&[f32]>) -> Levels {
        let mut target = [0.0f32; BANDS];
        if let Some(s) = samples {
            let mut re: Vec<f32> = s.iter().zip(&self.window).map(|(x, w)| x * w).collect();
            let mut im = vec![0.0f32; N];
            fft(&mut re, &mut im);
            for (k, t) in target.iter_mut().enumerate() {
                let (a, b) = (self.edges[k], self.edges[k + 1].max(self.edges[k] + 1));
                let peak = (a..b)
                    .map(|i| (re[i] * re[i] + im[i] * im[i]).sqrt())
                    .fold(0.0f32, f32::max);
                // A Hann window halves the amplitude; 2/N makes a full-scale sine 1.
                let db = 20.0 * (peak * 4.0 / N as f32 + 1e-9).log10();
                *t = ((db - FLOOR_DB) / (TOP_DB - FLOOR_DB)).clamp(0.0, 1.0);
            }
        }
        for (o, t) in self.out.bands.iter_mut().zip(target) {
            *o += (t - *o) * if t > *o { 0.6 } else { 0.18 };
            // The last steps are smaller than the rounding: land on the target instead of hanging above it.
            *o = if (*o - t).abs() < 0.02 { t } else { *o };
            *o = (*o * 100.0).round() / 100.0;
        }
        self.out.low = ((self.out.bands[..4].iter().sum::<f32>() / 4.0) * 100.0).round() / 100.0;
        self.out.clone()
    }
}

/// In-place radix-2 FFT; `re.len()` is a power of two.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let tr = re[b] * cr - im[b] * ci;
                let ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
        len <<= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tone_lights_its_own_band_and_silence_falls_to_nothing() {
        let rate = 48_000.0;
        let mut s = Shaper::new(rate);
        // A loud 1 kHz sine.
        let tone: Vec<f32> = (0..N)
            .map(|i| 0.8 * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate).sin())
            .collect();
        let mut lv = s.step(Some(&tone));
        for _ in 0..10 {
            lv = s.step(Some(&tone));
        }
        let top = lv
            .bands
            .iter()
            .enumerate()
            .fold((0, 0.0), |m, (i, &v)| if v > m.1 { (i, v) } else { m });
        let edge = |k: usize| LOW_HZ * (HIGH_HZ / LOW_HZ).powf(k as f32 / BANDS as f32);
        assert!(
            edge(top.0) <= 1000.0 * 1.15 && edge(top.0 + 1) >= 1000.0 / 1.15,
            "band {} lit",
            top.0
        );
        assert!(top.1 > 0.8, "loud tone reads high: {}", top.1);
        assert!(
            lv.bands[0] < 0.3,
            "the lowest band stays low: {}",
            lv.bands[0]
        );
        for _ in 0..60 {
            lv = s.step(None);
        }
        assert!(
            lv.bands.iter().all(|&b| b == 0.0),
            "silence: {:?}",
            lv.bands
        );
    }

    /// Listens to the real output for two seconds: `cargo test -- --ignored --nocapture` while music plays.
    #[test]
    #[ignore]
    fn listens_to_the_real_output() {
        let got = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&got);
        let l = listen(
            move |lv| sink.lock().unwrap().push(lv.clone()),
            |e| panic!("{e}"),
        );
        thread::sleep(Duration::from_secs(2));
        drop(l);
        thread::sleep(Duration::from_millis(200));
        let got = got.lock().unwrap();
        let loudest = got
            .iter()
            .map(|l| l.bands.iter().cloned().fold(0.0, f32::max))
            .fold(0.0, f32::max);
        println!("{} looks, loudest band {loudest}", got.len());
        for l in got.iter().step_by(10) {
            println!(
                "{:?} low {}",
                l.bands.iter().map(|b| (b * 9.0) as u8).collect::<Vec<_>>(),
                l.low
            );
        }
        assert!(got.len() > 40);
    }
}
