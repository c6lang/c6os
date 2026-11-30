/* err.h - OpenSSL error queue stubs. */
#ifndef WASM_APK_ERR_H
#define WASM_APK_ERR_H

#include <stdio.h>

#ifdef __cplusplus
extern "C" {
#endif

void ERR_print_errors_fp(FILE *fp);

#ifdef __cplusplus
}
#endif

#endif
