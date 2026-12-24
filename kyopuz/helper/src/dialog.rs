//! The few windows this program shows itself: Windows' own task dialog, for installing and removing.

use std::{
    ffi::c_void,
    ptr::{null, null_mut},
    sync::{Arc, Mutex},
};

use anyhow::{Result, anyhow};
use windows_sys::{
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW},
        UI::{
            Controls::{
                TASKDIALOG_BUTTON, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TDCBF_CANCEL_BUTTON, TDF_ALLOW_DIALOG_CANCELLATION,
                TDF_CALLBACK_TIMER, TDF_SHOW_PROGRESS_BAR, TDF_USE_HICON_MAIN, TDF_SIZE_TO_CONTENT, TDM_CLICK_BUTTON, TDM_SET_ELEMENT_TEXT, TDM_SET_PROGRESS_BAR_MARQUEE,
                TDM_SET_MARQUEE_PROGRESS_BAR, TDM_SET_PROGRESS_BAR_POS, TDN_CREATED, TDN_TIMER,
            },
            WindowsAndMessaging::{LoadIconW, MB_ICONINFORMATION, MessageBoxW, SendMessageW},
        },
    },
    core::HRESULT,
};

use crate::setup::Told;

const CANCEL: i32 = 2;
const YES: i32 = 100;
/// `TDE_CONTENT`
const CONTENT: usize = 0;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

type Show = unsafe extern "system" fn(*const TASKDIALOGCONFIG, *mut i32, *mut i32, *mut i32) -> HRESULT;

/// The task dialog, looked up when needed: only the Windows library our manifest asks for has it.
fn show(config: &TASKDIALOGCONFIG) -> Option<(i32, bool)> {
    // SAFETY: both names are NUL-terminated; the library stays loaded for the life of the program.
    let found = unsafe { GetProcAddress(LoadLibraryW(wide("comctl32.dll").as_ptr()), c"TaskDialogIndirect".as_ptr().cast()) }?;
    // SAFETY: this is the documented signature of TaskDialogIndirect.
    let run: Show = unsafe { std::mem::transmute(found) };
    let (mut button, mut ticked) = (0, 0);
    // SAFETY: `config` and all it points to live until the dialog has closed; the outputs are ours.
    let hr = unsafe { run(config, &mut button, null_mut(), &mut ticked) };
    (hr >= 0).then_some((button, ticked != 0))
}

fn blank(title: &[u16], head: &[u16], text: &[u16]) -> TASKDIALOGCONFIG {
    // SAFETY: this configuration is a plain structure for which all zeros means "not used".
    let mut c: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
    c.cbSize = size_of::<TASKDIALOGCONFIG>() as u32;
    // SAFETY: null asks for this program's own module, whose first resource is its icon.
    c.hInstance = unsafe { GetModuleHandleW(null()) };
    c.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_USE_HICON_MAIN | TDF_SIZE_TO_CONTENT;
    // SAFETY: a numbered resource is passed as a pointer of that number.
    let icon = unsafe { LoadIconW(c.hInstance, std::ptr::without_provenance(1)) };
    c.Anonymous1 = TASKDIALOGCONFIG_0 { hMainIcon: icon };
    c.pszWindowTitle = title.as_ptr();
    c.pszMainInstruction = head.as_ptr();
    c.pszContent = text.as_ptr();
    c.dwCommonButtons = TDCBF_CANCEL_BUTTON;
    c
}

/// A question with one yes and one tick box. The tick when it is yes, else None.
pub fn ask(head: &str, text: &str, yes: &str, tick: &str) -> Option<bool> {
    let (title, head, text, yes, tick) = (wide("KYopuz"), wide(head), wide(text), wide(yes), wide(tick));
    let buttons = [TASKDIALOG_BUTTON { nButtonID: YES, pszButtonText: yes.as_ptr() }];
    let mut c = blank(&title, &head, &text);
    c.cButtons = 1;
    c.pButtons = buttons.as_ptr();
    c.nDefaultButton = YES;
    c.pszVerificationText = tick.as_ptr();
    let (button, ticked) = show(&c)?;
    (button == YES).then_some(ticked)
}

struct Work {
    told: Told,
    shown: Mutex<(String, i32)>,
    done: Arc<Mutex<Option<Result<()>>>>,
}

/// Runs `job` on its own thread and shows how far it is. Cancel ends the program; a pack is only ever used
/// once it is complete, so nothing half done is left in use.
pub fn work(head: &str, job: impl FnOnce(&dyn Fn(&str, Option<f64>)) -> Result<()> + Send + 'static) -> Result<()> {
    let told: Told = Told::default();
    let done: Arc<Mutex<Option<Result<()>>>> = Arc::default();
    let (tell, end) = (told.clone(), done.clone());
    let thread = std::thread::spawn(move || {
        let result = job(&|what, share| *tell.lock().unwrap() = (what.to_string(), share));
        *end.lock().unwrap() = Some(result);
    });
    let work = Work { told, shown: Mutex::new((String::new(), -1)), done };
    let (title, head, text) = (wide("KYopuz"), wide(head), wide(" \n"));
    let mut c = blank(&title, &head, &text);
    c.dwFlags |= TDF_SHOW_PROGRESS_BAR | TDF_CALLBACK_TIMER;
    c.pfCallback = Some(tick);
    c.lpCallbackData = &raw const work as isize;
    let shown = show(&c);
    if shown.is_some() && work.done.lock().unwrap().is_none() {
        std::process::exit(1);
    }
    let _ = thread.join();
    let result = work.done.lock().unwrap().take();
    result.unwrap_or_else(|| Err(anyhow!("the installation stopped unexpectedly")))
}

unsafe extern "system" fn tick(hwnd: HWND, what: i32, _: WPARAM, _: LPARAM, data: isize) -> HRESULT {
    // SAFETY: `data` is the `Work` in `work`'s frame, which waits for the dialog.
    let work = unsafe { &*(data as *const Work) };
    // SAFETY: `hwnd` is the live dialog this callback is for; strings passed live through each call.
    let send = |msg: i32, w: usize, l: isize| unsafe { SendMessageW(hwnd, msg as u32, w, l) };
    if what == TDN_CREATED {
        send(TDM_SET_MARQUEE_PROGRESS_BAR, 1, 0);
        send(TDM_SET_PROGRESS_BAR_MARQUEE, 1, 0);
    } else if what == TDN_TIMER {
        if work.done.lock().unwrap().is_some() {
            send(TDM_CLICK_BUTTON, CANCEL as usize, 0);
            return 0;
        }
        let (text, share) = work.told.lock().unwrap().clone();
        let mut shown = work.shown.lock().unwrap();
        let at = share.map_or(-1, |s| (s * 100.0) as i32);
        if at != shown.1 {
            if (at < 0) != (shown.1 < 0) {
                send(TDM_SET_MARQUEE_PROGRESS_BAR, usize::from(at < 0), 0);
                send(TDM_SET_PROGRESS_BAR_MARQUEE, usize::from(at < 0), 0);
            }
            if at >= 0 {
                send(TDM_SET_PROGRESS_BAR_POS, at as usize, 0);
            }
            shown.1 = at;
        }
        if text != shown.0 {
            send(TDM_SET_ELEMENT_TEXT, CONTENT, wide(&text).as_ptr() as *const c_void as isize);
            shown.0 = text;
        }
    }
    0
}

pub fn sorry(head: &str, text: &str) {
    let text = wide(&format!("{head}\n\n{text}"));
    // SAFETY: both strings are NUL-terminated and live through the call.
    unsafe { MessageBoxW(null_mut(), text.as_ptr(), wide("KYopuz").as_ptr(), MB_ICONINFORMATION) };
}
