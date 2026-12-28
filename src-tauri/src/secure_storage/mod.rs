//! Secure storage module - platform-specific hardware security
//!
//! Provides hardware-backed storage of the vault key:
//! - macOS: a generic-password item in the data-protection Keychain with a
//!   user-presence access control (see `macos.rs`). The older Secure Enclave
//!   P-256 wrap is read only and migrates to the Keychain item.
//! - Windows: TPM 2.0 (via NCrypt APIs), not yet implemented
//!
//! Linux is intentionally not supported - users should use the Chrome extension.

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

use crate::ipc_guard::ensure_wallet_webview;
use log::info;
use serde::Serialize;

// SECURITY: every command here is gated to the wallet's own webview. Without the
// guard (and the app ACL manifest that backs it) any page loaded in the dApp-browser
// window could invoke them: `delete_hardware_key` is a bare `SecItemDelete` with no
// biometric prompt, so a single line of site script would destroy the Keychain items
// that hold the vault key — on a Touch-ID-only wallet (no `vault_key_password`)
// that makes the mnemonic, every account auth key, the guardian cold key and the
// derived EVM keys unrecoverable. The encrypt/decrypt pair would likewise be a
// hardware oracle over attacker-supplied wrappers.

/// The result of `decrypt_with_hardware_key`.
///
/// `rewrapped` is a replacement wrapper of the same plaintext in the current format.
/// JS stores it in place of the wrapper it gave. It is absent when the given wrapper
/// is already current or when the rewrap failed.
#[derive(Serialize)]
pub struct HardwareDecryptResult {
    pub decrypted: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rewrapped: Option<String>,
    /// True when a replacement was tried and could not be made. JS reports the failed attempt.
    #[serde(rename = "rewrapFailed", skip_serializing_if = "std::ops::Not::not")]
    pub rewrap_failed: bool,
}

/// Sets each byte to zero. The volatile writes keep the compiler from removing them.
pub(crate) fn wipe_bytes(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// Sets the bytes of a string to zero. Zero bytes are valid UTF-8.
fn wipe_string(value: &mut String) {
    wipe_bytes(unsafe { value.as_mut_vec() });
}

/// Prepare the platform for hardware-backed storage
///
/// On macOS: does nothing. Each encrypt makes its own Keychain item.
/// On Windows: Creates a key in the TPM
#[tauri::command]
pub fn generate_hardware_key(webview: tauri::Webview) -> Result<(), String> {
    ensure_wallet_webview(&webview)?;

    info!("generate_hardware_key called");

    #[cfg(target_os = "macos")]
    return macos::generate_hardware_key();

    #[cfg(target_os = "windows")]
    return windows::generate_hardware_key();

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return Err("Hardware security not supported on this platform".to_string());
}

/// Store data with hardware-backed protection
///
/// On macOS: writes a new Keychain item and returns its handle (no prompt).
/// The plaintext argument is set to zero after use.
#[tauri::command]
pub fn encrypt_with_hardware_key(webview: tauri::Webview, data: String) -> Result<String, String> {
    ensure_wallet_webview(&webview)?;

    info!("encrypt_with_hardware_key called");

    let mut data = data;
    let result = encrypt_on_platform(&data);
    wipe_string(&mut data);
    result
}

fn encrypt_on_platform(data: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    return macos::encrypt_with_hardware_key(data);

    #[cfg(target_os = "windows")]
    return windows::encrypt_with_hardware_key(data);

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = data;
        return Err("Hardware security not supported on this platform".to_string());
    }
}

/// Decrypt a wrapper with the hardware-backed protection
///
/// This will trigger biometric authentication (Touch ID, Windows Hello).
/// Returns the plaintext and, for a legacy wrapper, a replacement wrapper.
///
/// `rewrap: false` tells the platform not to make a replacement wrapper in this call.
/// JS passes it when its migration attempts for this app version are used.
#[tauri::command]
pub fn decrypt_with_hardware_key(
    webview: tauri::Webview,
    encrypted: String,
    rewrap: Option<bool>,
) -> Result<HardwareDecryptResult, String> {
    ensure_wallet_webview(&webview)?;

    info!("decrypt_with_hardware_key called");
    let rewrap = rewrap.unwrap_or(true);

    #[cfg(target_os = "macos")]
    return macos::decrypt_with_hardware_key(&encrypted, rewrap);

    #[cfg(target_os = "windows")]
    return windows::decrypt_with_hardware_key(&encrypted, rewrap);

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return Err("Hardware security not supported on this platform".to_string());
}

/// Delete the hardware-backed storage
///
/// On macOS: deletes every vault-key Keychain item and the legacy Secure Enclave key.
/// Used when resetting the wallet or disabling biometric unlock
#[tauri::command]
pub fn delete_hardware_key(webview: tauri::Webview) -> Result<(), String> {
    ensure_wallet_webview(&webview)?;

    info!("delete_hardware_key called");

    #[cfg(target_os = "macos")]
    return macos::delete_hardware_key();

    #[cfg(target_os = "windows")]
    return windows::delete_hardware_key();

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return Err("Hardware security not supported on this platform".to_string());
}

/// Check if hardware security is available on this platform
///
/// Returns true on macOS and Windows
#[tauri::command]
pub fn is_hardware_security_available(webview: tauri::Webview) -> Result<bool, String> {
    ensure_wallet_webview(&webview)?;

    info!("is_hardware_security_available called");

    #[cfg(target_os = "macos")]
    return macos::is_hardware_security_available();

    #[cfg(target_os = "windows")]
    return windows::is_hardware_security_available();

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return Ok(false);
}

/// Check if hardware-backed protection material exists
///
/// On macOS: true when a vault-key Keychain item or the legacy Secure Enclave key exists.
#[tauri::command]
pub fn has_hardware_key(webview: tauri::Webview) -> Result<bool, String> {
    ensure_wallet_webview(&webview)?;

    info!("has_hardware_key called");

    #[cfg(target_os = "macos")]
    return macos::has_hardware_key();

    #[cfg(target_os = "windows")]
    return windows::has_hardware_key();

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return Ok(false);
}
