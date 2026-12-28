//! Small Win32 helpers: user SID, pipe server pid, TCP port owner, process tree.

use std::{collections::HashMap, os::windows::io::AsRawHandle, path::Path};

use anyhow::{Context as _, Result, bail};

pub fn current_user_sid() -> Result<String> {
    // `whoami /user /fo csv /nh` -> "desktop\user","S-1-5-21-..."
    use std::os::windows::process::CommandExt as _;
    // CREATE_NO_WINDOW: we have no console, and one
    // child of a console-less parent would flash a window of its own.
    let out = std::process::Command::new("whoami")
        .args(["/user", "/fo", "csv", "/nh"])
        .creation_flags(0x0800_0000)
        .output()?;
    let text = String::from_utf8_lossy(&out.stdout);
    match text
        .trim()
        .rsplit(',')
        .next()
        .map(|s| s.trim_matches('"').to_string())
    {
        Some(sid) if sid.starts_with("S-1-") => Ok(sid),
        _ => bail!("could not determine the current user's SID"),
    }
}

pub fn pipe_server_pid(pipe: &impl AsRawHandle) -> Option<u32> {
    let mut pid = 0u32;
    // SAFETY: valid pipe handle owned by the caller for the duration of the call.
    let ok = unsafe {
        windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId(
            pipe.as_raw_handle() as _,
            &mut pid,
        )
    };
    (ok != 0).then_some(pid)
}

#[derive(Debug, Clone)]
pub struct Proc {
    pub pid: u32,
    pub parent: u32,
    pub exe: String,
}

pub fn processes() -> Vec<Proc> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut e) != 0 {
            loop {
                let len = e
                    .szExeFile
                    .iter()
                    .position(|c| *c == 0)
                    .unwrap_or(e.szExeFile.len());
                out.push(Proc {
                    pid: e.th32ProcessID,
                    parent: e.th32ParentProcessID,
                    exe: String::from_utf16_lossy(&e.szExeFile[..len]),
                });
                if Process32NextW(snap, &mut e) == 0 {
                    break;
                }
            }
        }
        windows_sys::Win32::Foundation::CloseHandle(snap);
    }
    out
}

/// `root` and every descendant pid.
pub fn tree(root: u32) -> Vec<u32> {
    descendants(root, processes().iter().map(|p| (p.pid, p.parent)))
}

/// Windows gives the number of a program that ended to a new one, so two running programs can be each other's parent on
/// paper. Each is taken once: going round such a pair for ever filled the memory (gates run 51462393224).
fn descendants(root: u32, all: impl Iterator<Item = (u32, u32)>) -> Vec<u32> {
    let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, parent) in all {
        kids.entry(parent).or_default().push(pid);
    }
    let mut out = vec![root];
    let mut i = 0;
    while i < out.len() {
        for pid in kids.remove(&out[i]).unwrap_or_default() {
            if !out.contains(&pid) {
                out.push(pid);
            }
        }
        i += 1;
    }
    out
}

pub fn alive(pid: u32) -> bool {
    processes().iter().any(|p| p.pid == pid)
}

/// Terminate a process (best effort).
pub fn kill(pid: u32) {
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess};
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !h.is_null() {
            TerminateProcess(h, 1);
            windows_sys::Win32::Foundation::CloseHandle(h);
        }
    }
}

/// Whether a WinUI app shows its own window right now (a minimised one counts). Windows itself puts small
/// windows of other kinds into a process, such as the one that shows the input language; they don't count.
pub fn has_visible_window(pid: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM},
        UI::WindowsAndMessaging::{EnumWindows, GetClassNameW, GetWindowThreadProcessId, IsWindowVisible},
    };
    struct Seen(u32, bool);
    unsafe extern "system" fn look(hwnd: HWND, lparam: LPARAM) -> i32 {
        // SAFETY: lparam is the `&mut Seen` below, alive for the whole enumeration.
        let seen = unsafe { &mut *(lparam as *mut Seen) };
        let mut owner = 0u32;
        // SAFETY: both calls only read a window's state; `owner` is a valid out-pointer.
        unsafe { GetWindowThreadProcessId(hwnd, &mut owner) };
        if owner == seen.0 && unsafe { IsWindowVisible(hwnd) } != 0 {
            let mut class = [0u16; 64];
            // SAFETY: the buffer and its length belong together.
            let n = unsafe { GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) };
            seen.1 |= String::from_utf16_lossy(&class[..n.max(0) as usize]).starts_with("WinUIDesktop");
        }
        i32::from(!seen.1)
    }
    let mut seen = Seen(pid, false);
    // SAFETY: the callback gets the `&mut Seen` passed here.
    unsafe { EnumWindows(Some(look), &mut seen as *mut Seen as LPARAM) };
    seen.1
}

/// Full image path of a process (empty when access is denied).
pub fn exe_path(pid: u32) -> Option<String> {
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
        windows_sys::Win32::Foundation::CloseHandle(h);
        (ok != 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
    }
}

/// `SYNCHRONIZE` (the right to wait on a kernel object). `windows-sys` only exports it
/// under a feature we do not enable, so it is spelled out here.
const SYNCHRONIZE: u32 = 0x0010_0000;

/// Sleeps until process `pid` has ended; returns at once when there is none.
pub fn wait_exit(pid: u32) {
    use windows_sys::Win32::System::Threading::{INFINITE, OpenProcess, WaitForSingleObject};
    // SAFETY: the handle comes from OpenProcess, is checked, and is closed once, after the wait.
    unsafe {
        let h = OpenProcess(SYNCHRONIZE, 0, pid);
        if !h.is_null() {
            WaitForSingleObject(h, INFINITE);
            windows_sys::Win32::Foundation::CloseHandle(h);
        }
    }
}

/// A lowercased, separator-normalized path so two Windows paths compare without case or
/// `\\?\` differences.
fn norm_path(p: &Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix("\\\\?\\").unwrap_or(&s);
    s.trim_end_matches('\\').to_ascii_lowercase()
}

/// True when a process other than this one runs an executable inside `dir` (any exe name).
pub fn running_under(dir: &Path) -> bool {
    let prefix = format!("{}\\", norm_path(dir));
    let me = std::process::id();
    processes().iter().any(|p| {
        p.pid != me
            && exe_path(p.pid).is_some_and(|exe| norm_path(Path::new(&exe)).starts_with(&prefix))
    })
}

/// Font families installed in Windows, sorted without case. Leaves out `@` vertical
/// copies and raster fonts, and duplicates.
pub fn font_families() -> Vec<String> {
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::Graphics::Gdi::{
        DEFAULT_CHARSET, EnumFontFamiliesExW, GetDC, LOGFONTW, RASTER_FONTTYPE, ReleaseDC,
        TEXTMETRICW,
    };

    unsafe extern "system" fn collect(
        lf: *const LOGFONTW,
        _tm: *const TEXTMETRICW,
        font_type: u32,
        lparam: LPARAM,
    ) -> i32 {
        if font_type & RASTER_FONTTYPE != 0 {
            return 1;
        }
        // The callback's LOGFONTW is an ENUMLOGFONTEXW; read only the face name.
        let face = unsafe { &(*lf).lfFaceName };
        let mut len = 0;
        while len < face.len() && face[len] != 0 {
            len += 1;
        }
        if len > 0 && face[0] != b'@' as u16 {
            let out = unsafe { &mut *(lparam as *mut Vec<String>) };
            out.push(String::from_utf16_lossy(&face[..len]));
        }
        1
    }

    // SAFETY: the DC is released before returning; `list` outlives the call and the
    // callback writes only through `ptr`, which points at it.
    let dc = unsafe { GetDC(std::ptr::null_mut()) };
    if dc.is_null() {
        return Vec::new();
    }
    let mut list = Box::new(Vec::<String>::new());
    let ptr: *mut Vec<String> = &mut *list;
    let mut lf: LOGFONTW = unsafe { std::mem::zeroed() };
    lf.lfCharSet = DEFAULT_CHARSET;
    unsafe { EnumFontFamiliesExW(dc, &lf, Some(collect), ptr as LPARAM, 0) };
    unsafe { ReleaseDC(std::ptr::null_mut(), dc) };
    let mut out = *list;
    out.sort_by_key(|s| s.to_lowercase());
    out.dedup_by(|a, b| a.to_lowercase() == b.to_lowercase());
    out
}

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// Start `exe` hidden and on its own, so that it outlives us and whoever started us. A job that forbids
/// breaking away refuses that, so it is tried without too.
pub fn spawn_detached(exe: &Path, args: &[&str]) -> Result<()> {
    use std::os::windows::process::CommandExt as _;
    keep_our_output();
    let run = |flags: u32| {
        std::process::Command::new(exe)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(flags)
            .spawn()
    };
    run(DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB)
        .or_else(|_| run(DETACHED_PROCESS))
        .map(|_| ())
        .with_context(|| format!("start {}", exe.display()))
}

/// Whoever started us reads our output until its end. A program we start would hold it open as well, for as long
/// as it runs.
pub fn keep_our_output() {
    use windows_sys::Win32::{
        Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation},
        System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
    };
    for name in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: only changes whether children get the handle; one that is not there is refused.
        unsafe { SetHandleInformation(GetStdHandle(name), HANDLE_FLAG_INHERIT, 0) };
    }
}

/// Without a window of its own, and going on when we end.
pub fn hidden(cmd: &mut std::process::Command) -> &mut std::process::Command {
    use std::os::windows::process::CommandExt as _;
    cmd.creation_flags(CREATE_NO_WINDOW)
}

/// Start a program with its command line exactly as given, hidden.
pub fn spawn_raw(exe: &str, line: &str) -> Result<()> {
    use std::os::windows::process::CommandExt as _;
    std::process::Command::new(exe)
        .raw_arg(line)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .with_context(|| format!("start {exe}"))
}

/// Run one of our own PowerShell scripts, hidden. What it needs to know comes in the environment, so no
/// path can ever be read as code.
pub fn powershell(script: &str, env: &[(&str, &std::ffi::OsStr)]) -> Result<String> {
    use base64::Engine as _;
    use std::os::windows::process::CommandExt as _;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let out = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"])
        .arg(base64::engine::general_purpose::STANDARD.encode(bytes))
        .envs(env.iter().copied())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .context("start Windows PowerShell")?;
    Ok(format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
}

#[cfg(test)]
mod tests {

    #[test]
    fn descendants_end_where_numbers_were_given_out_twice() {
        let tree = |all: &[(u32, u32)]| super::descendants(1, all.iter().copied());
        assert_eq!(tree(&[(2, 1), (3, 2), (4, 1), (9, 8)]), [1, 2, 4, 3]);
        assert_eq!(tree(&[(1, 3), (2, 1), (3, 2)]), [1, 2, 3], "a circle");
        assert_eq!(tree(&[(1, 1), (2, 2)]), [1], "its own parent");
    }

    #[test]
    fn font_families_are_sorted_without_case_and_unique() {
        let fonts = super::font_families();
        assert!(
            fonts.iter().any(|f| f == "Segoe UI"),
            "Segoe UI is installed"
        );
        assert!(
            fonts.iter().all(|f| !f.starts_with('@')),
            "no vertical copies"
        );
        let lower: Vec<String> = fonts.iter().map(|f| f.to_lowercase()).collect();
        let mut sorted = lower.clone();
        sorted.sort();
        assert_eq!(lower, sorted, "sorted without case");
        let mut unique = lower.clone();
        unique.dedup();
        assert_eq!(unique.len(), lower.len(), "no duplicates");
    }
}
