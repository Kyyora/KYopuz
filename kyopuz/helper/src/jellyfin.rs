//! A Jellyfin login, read only to find the lyric files that lie beside a server's songs.
//!
//! It is the one the phone bridge of the program before this one saved in Windows' credential store. Without
//! it nothing is asked. The server must be the very one Kopuz plays from.

use std::ffi::c_void;

use serde::Deserialize;
use serde_json::Value;
use windows_sys::Win32::Security::Credentials::{CRED_TYPE_GENERIC, CREDENTIALW, CredFree, CredReadW};

const SAVED_AS: &str = "KYopuz/jellyfin-bridge";

#[derive(Clone, Deserialize)]
pub struct Login {
    pub url: String,
    pub user_id: String,
    pub token: String,
}

/// The saved login, if Jellyfin is the active source in `GetSources`' answer and it is for that server.
pub fn active_login(sources: &Value) -> Option<Login> {
    let active = sources["sources"].as_array()?.iter().find(|s| s["active"] == true)?;
    if active["service"]["id"] != "jellyfin" {
        return None;
    }
    let server = active["detail"].as_str()?;
    serde_json::from_str::<Login>(&saved(SAVED_AS)?).ok().filter(|l| same_server(server, &l.url))
}

fn same_server(a: &str, b: &str) -> bool {
    let bare = |u: &str| u.trim().trim_end_matches('/').to_ascii_lowercase();
    bare(a).starts_with("http") && bare(a) == bare(b)
}

fn saved(target: &str) -> Option<String> {
    let name = target.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let mut ptr: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: `name` is a NUL-terminated wide string that outlives the call, and `ptr` is a valid
    // out-pointer. On success CredReadW hands back an owned CREDENTIALW freed below with CredFree.
    let ok = unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) };
    if ok == 0 || ptr.is_null() {
        return None;
    }
    // SAFETY: CredReadW returned success, so `ptr` points at a live CREDENTIALW.
    let cred = unsafe { &*ptr };
    let size = cred.CredentialBlobSize as usize;
    let out = if size == 0 || cred.CredentialBlob.is_null() {
        String::new()
    } else {
        // SAFETY: the blob is `size` readable bytes owned by the credential.
        let bytes = unsafe { std::slice::from_raw_parts(cred.CredentialBlob, size) };
        String::from_utf8(bytes.to_vec()).unwrap_or_default()
    };
    // SAFETY: `ptr` came from CredReadW and is freed exactly once, here.
    unsafe { CredFree(ptr as *const c_void) };
    Some(out)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_login_is_only_for_its_own_server() {
        assert!(same_server("http://LOCALHOST:8096/", "http://localhost:8096"));
        assert!(!same_server("http://localhost:8097", "http://localhost:8096"));
        assert!(!same_server("", ""));
        assert!(active_login(&serde_json::json!({"sources": [{"active": true, "service": {"id": "local"}}]})).is_none());
    }
}
