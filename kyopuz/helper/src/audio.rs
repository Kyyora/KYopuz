//! What Kopuz is playing, as a few numbers a plugin can draw: the sound visualizer of Lyrics+.
//!
//! A loopback capture of Kopuz's service alone, read on a thread of its own only while a plugin listens
//! (`audio.listen`). About thirty times a second it hands over 24 bands from low to high, each 0 to 1, and
//! the loudness of the lows. Listening to one program works from Windows 10 2004 on; where Windows refuses it,
//! the whole output is heard instead, other programs included. When nothing plays, the bands fall to 0.
//!
//! With `detail` on (the frequency view of Lyrics+) each look also carries 120 bands of a twelfth of an octave
//! from 20 Hz to 20 kHz, in dB below full scale, from a longer window. Their energy is summed per band, so
//! pink noise is flat and a full-scale sine reads 0 dB. Off, that work is not done at all.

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
pub const FINE: usize = 120; // twelfths of an octave from 20 Hz
const FINE_N: usize = 4096; // about 85 ms at 48 kHz: 11.7 Hz a bin
const FINE_LOW_HZ: f32 = 20.0;
const FINE_FLOOR_DB: f32 = -120.0;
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
    /// The fine bands in dB, only while someone asked for detail.
    pub fine: Option<Vec<f32>>,
}

/// The listening thread; dropped, it stops.
pub struct Listener {
    stop: Arc<AtomicBool>,
    detail: Arc<AtomicBool>,
}

impl Listener {
    /// Whether the looks carry the fine bands too.
    pub fn set_detail(&self, on: bool) {
        self.detail.store(on, Ordering::Relaxed);
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Start listening. `send` is called from the thread about thirty times a second, and once more with silence
/// when it stops. An error to open the output ends the thread quietly after one call of `fail`.
///
/// `pid` is the program to hear, with whatever it started; 0 hears everything.
pub fn listen(
    pid: u32,
    send: impl Fn(&Levels) + Send + 'static,
    fail: impl FnOnce(String) + Send + 'static,
) -> Listener {
    let stop = Arc::new(AtomicBool::new(false));
    let detail = Arc::new(AtomicBool::new(false));
    let (flag, fine) = (Arc::clone(&stop), Arc::clone(&detail));
    let _ = thread::Builder::new()
        .name("KYopuz audio".into())
        .spawn(move || {
            if let Err(e) = run(pid, &flag, &fine, &send) {
                fail(format!("{e:#}"));
            }
            send(&Levels {
                bands: [0.0; BANDS],
                low: 0.0,
                fine: None,
            });
        });
    Listener { stop, detail }
}

const RATE: usize = 48_000;

/// A started capture of one program, or of the whole output when `pid` is 0.
fn open(pid: u32) -> Result<(wasapi::AudioClient, wasapi::AudioCaptureClient)> {
    use wasapi::{AudioClient, Direction, SampleType, StreamMode, WaveFormat};
    let mut client = if pid == 0 {
        // Windows moves this one along when the default output changes.
        AudioClient::new_default_device_client(Direction::Render)
    } else {
        AudioClient::new_application_loopback_client(pid, true)
    }
    .map_err(|e| anyhow!("output: {e}"))?;
    let format = WaveFormat::new(32, 32, SampleType::Float, RATE, 2, None);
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
    Ok((client, capture))
}

fn run(
    pid: u32,
    stop: &AtomicBool,
    detail: &AtomicBool,
    send: &dyn Fn(&Levels),
) -> Result<()> {
    let hr = wasapi::initialize_mta();
    if hr.is_err() {
        return Err(anyhow!("COM: {hr:?}"));
    }
    let (client, capture) = match open(pid) {
        Err(_) if pid != 0 => open(0)?,
        opened => opened?,
    };
    let rate = RATE;

    let mut raw: VecDeque<u8> = VecDeque::with_capacity(rate * 8);
    let mut mono: VecDeque<f32> = VecDeque::with_capacity(FINE_N * 2);
    let mut shaper = Shaper::new(rate as f32);
    let mut fine: Option<Fine> = None;
    // A look of silence goes out once: the next ones would only say the same.
    let mut quiet = false;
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
        let want = detail.load(Ordering::Relaxed);
        let keep = if want { FINE_N } else { N };
        while mono.len() > keep {
            mono.pop_front();
        }
        let all = mono.make_contiguous();
        let heard = all.len() >= N && !raw.is_empty();
        let mut levels = shaper.step(if heard {
            Some(&all[all.len() - N..])
        } else {
            None
        });
        if want {
            let f = fine.get_or_insert_with(|| Fine::new(rate as f32));
            levels.fine = Some(f.look(if heard && all.len() == FINE_N {
                Some(all)
            } else {
                None
            }));
        } else {
            fine = None;
        }
        let silent = levels.bands.iter().all(|&b| b == 0.0) && levels.fine.is_none();
        if silent && quiet {
            continue;
        }
        quiet = silent;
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
    re: Vec<f32>,
    im: Vec<f32>,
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
                fine: None,
            },
            re: vec![0.0; N],
            im: vec![0.0; N],
        }
    }

    fn step(&mut self, samples: Option<&[f32]>) -> Levels {
        let mut target = [0.0f32; BANDS];
        if let Some(s) = samples {
            let (re, im) = (&mut self.re, &mut self.im);
            for ((r, x), w) in re.iter_mut().zip(s).zip(&self.window) {
                *r = x * w;
            }
            im.fill(0.0);
            fft(re, im);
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

/// The fine bands: twelfths of an octave in dB, as they are at this moment. Smoothing and holding peaks is
/// left to whoever draws them.
struct Fine {
    window: Vec<f32>,
    re: Vec<f32>,
    im: Vec<f32>,
    /// Per band: the first and last bin, or the bin position to read between two bins when the band is
    /// narrower than one bin (the lows).
    bands: Vec<(usize, usize, f32)>,
    /// From summed power to power of a full-scale sine, and from one bin's magnitude to the same.
    power_scale: f32,
    mag_scale: f32,
}

impl Fine {
    fn new(rate: f32) -> Self {
        let window: Vec<f32> = (0..FINE_N)
            .map(|i| {
                0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (FINE_N - 1) as f32).cos()
            })
            .collect();
        let sum: f32 = window.iter().sum();
        let sum2: f32 = window.iter().map(|w| w * w).sum();
        let per_bin = rate / FINE_N as f32;
        let bands = (0..FINE)
            .map(|k| {
                let centre = FINE_LOW_HZ * 2f32.powf(k as f32 / 12.0);
                let lo = (centre * 2f32.powf(-1.0 / 24.0) / per_bin).ceil() as usize;
                let hi = (centre * 2f32.powf(1.0 / 24.0) / per_bin).floor() as usize;
                let at = (centre / per_bin).min((FINE_N / 2 - 2) as f32);
                (lo.max(1), hi.min(FINE_N / 2 - 1), at)
            })
            .collect();
        Self {
            window,
            re: vec![0.0; FINE_N],
            im: vec![0.0; FINE_N],
            bands,
            power_scale: 4.0 / (FINE_N as f32 * sum2),
            mag_scale: 2.0 / sum,
        }
    }

    fn look(&mut self, samples: Option<&[f32]>) -> Vec<f32> {
        let Some(s) = samples else {
            return vec![FINE_FLOOR_DB; FINE];
        };
        for ((r, x), w) in self.re.iter_mut().zip(s).zip(&self.window) {
            *r = x * w;
        }
        self.im.fill(0.0);
        fft(&mut self.re, &mut self.im);
        let (re, im) = (&self.re, &self.im);
        let power = |i: usize| re[i] * re[i] + im[i] * im[i];
        self.bands
            .iter()
            .map(|&(lo, hi, at)| {
                let p = if lo <= hi {
                    (lo..=hi).map(power).sum::<f32>() * self.power_scale
                } else {
                    let (i, t) = (at.floor() as usize, at.fract());
                    let m = power(i).sqrt() * (1.0 - t) + power(i + 1).sqrt() * t;
                    (m * self.mag_scale).powi(2)
                };
                let db = 10.0 * (p + 1e-14).log10();
                (db.max(FINE_FLOOR_DB) * 2.0).round() / 2.0
            })
            .collect()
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

    #[test]
    fn a_full_sine_reads_zero_db_in_its_own_fine_band() {
        let rate = 48_000.0;
        let mut f = Fine::new(rate);
        for hz in [100.0f32, 1000.0, 6300.0] {
            let tone: Vec<f32> = (0..FINE_N)
                .map(|i| (2.0 * std::f32::consts::PI * hz * i as f32 / rate).sin())
                .collect();
            let db = f.look(Some(&tone));
            let top = db
                .iter()
                .enumerate()
                .fold((0, f32::MIN), |m, (i, &v)| if v > m.1 { (i, v) } else { m });
            let centre = FINE_LOW_HZ * 2f32.powf(top.0 as f32 / 12.0);
            assert!(
                (centre / hz).log2().abs() < 1.0 / 12.0,
                "{hz} Hz lit {centre} Hz"
            );
            // A tone between two bins reads up to 1.4 dB low in the lows, where a band is narrower than a bin.
            assert!(top.1.abs() < 2.0, "{hz} Hz reads {} dB", top.1);
            assert!(db[0] < -50.0, "20 Hz stays low for {hz} Hz: {}", db[0]);
        }
        assert!(f.look(None).iter().all(|&d| d == FINE_FLOOR_DB));
    }

    /// Listens to the real output for two seconds: `cargo test -- --ignored --nocapture` while music plays.
    #[test]
    #[ignore]
    fn listens_to_the_real_output() {
        let got = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&got);
        let l = listen(
            0,
            move |lv| sink.lock().unwrap().push(lv.clone()),
            |e: String| panic!("{e}"),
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

    /// Plays a tone, far too quiet to hear, from this program and listens to this program, then to another one.
    /// Needs a sound card: `cargo test --release one_program -- --ignored`.
    #[test]
    #[ignore = "needs a sound card"]
    fn one_program_is_heard_alone() {
        use wasapi::{AudioClient, Direction, SampleType, StreamMode, WaveFormat};
        let _ = wasapi::initialize_mta().ok();
        let stop = Arc::new(AtomicBool::new(false));
        let ended = Arc::clone(&stop);
        let player = thread::spawn(move || {
            let _ = wasapi::initialize_mta().ok();
            let mut out = AudioClient::new_default_device_client(Direction::Render).unwrap();
            let format = WaveFormat::new(32, 32, SampleType::Float, RATE, 2, None);
            let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: 2_000_000 };
            out.initialize_client(&format, Direction::Render, mode, None).unwrap();
            let render = out.get_audiorenderclient().unwrap();
            out.start_stream().unwrap();
            let mut n = 0usize;
            while !ended.load(Ordering::Relaxed) {
                let free = out.get_available_space_in_frames().unwrap() as usize;
                let mut data = Vec::with_capacity(free * 8);
                for _ in 0..free {
                    let v = 0.0005 * (2.0 * std::f32::consts::PI * 1000.0 * (n % RATE) as f32 / RATE as f32).sin();
                    n += 1;
                    data.extend_from_slice(&v.to_le_bytes());
                    data.extend_from_slice(&v.to_le_bytes());
                }
                render.write_to_device(&data, None).unwrap();
                thread::sleep(Duration::from_millis(20));
            }
        });
        thread::sleep(Duration::from_millis(300));
        // The loudest the 1 kHz band gets in a second, in dB. The fallback to the whole output must not hide a refusal.
        let heard = |pid: u32| {
            open(pid).expect("Windows lets one program be heard");
            let best = Arc::new(std::sync::Mutex::new(FINE_FLOOR_DB));
            let to = Arc::clone(&best);
            let listener = listen(
                pid,
                move |l| {
                    if let Some(f) = &l.fine {
                        let mut b = to.lock().unwrap();
                        *b = b.max(f[68]);
                    }
                },
                |e: String| panic!("{e}"),
            );
            listener.set_detail(true);
            thread::sleep(Duration::from_millis(1000));
            drop(listener);
            *best.lock().unwrap()
        };
        let own = heard(std::process::id());
        let mut other = std::process::Command::new("ping").args(["-n", "10", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let elsewhere = heard(other.id());
        let _ = other.kill();
        let _ = other.wait();
        stop.store(true, Ordering::Relaxed);
        player.join().unwrap();
        println!("own tone {own} dB, heard from another program {elsewhere} dB");
        assert!(own > -80.0, "the tone of this program is heard: {own}");
        assert!(elsewhere < -110.0, "and is not heard when listening to another: {elsewhere}");
    }
}
