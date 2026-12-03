//! Android JNI bridge for the native Miden transaction prover.
//!
//! Exports `Java_com_miden_nativeprover_MidenNativeProverPlugin_proveNative`
//! so the Kotlin Capacitor plugin can call into the rayon-backed
//! `LocalTransactionProver` from `miden-client`. The JNI symbol name is
//! fixed by JNI's mangling rules (Java_<package_with_underscores>_<class>_<method>)
//! and matches the Kotlin class at `com.miden.nativeprover.MidenNativeProverPlugin`.
//!
//! Wire format matches the iOS plugin's C ABI path:
//!   input  = serialized `TransactionInputs::to_bytes()`
//!   output = serialized `ProvenTransaction::to_bytes()`
//!
//! Same bytes consumed by `RemoteTransactionProver` and the web-sdk's
//! `JsCallbackTransactionProver` — interchangeable at the SDK boundary.

use jni::JNIEnv;
use jni::objects::{JByteArray, JClass};
use jni::sys::jbyteArray;
use miden_client::transaction::{LocalTransactionProver, ProvenTransaction, TransactionInputs};
use miden_client::utils::{Deserializable, Serializable};

/// JNI entry point. Caller passes input bytes as a Java `byte[]`; on
/// success returns proven-transaction bytes as a new `byte[]`. On any
/// failure throws a Java `RuntimeException` and returns null.
///
/// JNI symbol name `Java_com_miden_nativeprover_MidenNativeProverPlugin_proveNative`
/// is fixed by JNI's symbol-mangling rules — must match the Kotlin
/// declaration `external fun proveNative(input: ByteArray): ByteArray` on
/// the class at `com.miden.nativeprover.MidenNativeProverPlugin`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_miden_nativeprover_MidenNativeProverPlugin_proveNative<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    input: JByteArray<'local>,
) -> jbyteArray {
    // Copy the Java byte[] into a Rust Vec<u8>. `convert_byte_array`
    // does the JNI ↔ Rust copy in one shot; cheap relative to the
    // multi-second prove that follows.
    let input_bytes: Vec<u8> = match env.convert_byte_array(&input) {
        Ok(b) => b,
        Err(e) => {
            let _ = env.throw_new("java/lang/RuntimeException", format!("JNI input read: {e}"));
            return std::ptr::null_mut();
        }
    };

    let inputs = match TransactionInputs::read_from_bytes(&input_bytes) {
        Ok(i) => i,
        Err(e) => {
            let _ = env.throw_new(
                "java/lang/RuntimeException",
                format!("input bytes did not decode as TransactionInputs: {e}"),
            );
            return std::ptr::null_mut();
        }
    };

    // The rayon-backed prover spawns its own thread pool via the `concurrent`
    // feature, so this call blocks the calling JNI thread while rayon does the
    // real work. `prove` is synchronous as of miden-client 0.16 — it used to
    // return a future that had to be driven by `futures_executor::block_on`,
    // and the prove was always CPU-bound (no async I/O) so the executor was
    // only ever a driver. Mirrors web-sdk's `crates/mobile-prover`.
    // `LocalTransactionProver::default()`, not `new(ProvingOptions::default())`:
    // 0.17 dropped `ProvingOptions` from this crate, and default() tracks the
    // client's hash function the same way the iOS C ABI prover does.
    let prover = LocalTransactionProver::default();
    let proven: ProvenTransaction = match prover.prove(inputs) {
        Ok(p) => p,
        Err(e) => {
            let _ = env.throw_new(
                "java/lang/RuntimeException",
                format!("prover rejected the transaction: {e}"),
            );
            return std::ptr::null_mut();
        }
    };

    let serialized = proven.to_bytes();
    match env.byte_array_from_slice(&serialized) {
        Ok(arr) => arr.into_raw(),
        Err(e) => {
            let _ = env.throw_new(
                "java/lang/RuntimeException",
                format!("JNI output write: {e}"),
            );
            std::ptr::null_mut()
        }
    }
}

mod falcon;

fn clear_secret(bytes: &mut [u8]) {
    for byte in bytes {
        // Do not let the compiler remove the wipe of a native copy about to leave scope.
        unsafe { std::ptr::write_volatile(byte, 0) }
    }
}

fn falcon_output(env: &mut JNIEnv<'_>, output: Option<&[u8]>) -> jbyteArray {
    if let Some(bytes) = output {
        if let Ok(array) = env.byte_array_from_slice(bytes) {
            return array.into_raw();
        }
    }
    let _ = env.throw_new(
        "java/lang/IllegalArgumentException",
        "Falcon key operation failed",
    );
    std::ptr::null_mut()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_miden_wallet_HotKeyPlugin_generateFalconSecret<'local>(
    mut env: JNIEnv<'local>,
    _plugin: jni::objects::JObject<'local>,
) -> jbyteArray {
    let mut output = [0; miden_client::crypto::rpo_falcon512::SK_LEN];
    let success = falcon::generate_secret(&mut output);
    let result = falcon_output(&mut env, success.then_some(&output));
    clear_secret(&mut output);
    result
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_miden_wallet_HotKeyPlugin_falconPublicKey<'local>(
    mut env: JNIEnv<'local>,
    _plugin: jni::objects::JObject<'local>,
    secret: JByteArray<'local>,
) -> jbyteArray {
    let Ok(mut secret) = env.convert_byte_array(secret) else {
        return falcon_output(&mut env, None);
    };
    let mut output = [0; miden_client::crypto::rpo_falcon512::PK_LEN];
    let success = falcon::public_key(&secret, &mut output);
    clear_secret(&mut secret);
    falcon_output(&mut env, success.then_some(&output))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_miden_wallet_HotKeyPlugin_signFalcon<'local>(
    mut env: JNIEnv<'local>,
    _plugin: jni::objects::JObject<'local>,
    secret: JByteArray<'local>,
    message: JByteArray<'local>,
) -> jbyteArray {
    let Ok(message) = env.convert_byte_array(message) else {
        return falcon_output(&mut env, None);
    };
    let Ok(mut secret) = env.convert_byte_array(secret) else {
        return falcon_output(&mut env, None);
    };
    let mut output = [0; falcon::SIGNATURE_LEN];
    let success = falcon::sign(&secret, &message, &mut output);
    clear_secret(&mut secret);
    falcon_output(&mut env, success.then_some(&output))
}
