//! This PC's Tailscale address, and Windows' word when an address changes.

use std::{net::Ipv4Addr, sync::Arc};

use tokio::sync::Notify;
use windows_sys::Win32::{
    Foundation::HANDLE,
    NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses,
        IP_ADAPTER_ADDRESSES_LH, MIB_NOTIFICATION_TYPE, MIB_UNICASTIPADDRESS_ROW, NotifyUnicastIpAddressChange,
    },
    Networking::WinSock::{AF_INET, SOCKADDR_IN},
};

/// The addresses Tailscale gives: `100.64.0.0/10`.
pub fn is_tailscale(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

/// The address of the Tailscale adapter, or None while Tailscale is off or not there.
pub fn tailscale() -> Option<Ipv4Addr> {
    const FLAGS: u32 = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size = 16 * 1024u32;
    for _ in 0..3 {
        // `u64` aligns the buffer for the structures in it.
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        let first = buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        // SAFETY: `buf` holds `size` writable bytes, and `size` says so.
        match unsafe { GetAdaptersAddresses(AF_INET as u32, FLAGS, std::ptr::null(), first, &mut size) } {
            // SAFETY: the call filled the list, which lies in `buf` as a whole.
            0 => return unsafe { find(first) },
            111 => {} // too small; `size` now says how much it takes
            _ => return None,
        }
    }
    None
}

/// # Safety
/// `adapter` starts a list as `GetAdaptersAddresses` fills it.
unsafe fn find(mut adapter: *const IP_ADAPTER_ADDRESSES_LH) -> Option<Ipv4Addr> {
    // SAFETY: every pointer followed is one of the list's own, null at its end.
    unsafe {
        while let Some(a) = adapter.as_ref() {
            adapter = a.Next;
            if !text(a.Description).contains("tailscale") {
                continue;
            }
            let mut unicast = a.FirstUnicastAddress;
            while let Some(u) = unicast.as_ref() {
                unicast = u.Next;
                if u.Address.lpSockaddr.as_ref().is_some_and(|sa| sa.sa_family == AF_INET) {
                    let sin = &*u.Address.lpSockaddr.cast::<SOCKADDR_IN>();
                    let ip = Ipv4Addr::from(sin.sin_addr.S_un.S_addr.to_ne_bytes());
                    if is_tailscale(ip) {
                        return Some(ip);
                    }
                }
            }
        }
    }
    None
}

/// # Safety
/// `ptr` is null or a NUL-terminated wide string.
unsafe fn text(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    // SAFETY: as promised above, it ends with a NUL.
    let wide = unsafe {
        let len = (0..).take_while(|i| *ptr.add(*i) != 0).count();
        std::slice::from_raw_parts(ptr, len)
    };
    String::from_utf16_lossy(wide).to_ascii_lowercase()
}

/// Rings the bell whenever an address of this PC comes, goes or changes, for as long as the process lives.
pub fn watch(bell: Arc<Notify>) {
    unsafe extern "system" fn rang(bell: *const core::ffi::c_void, _: *const MIB_UNICASTIPADDRESS_ROW, _: MIB_NOTIFICATION_TYPE) {
        // SAFETY: the bell handed over below is never taken back once Windows accepted it.
        unsafe { &*bell.cast::<Notify>() }.notify_one();
    }
    let bell = Arc::into_raw(bell);
    let mut handle: HANDLE = std::ptr::null_mut();
    // SAFETY: `bell` stays alive for good, and `handle` is a valid out-pointer.
    let failed = unsafe { NotifyUnicastIpAddressChange(AF_INET, Some(rang), bell.cast(), 0, &mut handle) };
    if failed != 0 {
        // SAFETY: Windows did not take it, so it is still only ours.
        unsafe {
            if !handle.is_null() {
                CancelMibChangeNotify2(handle);
            }
            drop(Arc::from_raw(bell));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_tailscale_s_own_addresses_count() {
        assert!(is_tailscale(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(is_tailscale(Ipv4Addr::new(100, 127, 255, 254)));
        for no in [[100, 63, 0, 1], [100, 128, 0, 1], [192, 168, 0, 2], [127, 0, 0, 1]] {
            assert!(!is_tailscale(no.into()));
        }
        // Whatever this PC has, asking is safe.
        assert!(tailscale().is_none_or(is_tailscale));
    }
}
