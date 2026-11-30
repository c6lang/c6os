/* evp.h - EVP digest compatibility surface for the wasm32-linux apk-tools build.
 *
 * Part of tools/wasm-apk/evp-shim.  MD5/SHA1/SHA256/SHA512 in shim.c are
 * independent implementations verified against published test vectors; RSA
 * signatures are NOT implemented (EVP_VerifyFinal always fails, PEM public-key
 * loading always returns NULL).  apk is therefore used with --allow-untrusted
 * against a local wasm-only repository.
 */
#ifndef WASM_APK_EVP_H
#define WASM_APK_EVP_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#ifdef __cplusplus
extern "C" {
#endif

#define EVP_MAX_MD_SIZE 64
#define EVP_MD_CTX_FLAG_ONESHOT 0x0001

/* Digest NIDs, matching OpenSSL's values. */
#define NID_undef 0
#define NID_md5 4
#define NID_sha1 64
#define NID_dsa 116
#define NID_sha256 672
#define NID_sha512 673

typedef struct evp_md_st EVP_MD;
typedef struct evp_md_ctx_st EVP_MD_CTX;
typedef struct evp_pkey_st EVP_PKEY;

const EVP_MD *EVP_md5(void);
const EVP_MD *EVP_sha1(void);
const EVP_MD *EVP_sha256(void);
const EVP_MD *EVP_sha512(void);
const EVP_MD *EVP_md_null(void);
const EVP_MD *EVP_get_digestbynid(int nid);
int EVP_MD_size(const EVP_MD *md);

EVP_MD_CTX *EVP_MD_CTX_new(void);
void EVP_MD_CTX_free(EVP_MD_CTX *ctx);
int EVP_MD_CTX_size(const EVP_MD_CTX *ctx);
void EVP_MD_CTX_set_flags(EVP_MD_CTX *ctx, int flags);

int EVP_DigestInit_ex(EVP_MD_CTX *ctx, const EVP_MD *type, void *engine);
int EVP_DigestUpdate(EVP_MD_CTX *ctx, const void *data, size_t count);
int EVP_DigestFinal_ex(EVP_MD_CTX *ctx, unsigned char *md, unsigned int *size);
int EVP_Digest(const void *data, size_t count, unsigned char *md,
               unsigned int *size, const EVP_MD *type, void *engine);

/* Signature verification: no RSA implementation in this shim. */
int EVP_VerifyFinal(EVP_MD_CTX *ctx, const unsigned char *sigbuf,
                    unsigned int siglen, EVP_PKEY *pkey);
void EVP_PKEY_free(EVP_PKEY *pkey);

void EVP_cleanup(void);

#ifdef __cplusplus
}
#endif

#endif
