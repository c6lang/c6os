/* pem.h - PEM surface (public-key loading is not implemented). */
#ifndef WASM_APK_PEM_H
#define WASM_APK_PEM_H

#include "bio.h"
#include "evp.h"

#ifdef __cplusplus
extern "C" {
#endif

EVP_PKEY *PEM_read_bio_PUBKEY(BIO *bp, EVP_PKEY **x, void *cb, void *u);

#ifdef __cplusplus
}
#endif

#endif
