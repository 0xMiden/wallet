//! macOS vault-key storage in the data-protection Keychain.
//!
//! Current format (read and write):
//! - Each encrypt writes the data into a NEW generic-password item in the
//!   data-protection Keychain and returns a handle `mvk1:<id>` that names the item.
//!   `<id>` is 32 lowercase hex characters (16 random bytes). The item is
//!   service `VAULT_KEY_SERVICE`, account `<id>`, accessible only when the Mac is
//!   unlocked and only on this device, not synchronizable, with the access control
//!   `UserPresence` (Touch ID or the account password). A read of the item data
//!   shows the system authentication prompt.
//! - An encrypt never changes an item that exists. JS can encrypt a protector for a
//!   new wallet and then discard it, so the wrapper that is stored now must still
//!   decrypt.
//!
//! Legacy format (read only):
//! - Base64 of `len(2) || ephemeral P-256 public key || nonce(12) || ciphertext || tag(16)`.
//!   The AES-256-GCM key is SHA-256 of the ECDH secret of the ephemeral key and a
//!   Secure Enclave P-256 key (label `SE_KEY_LABEL`). The ECDH shows the system
//!   authentication prompt.
//! - A decrypt of a legacy blob writes the plaintext into a new item, checks it, and
//!   returns its handle as `rewrapped`. JS stores that handle in place of the blob.
//!
//! Cleanup:
//! - Only a decrypt of a handle removes old material. The handle came from JS
//!   storage, so the wallet does not use the legacy blob any more. It deletes the
//!   Secure Enclave key and each vault-key item that is older than the item of the
//!   handle. It keeps newer items, because a wallet set up during the prompt can
//!   own one of them.
//! - `delete_hardware_key` deletes all vault-key items and the Secure Enclave key.
//!
//! The base64 alphabet has no `:`, so a handle and a legacy blob never look the same.

use super::{wipe_bytes, HardwareDecryptResult};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::CFData;
use core_foundation::dictionary::{CFDictionary, CFMutableDictionary};
use core_foundation::error::CFError;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetTypeID, CFArrayGetValueAtIndex};
use core_foundation_sys::base::{kCFAllocatorDefault, CFGetTypeID, CFIndex, CFRelease, CFTypeRef};
use core_foundation_sys::data::{
    CFDataAppendBytes, CFDataCreateMutable, CFDataGetLength, CFDataGetMutableBytePtr, CFDataGetTypeID,
    CFMutableDataRef,
};
use core_foundation_sys::date::{CFDateGetAbsoluteTime, CFDateGetTypeID, CFDateRef};
use core_foundation_sys::dictionary::{CFDictionaryGetTypeID, CFDictionaryGetValue, CFDictionaryRef, CFDictionarySetValue};
use core_foundation_sys::string::{CFStringGetTypeID, CFStringRef};
use log::{info, warn};
use security_framework::access_control::{ProtectionMode, SecAccessControl};
use security_framework::base::Error as SecError;
use security_framework::item::{ItemClass, ItemSearchOptions, KeyClass, Reference, SearchResult};
use security_framework::key::SecKey;
use security_framework_sys::access_control::kSecAccessControlUserPresence;
use security_framework_sys::base::{errSecItemNotFound, SecKeyRef};
use security_framework_sys::item::{
    kSecAttrAccessControl, kSecAttrAccount, kSecAttrKeyClass, kSecAttrKeyClassPrivate, kSecAttrLabel,
    kSecAttrService, kSecAttrSynchronizable, kSecClass, kSecClassGenericPassword, kSecClassKey, kSecMatchLimit,
    kSecMatchLimitAll, kSecReturnAttributes, kSecReturnData, kSecReturnRef, kSecUseAuthenticationContext,
    kSecUseDataProtectionKeychain, kSecValueData,
};
use security_framework_sys::key::SecKeyGetTypeID;
use security_framework_sys::keychain_item::{SecItemAdd, SecItemCopyMatching, SecItemDelete};
use std::os::raw::c_void;
use std::ptr;
use std::sync::Mutex;

use local_auth::LaContext;

/// Label of the legacy Secure Enclave P-256 key. Only decrypt and cleanup use it.
const SE_KEY_LABEL: &str = "Miden Wallet Secure Enclave Key";

/// Keychain service of every vault-key item.
const VAULT_KEY_SERVICE: &str = "com.miden.wallet.vault-key";

/// Keychain label of every vault-key item.
const VAULT_KEY_ITEM_LABEL: &str = "Miden Wallet Vault Key";

/// Version marker of the current handle format.
const HANDLE_PREFIX: &str = "mvk1:";

/// Number of random bytes in an item id.
const ITEM_ID_BYTES: usize = 16;

/// Number of hex characters in an item id.
const ITEM_ID_HEX_LEN: usize = ITEM_ID_BYTES * 2;

/// `errSecInteractionNotAllowed`: the operation needs a prompt, but the query does not allow one.
const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

/// `errSecMissingEntitlement`: the process has no entitlement for the data-protection Keychain.
const ERR_SEC_MISSING_ENTITLEMENT: i32 = -34018;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecAttrCreationDate: CFStringRef;
}

/// A wrapper as JS stores it.
#[derive(Debug, PartialEq, Eq)]
enum Wrapper {
    /// A current-format handle. The value is the item id (the Keychain account).
    Handle(String),
    /// A legacy Secure Enclave ECIES blob, decoded from base64.
    Legacy(Vec<u8>),
}

/// Reads a wrapper strictly. It does no Keychain access.
fn parse_wrapper(encrypted: &str) -> Result<Wrapper, String> {
    if let Some(id) = encrypted.strip_prefix(HANDLE_PREFIX) {
        if !is_item_id(id) {
            return Err("Invalid vault key handle".to_string());
        }
        return Ok(Wrapper::Handle(id.to_string()));
    }
    if encrypted.contains(':') {
        return Err("Unknown vault key wrapper format".to_string());
    }
    let blob = BASE64
        .decode(encrypted)
        .map_err(|e| format!("Invalid base64: {}", e))?;
    Ok(Wrapper::Legacy(blob))
}

/// True when `id` has exactly the form that `new_item_id` makes.
fn is_item_id(id: &str) -> bool {
    id.len() == ITEM_ID_HEX_LEN && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn handle_for(id: &str) -> String {
    format!("{}{}", HANDLE_PREFIX, id)
}

/// Makes a new random item id: 32 lowercase hex characters.
fn new_item_id() -> Result<String, String> {
    let mut bytes = [0u8; ITEM_ID_BYTES];
    getrandom::fill(&mut bytes).map_err(|e| format!("Failed to generate a vault key item id: {}", e))?;
    Ok(bytes.iter().map(|b| format!("{:02x}", b)).collect())
}

/// Hardware security is available on every supported Mac.
///
/// The Keychain write fails with a clear error if the data-protection Keychain is
/// not available, and the caller then uses the password protector.
pub fn is_hardware_security_available() -> Result<bool, String> {
    Ok(true)
}

/// True when a vault-key item or the legacy Secure Enclave key exists.
///
/// This check does not show a prompt. A migrated wallet can have no Secure Enclave
/// key, and a wallet that is not migrated yet has no item, so both count.
///
/// A lookup error gives true. On false, the unlock screen does not try the
/// hardware unlock, and a wallet with no password then cannot unlock. On true with
/// no usable item, the hardware unlock fails and the screen shows its fallback.
pub fn has_hardware_key() -> Result<bool, String> {
    match vault_key_item_status(None) {
        Ok(true) => return Ok(true),
        Ok(false) => {}
        Err(e) => {
            warn!("Vault key item lookup failed, reporting a hardware key: {}", e);
            return Ok(true);
        }
    }
    Ok(get_secure_enclave_key().is_ok())
}

/// Does nothing. Each encrypt makes its own Keychain item, so no key must exist first.
///
/// The command stays because JS calls it when `has_hardware_key` is false.
pub fn generate_hardware_key() -> Result<(), String> {
    info!("generate_hardware_key: no key to generate, each encrypt makes its own Keychain item");
    Ok(())
}

/// Deletes all vault-key items and the legacy Secure Enclave key.
pub fn delete_hardware_key() -> Result<(), String> {
    info!("Deleting all vault key items and the legacy Secure Enclave key");

    let mut first_error: Option<String> = None;

    match list_vault_key_items() {
        Ok(items) => {
            for item in items {
                if let Err(e) = delete_vault_key_item(&item.account) {
                    first_error.get_or_insert(e);
                }
            }
        }
        Err(e) => warn!("Could not list vault key items before the delete: {}", e),
    }

    // Also delete by service only. This removes an item that the list did not return.
    let status = unsafe { SecItemDelete(item_query(Vec::new()).as_concrete_TypeRef()) };
    if status != 0 && status != errSecItemNotFound {
        first_error.get_or_insert(keychain_error("Vault key item delete", status));
    }

    if let Ok(key) = get_secure_enclave_key() {
        if let Err(e) = key.delete() {
            first_error.get_or_insert(format!("Failed to delete Secure Enclave key: {}", e));
        }
    }

    match first_error {
        Some(e) => Err(e),
        None => {
            info!("Vault key items and Secure Enclave key deleted");
            Ok(())
        }
    }
}

/// Stores `data` in a new vault-key item and returns the handle of the item.
///
/// This shows no prompt. The data stays in the Keychain item; the handle has no secret.
pub fn encrypt_with_hardware_key(data: &str) -> Result<String, String> {
    info!("Storing data in a new vault key item");
    let id = store_new_vault_key_item(data.as_bytes())?;
    info!("Vault key item stored");
    Ok(handle_for(&id))
}

/// Decrypts a handle or a legacy blob. Both show the system authentication prompt.
///
/// For a legacy blob, the result can also hold `rewrapped`: the handle of a new item
/// that holds the same plaintext. With `allow_rewrap` false, no new item is made.
pub fn decrypt_with_hardware_key(encrypted: &str, allow_rewrap: bool) -> Result<HardwareDecryptResult, String> {
    match parse_wrapper(encrypted)? {
        Wrapper::Handle(id) => decrypt_handle(&id),
        Wrapper::Legacy(blob) => decrypt_legacy_and_rewrap(&blob, allow_rewrap),
    }
}

fn decrypt_handle(id: &str) -> Result<HardwareDecryptResult, String> {
    info!("Reading vault key item (will prompt for authentication)");
    let bytes = read_vault_key_item(id, None)?;
    let decrypted = String::from_utf8(bytes).map_err(|e| {
        let mut bytes = e.into_bytes();
        wipe_bytes(&mut bytes);
        "Vault key item data is not valid UTF-8".to_string()
    })?;

    // JS gave this handle from its storage, so the older material is not in use.
    remove_superseded_material(id);

    Ok(HardwareDecryptResult { decrypted, rewrapped: None, rewrap_failed: false })
}

fn decrypt_legacy_and_rewrap(blob: &[u8], allow_rewrap: bool) -> Result<HardwareDecryptResult, String> {
    info!("Decrypting legacy Secure Enclave wrapper (will prompt for authentication)");

    if !allow_rewrap {
        // JS used its migration attempts for this app version. The wrapper stays legacy.
        let decrypted = decrypt_legacy(blob, None)?;
        return Ok(HardwareDecryptResult { decrypted, rewrapped: None, rewrap_failed: false });
    }

    // One context for the ECDH and the read-back. The read-back can then use the
    // authentication of the ECDH and show no second prompt.
    let context = LaContext::new();
    if context.is_none() {
        warn!("No LocalAuthentication context; the wrapper stays in the legacy format");
    }

    let decrypted = decrypt_legacy(blob, context.as_ref())?;

    let rewrapped = match rewrap(decrypted.as_bytes(), context.as_ref()) {
        Ok(handle) => {
            info!("Legacy wrapper rewrapped into a vault key item");
            Some(handle)
        }
        Err(e) => {
            // The decrypt itself succeeded. JS keeps the legacy blob and tries again at the next unlock.
            warn!("Could not rewrap the legacy wrapper: {}", e);
            None
        }
    };

    let rewrap_failed = rewrapped.is_none();
    Ok(HardwareDecryptResult { decrypted, rewrapped, rewrap_failed })
}

/// Writes `plaintext` into a new item and checks it. Returns the handle of the item.
///
/// If the check fails, it deletes only the item that it wrote.
fn rewrap(plaintext: &[u8], context: Option<&LaContext>) -> Result<String, String> {
    // JS puts the handle in place of the legacy blob. An item that cannot be read would
    // then lock a wallet that has no password, so only a read-back proves a handle.
    // A read-back without the context of the ECDH shows a second prompt, so without
    // that context no item is made and the wrapper stays in the legacy format.
    let Some(context) = context else {
        return Err("No authentication context for the read-back".to_string());
    };

    let id = store_new_vault_key_item(plaintext)?;

    // Never show a second prompt. If the context cannot read the item without a
    // prompt, the read-back fails with errSecInteractionNotAllowed, and the item is
    // discarded like any other item that is not proven.
    context.set_interaction_not_allowed(true);
    match read_vault_key_item(&id, Some(context)) {
        Ok(mut read_back) => {
            let same = read_back.as_slice() == plaintext;
            wipe_bytes(&mut read_back);
            if same {
                Ok(handle_for(&id))
            } else {
                discard_new_item(&id);
                Err("Read-back of the new vault key item does not match".to_string())
            }
        }
        Err(e) => {
            discard_new_item(&id);
            Err(format!("Read-back of the new vault key item failed: {}", e))
        }
    }
}

fn discard_new_item(id: &str) {
    if let Err(e) = delete_vault_key_item(id) {
        warn!("Could not delete the unchecked vault key item: {}", e);
    }
}

/// The ids of the items that this process made.
///
/// JS stores the handle of a new item, but a write that storage reported in this process
/// can still be lost before it is on disk. If it is lost, the next start reads the older
/// wrapper again. Thus the material that an item replaced is deleted only in a later
/// process, which read the handle of that item from storage after a restart.
static ITEMS_MADE_IN_THIS_PROCESS: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn note_item_made(id: &str) {
    if let Ok(mut made) = ITEMS_MADE_IN_THIS_PROCESS.lock() {
        made.push(id.to_string());
    }
}

/// A lock that cannot be read counts as true, so nothing is deleted.
fn made_in_this_process(id: &str) -> bool {
    match ITEMS_MADE_IN_THIS_PROCESS.lock() {
        Ok(made) => made.iter().any(|made_id| made_id == id),
        Err(_) => true,
    }
}

/// Deletes the legacy Secure Enclave key and each vault-key item older than the item
/// `keep_id`. Best-effort: a failure is logged and never fails the decrypt.
///
/// It deletes nothing while `keep_id` is an item that this process made.
fn remove_superseded_material(keep_id: &str) {
    if made_in_this_process(keep_id) {
        return;
    }

    if let Ok(key) = get_secure_enclave_key() {
        match key.delete() {
            Ok(()) => info!("Deleted the legacy Secure Enclave key"),
            Err(e) => warn!("Could not delete the legacy Secure Enclave key: {}", e),
        }
    }

    let items = match list_vault_key_items() {
        Ok(items) => items,
        Err(e) => {
            warn!("Could not list vault key items for cleanup: {}", e);
            return;
        }
    };

    let Some(keep_created) = items
        .iter()
        .find(|item| item.account == keep_id)
        .and_then(|item| item.created)
    else {
        warn!("The creation date of the current vault key item is unknown; no item is deleted");
        return;
    };

    let mut deleted = 0usize;
    for item in &items {
        if item.account == keep_id {
            continue;
        }
        // Keep an item with no date or a date that is not earlier. A wallet set up
        // during the prompt can own it.
        let older = matches!(item.created, Some(created) if created < keep_created);
        if !older {
            continue;
        }
        match delete_vault_key_item(&item.account) {
            Ok(()) => deleted += 1,
            Err(e) => warn!("Could not delete a superseded vault key item: {}", e),
        }
    }
    if deleted > 0 {
        info!("Deleted {} superseded vault key item(s)", deleted);
    }
}

// ---------------------------------------------------------------------------
// Keychain items
// ---------------------------------------------------------------------------

fn keychain_error(action: &str, status: i32) -> String {
    format!("{} failed: {} (OSStatus {})", action, SecError::from_code(status), status)
}

fn cf_key(key: CFStringRef) -> CFString {
    unsafe { CFString::wrap_under_get_rule(key) }
}

/// Builds a query for vault-key items in the data-protection Keychain, plus `extra`.
fn item_query(extra: Vec<(CFStringRef, CFType)>) -> CFDictionary<CFString, CFType> {
    let mut pairs: Vec<(CFString, CFType)> = unsafe {
        vec![
            (cf_key(kSecClass), CFString::wrap_under_get_rule(kSecClassGenericPassword).as_CFType()),
            (cf_key(kSecAttrService), CFString::new(VAULT_KEY_SERVICE).as_CFType()),
            (cf_key(kSecUseDataProtectionKeychain), CFBoolean::true_value().as_CFType()),
        ]
    };
    pairs.extend(extra.into_iter().map(|(key, value)| (cf_key(key), value)));
    CFDictionary::from_CFType_pairs(&pairs)
}

/// Adds a new vault-key item that holds `data` and returns its id.
fn store_new_vault_key_item(data: &[u8]) -> Result<String, String> {
    let id = new_item_id()?;

    let access_control = SecAccessControl::create_with_protection(
        Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
        kSecAccessControlUserPresence,
    )
    .map_err(|e| format!("Failed to create access control: {}", e))?;

    let secret = SecretCfData::new(data)?;
    let attributes = unsafe {
        item_query(vec![
            (kSecAttrAccount, CFString::new(&id).as_CFType()),
            (kSecAttrLabel, CFString::new(VAULT_KEY_ITEM_LABEL).as_CFType()),
            (kSecAttrAccessControl, access_control.as_CFType()),
            (kSecAttrSynchronizable, CFBoolean::false_value().as_CFType()),
            (kSecValueData, secret.as_cf_type()),
        ])
    };

    let status = unsafe { SecItemAdd(attributes.as_concrete_TypeRef(), ptr::null_mut()) };
    drop(attributes);
    drop(secret);
    if status != 0 {
        return Err(keychain_error("Vault key item write", status));
    }
    note_item_made(&id);

    // Check that the Keychain can find the new item. This shows no prompt.
    // A lookup error is not a refusal: the write status above is the main check.
    match vault_key_item_status(Some(&id)) {
        Ok(true) => Ok(id),
        Ok(false) => Err("The new vault key item is not in the Keychain after the write".to_string()),
        Err(e) => {
            warn!("Could not look up the new vault key item, the write status is the check: {}", e);
            Ok(id)
        }
    }
}

/// Reads the data of the item `id`. Without a context, this shows the system prompt.
fn read_vault_key_item(id: &str, context: Option<&LaContext>) -> Result<Vec<u8>, String> {
    let mut extra = unsafe {
        vec![
            (kSecAttrAccount, CFString::new(id).as_CFType()),
            (kSecReturnData, CFBoolean::true_value().as_CFType()),
            (kSecMatchLimit, CFNumber::from(1i64).as_CFType()),
        ]
    };
    if let Some(context) = context {
        extra.push((unsafe { kSecUseAuthenticationContext }, context.as_cf_type()));
    }
    let query = item_query(extra);

    let mut result: CFTypeRef = ptr::null();
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    if status != 0 {
        if !result.is_null() {
            unsafe { CFRelease(result) };
        }
        let message = if status == errSecItemNotFound {
            "The vault key item is not in the Keychain".to_string()
        } else {
            keychain_error("Vault key item read", status)
        };
        return Err(message);
    }
    if result.is_null() {
        return Err("Vault key item read returned no data".to_string());
    }

    unsafe {
        if CFGetTypeID(result) != CFDataGetTypeID() {
            CFRelease(result);
            return Err("Vault key item read returned no data".to_string());
        }
        let data = CFData::wrap_under_create_rule(result as *const _);
        Ok(data.bytes().to_vec())
    }
}

/// True when an item exists: `id` names one item, `None` means any vault-key item.
///
/// It reads attributes only and never shows a prompt. If the Keychain needs a prompt
/// to show the attributes, the item exists.
fn vault_key_item_status(id: Option<&str>) -> Result<bool, String> {
    let context = LaContext::new();
    if let Some(context) = context.as_ref() {
        context.set_interaction_not_allowed(true);
        let status = attribute_lookup_status(id, Some(context));
        if let Some(exists) = lookup_answer(status) {
            return Ok(exists);
        }
        warn!("{}; retrying without a context", keychain_error("Vault key item lookup", status));
    }
    let status = attribute_lookup_status(id, None);
    lookup_answer(status).ok_or_else(|| keychain_error("Vault key item lookup", status))
}

/// Gives the answer of an attribute lookup status, or `None` for an error.
///
/// errSecMissingEntitlement means that this build (for example an unsigned dev
/// build) cannot use the data-protection Keychain, so it cannot have an item there.
fn lookup_answer(status: i32) -> Option<bool> {
    match status {
        0 | ERR_SEC_INTERACTION_NOT_ALLOWED => Some(true),
        s if s == errSecItemNotFound || s == ERR_SEC_MISSING_ENTITLEMENT => Some(false),
        _ => None,
    }
}

fn attribute_lookup_status(id: Option<&str>, context: Option<&LaContext>) -> i32 {
    let mut extra = unsafe {
        vec![
            (kSecReturnAttributes, CFBoolean::true_value().as_CFType()),
            (kSecMatchLimit, CFNumber::from(1i64).as_CFType()),
        ]
    };
    if let Some(id) = id {
        extra.push((unsafe { kSecAttrAccount }, CFString::new(id).as_CFType()));
    }
    if let Some(context) = context {
        extra.push((unsafe { kSecUseAuthenticationContext }, context.as_cf_type()));
    }
    let query = item_query(extra);

    let mut result: CFTypeRef = ptr::null();
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    if !result.is_null() {
        unsafe { CFRelease(result) };
    }
    status
}

/// Account and creation date (CFAbsoluteTime) of one vault-key item.
struct ItemInfo {
    account: String,
    created: Option<f64>,
}

/// Lists all vault-key items by their attributes. It never shows a prompt.
fn list_vault_key_items() -> Result<Vec<ItemInfo>, String> {
    let context = LaContext::new();
    let mut extra = unsafe {
        vec![
            (kSecReturnAttributes, CFBoolean::true_value().as_CFType()),
            (kSecMatchLimit, CFString::wrap_under_get_rule(kSecMatchLimitAll).as_CFType()),
        ]
    };
    if let Some(context) = context.as_ref() {
        context.set_interaction_not_allowed(true);
        extra.push((unsafe { kSecUseAuthenticationContext }, context.as_cf_type()));
    }
    let query = item_query(extra);

    let mut result: CFTypeRef = ptr::null();
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    if status == errSecItemNotFound {
        if !result.is_null() {
            unsafe { CFRelease(result) };
        }
        return Ok(Vec::new());
    }
    if status != 0 {
        if !result.is_null() {
            unsafe { CFRelease(result) };
        }
        return Err(keychain_error("Vault key item list", status));
    }
    if result.is_null() {
        return Ok(Vec::new());
    }

    let owned = unsafe { CFType::wrap_under_create_rule(result) };
    let mut items = Vec::new();
    unsafe {
        let raw = owned.as_CFTypeRef();
        if CFGetTypeID(raw) == CFArrayGetTypeID() {
            let count = CFArrayGetCount(raw as _);
            for index in 0..count {
                if let Some(item) = item_info(CFArrayGetValueAtIndex(raw as _, index)) {
                    items.push(item);
                }
            }
        } else if let Some(item) = item_info(raw) {
            items.push(item);
        }
    }
    Ok(items)
}

/// Reads the account and creation date of one attribute dictionary.
unsafe fn item_info(value: *const c_void) -> Option<ItemInfo> {
    if value.is_null() || CFGetTypeID(value) != CFDictionaryGetTypeID() {
        return None;
    }
    let dict = value as CFDictionaryRef;

    let account = CFDictionaryGetValue(dict, kSecAttrAccount as *const c_void);
    if account.is_null() || CFGetTypeID(account) != CFStringGetTypeID() {
        return None;
    }
    let account = CFString::wrap_under_get_rule(account as CFStringRef).to_string();

    let date = CFDictionaryGetValue(dict, kSecAttrCreationDate as *const c_void);
    let created = if !date.is_null() && CFGetTypeID(date) == CFDateGetTypeID() {
        Some(CFDateGetAbsoluteTime(date as CFDateRef))
    } else {
        None
    };

    Some(ItemInfo { account, created })
}

fn delete_vault_key_item(account: &str) -> Result<(), String> {
    let query = unsafe { item_query(vec![(kSecAttrAccount, CFString::new(account).as_CFType())]) };
    let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
    if status == 0 || status == errSecItemNotFound {
        Ok(())
    } else {
        Err(keychain_error("Vault key item delete", status))
    }
}

/// A mutable CFData that holds secret bytes. Drop sets the bytes to zero.
struct SecretCfData {
    raw: CFMutableDataRef,
    len: usize,
}

impl SecretCfData {
    fn new(bytes: &[u8]) -> Result<Self, String> {
        let len = bytes.len();
        // A fixed capacity keeps CFData from moving the bytes to a new buffer.
        let raw = unsafe { CFDataCreateMutable(kCFAllocatorDefault, len as CFIndex) };
        if raw.is_null() {
            return Err("Failed to allocate the Keychain value".to_string());
        }
        unsafe { CFDataAppendBytes(raw, bytes.as_ptr(), len as CFIndex) };
        Ok(Self { raw, len })
    }

    /// Returns a retained reference for a query dictionary.
    fn as_cf_type(&self) -> CFType {
        unsafe { CFType::wrap_under_get_rule(self.raw as CFTypeRef) }
    }
}

impl Drop for SecretCfData {
    fn drop(&mut self) {
        unsafe {
            let length = CFDataGetLength(self.raw as _).max(0) as usize;
            let bytes = CFDataGetMutableBytePtr(self.raw);
            if !bytes.is_null() {
                wipe_bytes(std::slice::from_raw_parts_mut(bytes, length.min(self.len)));
            }
            CFRelease(self.raw as CFTypeRef);
        }
    }
}

// ---------------------------------------------------------------------------
// Legacy Secure Enclave ECIES (read only)
// ---------------------------------------------------------------------------

/// Decrypts a legacy blob. The ECDH with the Secure Enclave key shows the prompt.
fn decrypt_legacy(data: &[u8], context: Option<&LaContext>) -> Result<String, String> {
    if data.len() < 2 {
        return Err("Encrypted data too short".to_string());
    }

    // Parse: ephemeral_pubkey_len (2 bytes) || ephemeral_pubkey || nonce || ciphertext || tag
    let pubkey_len = u16::from_be_bytes([data[0], data[1]]) as usize;

    if data.len() < 2 + pubkey_len + 12 + 16 {
        return Err("Encrypted data too short".to_string());
    }

    let ephemeral_pubkey_data = &data[2..2 + pubkey_len];
    let nonce = &data[2 + pubkey_len..2 + pubkey_len + 12];
    let ciphertext_and_tag = &data[2 + pubkey_len + 12..];

    let ciphertext = &ciphertext_and_tag[..ciphertext_and_tag.len() - 16];
    let tag = &ciphertext_and_tag[ciphertext_and_tag.len() - 16..];

    let ephemeral_public_key = import_ec_public_key(ephemeral_pubkey_data)?;

    // The ECDH runs in the Secure Enclave and shows the prompt. First use the key
    // found with the context, so that the ECDH authenticates the context. If that
    // fails for a reason other than a user cancel, use the lookup without a
    // context, which is the path that legacy wallets used before.
    let with_context = match context.map(find_secure_enclave_key_with_context) {
        Some(Ok(key)) => match ecdh_key_exchange(&key, &ephemeral_public_key) {
            Ok(secret) => Some(secret),
            Err(e) if e.cancelled => return Err(e.message),
            Err(e) => {
                warn!("ECDH with the context failed, retrying without a context: {}", e.message);
                None
            }
        },
        Some(Err(e)) => {
            warn!("Secure Enclave key lookup with a context failed, retrying without one: {}", e);
            None
        }
        None => None,
    };
    let mut shared_secret = match with_context {
        Some(secret) => secret,
        None => ecdh_key_exchange(&get_secure_enclave_key()?, &ephemeral_public_key).map_err(|e| e.message)?,
    };
    let mut aes_key = sha256(&shared_secret);
    wipe_bytes(&mut shared_secret);

    let plaintext = aes_gcm_decrypt(&aes_key, nonce, ciphertext, tag);
    wipe_bytes(&mut aes_key);

    String::from_utf8(plaintext?).map_err(|e| {
        let mut bytes = e.into_bytes();
        wipe_bytes(&mut bytes);
        "Decrypted data is not valid UTF-8".to_string()
    })
}

/// Finds the legacy Secure Enclave key. This shows no prompt.
fn get_secure_enclave_key() -> Result<SecKey, String> {
    let mut search = ItemSearchOptions::new();
    search.class(ItemClass::key());
    search.key_class(KeyClass::private());
    search.label(SE_KEY_LABEL);
    search.limit(1i64);
    search.load_refs(true);

    let results = search
        .search()
        .map_err(|e| format!("Secure Enclave key not found (error: {})", e))?;

    for result in results {
        if let SearchResult::Ref(Reference::Key(key)) = result {
            return Ok(key);
        }
    }

    Err("Secure Enclave key not found".to_string())
}

/// Finds the legacy Secure Enclave key in the data-protection Keychain, bound to `context`.
fn find_secure_enclave_key_with_context(context: &LaContext) -> Result<SecKey, String> {
    let pairs: Vec<(CFString, CFType)> = unsafe {
        vec![
            (cf_key(kSecClass), CFString::wrap_under_get_rule(kSecClassKey).as_CFType()),
            (cf_key(kSecAttrKeyClass), CFString::wrap_under_get_rule(kSecAttrKeyClassPrivate).as_CFType()),
            (cf_key(kSecAttrLabel), CFString::new(SE_KEY_LABEL).as_CFType()),
            (cf_key(kSecReturnRef), CFBoolean::true_value().as_CFType()),
            (cf_key(kSecMatchLimit), CFNumber::from(1i64).as_CFType()),
            (cf_key(kSecUseDataProtectionKeychain), CFBoolean::true_value().as_CFType()),
            (cf_key(kSecUseAuthenticationContext), context.as_cf_type()),
        ]
    };
    let query = CFDictionary::from_CFType_pairs(&pairs);

    let mut result: CFTypeRef = ptr::null();
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    if status != 0 {
        if !result.is_null() {
            unsafe { CFRelease(result) };
        }
        return Err(keychain_error("Secure Enclave key lookup", status));
    }
    if result.is_null() {
        return Err("Secure Enclave key lookup returned no key".to_string());
    }
    unsafe {
        if CFGetTypeID(result) != SecKeyGetTypeID() {
            CFRelease(result);
            return Err("Secure Enclave key lookup returned no key".to_string());
        }
        Ok(SecKey::wrap_under_create_rule(result as SecKeyRef))
    }
}

/// An ECDH failure. `cancelled` is true when the user or the system cancelled the prompt.
struct EcdhFailure {
    cancelled: bool,
    message: String,
}

/// True when the error is a cancel of the authentication prompt.
fn is_cancel(error: &CFError) -> bool {
    const ERR_SEC_USER_CANCELED: isize = -128;
    // LAErrorUserCancel, LAErrorSystemCancel, LAErrorAppCancel.
    const LA_CANCEL_CODES: [isize; 3] = [-2, -4, -9];
    let domain = error.domain().to_string();
    let code = error.code();
    (domain == "NSOSStatusErrorDomain" && code == ERR_SEC_USER_CANCELED)
        || (domain == "com.apple.LocalAuthentication" && LA_CANCEL_CODES.contains(&code))
}

/// Perform ECDH key exchange using Security.framework
fn ecdh_key_exchange(private_key: &SecKey, public_key: &SecKey) -> Result<Vec<u8>, EcdhFailure> {
    use core_foundation::error::CFErrorRef;
    use security_framework_sys::key::SecKeyCopyKeyExchangeResult;

    // kSecKeyAlgorithmECDHKeyExchangeStandard
    let algorithm = CFString::new("ecdhKeyExchangeStandard");

    let params = CFDictionary::<CFString, CFType>::from_CFType_pairs(&[]);

    let mut error: CFErrorRef = ptr::null_mut();
    let result = unsafe {
        SecKeyCopyKeyExchangeResult(
            private_key.as_concrete_TypeRef(),
            algorithm.as_concrete_TypeRef(),
            public_key.as_concrete_TypeRef(),
            params.as_concrete_TypeRef(),
            &mut error,
        )
    };

    if !error.is_null() {
        let cf_error = unsafe { CFError::wrap_under_create_rule(error) };
        if !result.is_null() {
            unsafe { CFRelease(result as CFTypeRef) };
        }
        return Err(EcdhFailure {
            cancelled: is_cancel(&cf_error),
            message: format!("ECDH key exchange failed: {}", cf_error),
        });
    }

    if result.is_null() {
        return Err(EcdhFailure { cancelled: false, message: "ECDH key exchange returned null".to_string() });
    }

    let data = unsafe { CFData::wrap_under_create_rule(result) };
    Ok(data.bytes().to_vec())
}

/// Import an EC public key from raw data
fn import_ec_public_key(data: &[u8]) -> Result<SecKey, String> {
    use core_foundation::error::CFErrorRef;
    use security_framework_sys::item::kSecAttrKeyTypeECSECPrimeRandom;
    use security_framework_sys::key::SecKeyCreateWithData;

    let key_data = CFData::from_buffer(data);

    // Create attributes dictionary
    let attrs: CFMutableDictionary<CFString, CFData> = CFMutableDictionary::new();

    // Key type: EC, Key class: public
    unsafe {
        CFDictionarySetValue(
            attrs.as_CFTypeRef() as *mut _,
            security_framework_sys::item::kSecAttrKeyType as *const c_void,
            kSecAttrKeyTypeECSECPrimeRandom as *const c_void,
        );
        CFDictionarySetValue(
            attrs.as_CFTypeRef() as *mut _,
            security_framework_sys::item::kSecAttrKeyClass as *const c_void,
            security_framework_sys::item::kSecAttrKeyClassPublic as *const c_void,
        );
    }

    let mut error: CFErrorRef = ptr::null_mut();
    let key = unsafe {
        SecKeyCreateWithData(key_data.as_concrete_TypeRef(), attrs.as_concrete_TypeRef(), &mut error)
    };

    if !error.is_null() {
        let cf_error = unsafe { CFError::wrap_under_create_rule(error) };
        return Err(format!("Failed to import EC public key: {}", cf_error));
    }

    if key.is_null() {
        return Err("Failed to import EC public key: returned null".to_string());
    }

    Ok(unsafe { SecKey::wrap_under_create_rule(key) })
}

/// SHA-256 hash using CommonCrypto
fn sha256(data: &[u8]) -> [u8; 32] {
    use std::os::raw::c_uint;

    #[link(name = "System", kind = "framework")]
    extern "C" {
        fn CC_SHA256(data: *const u8, len: c_uint, md: *mut u8) -> *mut u8;
    }

    let mut hash = [0u8; 32];
    unsafe {
        CC_SHA256(data.as_ptr(), data.len() as c_uint, hash.as_mut_ptr());
    }
    hash
}

/// AES-256-GCM decryption using CommonCrypto
fn aes_gcm_decrypt(key: &[u8; 32], nonce: &[u8], ciphertext: &[u8], tag: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        use std::os::raw::c_int;

        #[link(name = "System", kind = "framework")]
        extern "C" {
            fn CCCryptorGCMOneshotDecrypt(
                alg: u32,
                key: *const u8,
                keyLength: usize,
                iv: *const u8,
                ivLen: usize,
                aData: *const u8,
                aDataLen: usize,
                dataIn: *const u8,
                dataInLength: usize,
                dataOut: *mut u8,
                tag: *const u8,
                tagLength: usize,
            ) -> c_int;
        }

        const K_CC_ALGORITHM_AES: u32 = 0;

        let mut plaintext = vec![0u8; ciphertext.len()];

        let status = CCCryptorGCMOneshotDecrypt(
            K_CC_ALGORITHM_AES,
            key.as_ptr(),
            key.len(),
            nonce.as_ptr(),
            nonce.len(),
            ptr::null(),
            0,
            ciphertext.as_ptr(),
            ciphertext.len(),
            plaintext.as_mut_ptr(),
            tag.as_ptr(),
            tag.len(),
        );

        if status != 0 {
            wipe_bytes(&mut plaintext);
            return Err(format!(
                "AES-GCM decryption failed (status: {}). Tag mismatch or corrupted data.",
                status
            ));
        }

        Ok(plaintext)
    }
}

// ---------------------------------------------------------------------------
// LocalAuthentication context
// ---------------------------------------------------------------------------

/// A minimal `LAContext` binding through the Objective-C runtime.
///
/// No crate in this app binds LocalAuthentication, so this module sends the few
/// messages it needs with `objc_msgSend`.
mod local_auth {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation_sys::base::CFTypeRef;
    use std::os::raw::{c_char, c_void};

    #[link(name = "LocalAuthentication", kind = "framework")]
    extern "C" {
        static LAErrorDomain: *const c_void;
    }

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
        fn objc_release(object: *mut c_void);
    }

    #[cfg(target_arch = "aarch64")]
    type ObjcBool = bool;
    #[cfg(not(target_arch = "aarch64"))]
    type ObjcBool = i8;

    type SendReturnsObject = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
    type SendReturnsNothing = unsafe extern "C" fn(*mut c_void, *mut c_void);
    type SendWithBool = unsafe extern "C" fn(*mut c_void, *mut c_void, ObjcBool);

    /// An owned `LAContext`. Drop invalidates and releases it.
    pub struct LaContext {
        object: *mut c_void,
    }

    impl LaContext {
        /// Makes a new context, or `None` when the class is not available.
        pub fn new() -> Option<Self> {
            unsafe {
                // Use a symbol of the framework, so that the linker keeps it and the class is loaded.
                let _ = std::ptr::read_volatile(std::ptr::addr_of!(LAErrorDomain));
                let class = objc_getClass(c"LAContext".as_ptr());
                if class.is_null() {
                    return None;
                }
                let send: SendReturnsObject = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                let allocated = send(class, sel_registerName(c"alloc".as_ptr()));
                if allocated.is_null() {
                    return None;
                }
                let object = send(allocated, sel_registerName(c"init".as_ptr()));
                if object.is_null() {
                    return None;
                }
                Some(Self { object })
            }
        }

        /// When true, an operation that needs a prompt fails with errSecInteractionNotAllowed.
        pub fn set_interaction_not_allowed(&self, value: bool) {
            unsafe {
                let send: SendWithBool = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                send(self.object, sel_registerName(c"setInteractionNotAllowed:".as_ptr()), ObjcBool::from(value));
            }
        }

        /// Returns a retained reference for a query dictionary.
        pub fn as_cf_type(&self) -> CFType {
            // CFRetain and CFRelease accept any Objective-C object.
            unsafe { CFType::wrap_under_get_rule(self.object as CFTypeRef) }
        }
    }

    impl Drop for LaContext {
        fn drop(&mut self) {
            unsafe {
                let send: SendReturnsNothing = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                send(self.object, sel_registerName(c"invalidate".as_ptr()));
                objc_release(self.object);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn reads_a_valid_handle() {
        assert_eq!(parse_wrapper(&handle_for(ID)), Ok(Wrapper::Handle(ID.to_string())));
    }

    #[test]
    fn refuses_a_handle_with_a_bad_id() {
        for bad in [
            "mvk1:",
            "mvk1:0123456789abcdef0123456789abcde",
            "mvk1:0123456789abcdef0123456789abcdef0",
            "mvk1:0123456789ABCDEF0123456789ABCDEF",
            "mvk1:0123456789abcdef0123456789abcdeg",
            "mvk1:../0123456789abcdef0123456789ab",
        ] {
            assert_eq!(parse_wrapper(bad), Err("Invalid vault key handle".to_string()), "{}", bad);
        }
    }

    #[test]
    fn refuses_an_unknown_format_with_a_colon() {
        assert_eq!(parse_wrapper("mvk2:abc"), Err("Unknown vault key wrapper format".to_string()));
        assert_eq!(parse_wrapper(":"), Err("Unknown vault key wrapper format".to_string()));
    }

    #[test]
    fn reads_a_legacy_blob_as_base64() {
        let blob = vec![0u8, 65, 1, 2, 3];
        assert_eq!(parse_wrapper(&BASE64.encode(&blob)), Ok(Wrapper::Legacy(blob)));
    }

    #[test]
    fn refuses_text_that_is_not_base64() {
        assert!(parse_wrapper("not base64!").is_err());
    }

    #[test]
    fn makes_a_local_authentication_context() {
        let context = LaContext::new().expect("LAContext class is loaded");
        context.set_interaction_not_allowed(true);
        drop(context.as_cf_type());
    }

    #[test]
    fn makes_ids_of_the_handle_form() {
        let id = new_item_id().expect("random id");
        assert!(is_item_id(&id));
        assert_ne!(id, new_item_id().expect("random id"));
        assert!(matches!(parse_wrapper(&handle_for(&id)), Ok(Wrapper::Handle(_))));
    }
}
