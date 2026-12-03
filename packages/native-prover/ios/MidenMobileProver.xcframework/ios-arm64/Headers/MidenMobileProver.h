#ifndef MIDEN_MOBILE_PROVER_H
#define MIDEN_MOBILE_PROVER_H

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

// Status codes returned by `miden_prove_transaction`. Mirror of the
// `Status` enum in miden-mobile-prover.
//
//   0  = Ok        — `*output_written` is the number of bytes written to
//                    `output_buf_ptr`.
//  -1  = BadInput  — input bytes did not decode as TransactionInputs.
//  -2  = ProveFailed — the prover rejected the input (malformed/invalid tx).
//  -3  = BufferTooSmall — `*output_written` is the required size; reallocate
//                         and retry.

int32_t miden_prove_transaction(
    const uint8_t* input_ptr,
    size_t input_len,
    uint8_t* output_buf_ptr,
    size_t output_buf_cap,
    size_t* output_written
);

// Raw Falcon-512 private key (1281 bytes), public key (897 bytes), message (32
// bytes) and signature (1524 bytes), in the Miden SDK serialization.
bool miden_falcon_generate(uint8_t* output);
bool miden_falcon_public_key(const uint8_t* secret, uint8_t* output);
bool miden_falcon_sign(const uint8_t* secret, const uint8_t* message, uint8_t* output);

#ifdef __cplusplus
}
#endif

#endif
