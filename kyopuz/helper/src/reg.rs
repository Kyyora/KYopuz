//! The few registry values we read and write, all under the current user.

use anyhow::{Result, bail};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// One text value of `HKCU\<subkey>`, or None when there is none.
pub fn read_string(subkey: &str, name: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, RegCloseKey, RegOpenKeyExW, RegQueryValueExW,
    };
    let sub = wide(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: HKCU is a well-known root; `sub` is NUL-terminated and `hkey` a valid out-pointer.
    if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ, &mut hkey) } != 0 {
        return None;
    }
    let name_w = wide(name);
    let mut ty = 0u32;
    let mut len = 0u32;
    // SAFETY: `hkey` is open for KEY_READ; null data asks only for the type and size.
    let rc = unsafe {
        RegQueryValueExW(
            hkey,
            name_w.as_ptr(),
            std::ptr::null(),
            &mut ty,
            std::ptr::null_mut(),
            &mut len,
        )
    };
    if rc != 0 || len == 0 {
        // SAFETY: `hkey` came from a successful RegOpenKeyExW.
        unsafe { RegCloseKey(hkey) };
        return None;
    }
    let mut buf = vec![0u16; len.div_ceil(2) as usize];
    // SAFETY: `buf` holds `len` bytes; `hkey` is still open.
    let rc = unsafe {
        RegQueryValueExW(
            hkey,
            name_w.as_ptr(),
            std::ptr::null(),
            &mut ty,
            buf.as_mut_ptr() as *mut u8,
            &mut len,
        )
    };
    // SAFETY: `hkey` came from a successful RegOpenKeyExW and is closed once.
    unsafe { RegCloseKey(hkey) };
    if rc != 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf).trim_end_matches('\0').to_string())
}
/// Write the text `name` = `data` under `HKCU\<subkey>`.
pub fn write_string(subkey: &str, name: &str, data: &str) -> Result<()> {
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
        RegCreateKeyExW, RegSetValueExW,
    };

    let sub_w = wide(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    let mut disposition = 0u32;
    // SAFETY: valid pointers to owned buffers; HKCU is a well-known root.
    let rc = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            sub_w.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            std::ptr::null(),
            &mut hkey,
            &mut disposition,
        )
    };
    if rc != 0 {
        bail!("RegCreateKeyExW(HKCU\\{subkey}) failed with code {rc}");
    }
    let name_w = wide(name);
    let data_w = wide(data);
    // SAFETY: `hkey` is open for KEY_SET_VALUE; the buffer is a NUL-terminated string
    // and its byte length is what REG_SZ wants.
    let rc = unsafe {
        RegSetValueExW(
            hkey,
            name_w.as_ptr(),
            0,
            REG_SZ,
            data_w.as_ptr() as *const u8,
            (data_w.len() * 2) as u32,
        )
    };
    // SAFETY: `hkey` came from a successful RegCreateKeyExW and is closed exactly once.
    unsafe { RegCloseKey(hkey) };
    if rc != 0 {
        bail!("RegSetValueExW({name}) failed with code {rc}");
    }
    Ok(())
}
/// Delete one value of ours.
pub fn delete_value(subkey: &str, name: &str) {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteKeyValueW};
    // SAFETY: HKCU is a well-known root; both names are NUL-terminated and outlive the call.
    unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, wide(subkey).as_ptr(), wide(name).as_ptr()) };
}
/// Delete a key of ours with all in it.
pub fn delete_tree(subkey: &str) {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteTreeW};
    let sub_w = wide(subkey);
    // SAFETY: HKCU is a well-known root; `sub_w` is a valid NUL-terminated buffer.
    unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, sub_w.as_ptr()) };
}
