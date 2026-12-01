/* crypto.h - init/cleanup stubs for the wasm32-linux apk-tools build. */
#ifndef WASM_APK_CRYPTO_H
#define WASM_APK_CRYPTO_H

#include "opensslv.h"

#ifdef __cplusplus
extern "C" {
#endif

void OpenSSL_add_all_algorithms(void);
void CRYPTO_cleanup_all_ex_data(void);

#ifdef __cplusplus
}
#endif

#endif
