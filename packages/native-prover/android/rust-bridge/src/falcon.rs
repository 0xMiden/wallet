use miden_client::Word;
use miden_client::crypto::rpo_falcon512::SecretKey;
use miden_client::utils::{Deserializable, Serializable};

pub(crate) const PUBLIC_KEY_LEN: usize = 897;
pub(crate) const SECRET_KEY_LEN: usize = 1281;
pub(crate) const SIGNATURE_LEN: usize = 1524;
const WORD_LEN: usize = 32;

pub(crate) fn generate_secret(mut output: &mut [u8]) -> bool {
    if output.len() != SECRET_KEY_LEN {
        return false;
    }
    SecretKey::new().write_into(&mut output);
    true
}

pub(crate) fn public_key(secret: &[u8], mut output: &mut [u8]) -> bool {
    if secret.len() != SECRET_KEY_LEN || output.len() != PUBLIC_KEY_LEN {
        return false;
    }
    let Ok(key) = SecretKey::read_from_bytes(secret) else {
        return false;
    };
    (&key.public_key()).write_into(&mut output);
    true
}

pub(crate) fn sign(secret: &[u8], message: &[u8], mut output: &mut [u8]) -> bool {
    if secret.len() != SECRET_KEY_LEN || message.len() != WORD_LEN || output.len() != SIGNATURE_LEN
    {
        return false;
    }
    let (Ok(key), Ok(word)) = (
        SecretKey::read_from_bytes(secret),
        Word::read_from_bytes(message),
    ) else {
        return false;
    };
    key.sign(word).write_into(&mut output);
    true
}

// Only the native Swift caller calls these functions. It provides live, non-overlapping buffers.
#[cfg(target_os = "ios")]
mod ios {
    use super::*;

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn miden_falcon_generate(output: *mut u8) -> bool {
        if output.is_null() {
            return false;
        }
        generate_secret(unsafe { core::slice::from_raw_parts_mut(output, SECRET_KEY_LEN) })
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn miden_falcon_public_key(secret: *const u8, output: *mut u8) -> bool {
        if secret.is_null() || output.is_null() {
            return false;
        }
        public_key(
            unsafe { core::slice::from_raw_parts(secret, SECRET_KEY_LEN) },
            unsafe { core::slice::from_raw_parts_mut(output, PUBLIC_KEY_LEN) },
        )
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn miden_falcon_sign(
        secret: *const u8,
        message: *const u8,
        output: *mut u8,
    ) -> bool {
        if secret.is_null() || message.is_null() || output.is_null() {
            return false;
        }
        sign(
            unsafe { core::slice::from_raw_parts(secret, SECRET_KEY_LEN) },
            unsafe { core::slice::from_raw_parts(message, WORD_LEN) },
            unsafe { core::slice::from_raw_parts_mut(output, SIGNATURE_LEN) },
        )
    }
}

#[cfg(test)]
mod tests {
    use miden_client::auth::{AuthSecretKey, PublicKey, Signature, SigningInputs};

    use super::*;

    #[test]
    fn signs_the_same_raw_wire_format_as_the_sdk() {
        let mut secret = [0; SECRET_KEY_LEN];
        assert!(generate_secret(&mut secret));
        let mut public = [0; PUBLIC_KEY_LEN];
        assert!(public_key(&secret, &mut public));
        let message = [0x1b; WORD_LEN];
        let mut raw_signature = [0; SIGNATURE_LEN];
        assert!(sign(&secret, &message, &mut raw_signature));
        let word = SigningInputs::Blind(Word::read_from_bytes(&message).unwrap()).to_commitment();
        let sdk_key = AuthSecretKey::read_from_bytes(&[&[2], secret.as_slice()].concat()).unwrap();
        assert_eq!(&sdk_key.public_key().to_bytes()[1..], public.as_slice());
        assert_eq!(
            &sdk_key.sign(word).to_bytes()[1..],
            raw_signature.as_slice()
        );
        let public = PublicKey::read_from_bytes(&[&[2], public.as_slice()].concat()).unwrap();
        let signature =
            Signature::read_from_bytes(&[&[2], raw_signature.as_slice()].concat()).unwrap();
        assert!(public.verify(word, signature));
        assert!(!sign(&secret, &[0xff; WORD_LEN], &mut raw_signature));
        assert!(!public_key(
            &secret[..SECRET_KEY_LEN - 1],
            &mut [0; PUBLIC_KEY_LEN]
        ));
    }
}
