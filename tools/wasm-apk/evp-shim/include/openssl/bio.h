/* bio.h - BIO compatibility surface (no I/O is implemented). */
#ifndef WASM_APK_BIO_H
#define WASM_APK_BIO_H

#include <stdio.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct bio_st BIO;

#define BIO_CLOSE 0x01

BIO *BIO_new_fp(FILE *stream, int close_flag);
void BIO_free(BIO *bio);

#ifdef __cplusplus
}
#endif

#endif
