/* opensslv.h - version shim for the wasm32-linux apk-tools build.
 *
 * Part of tools/wasm-apk/evp-shim.  This is NOT OpenSSL.  See README.md.
 * The version is reported as 3.x so apk's apk_openssl.h takes the modern
 * EVP_MD_CTX path and does not pull in LibreSSL compatibility macros.
 */
#ifndef WASM_APK_OPENSSLV_H
#define WASM_APK_OPENSSLV_H

#define OPENSSL_VERSION_NUMBER 0x30000000L
#define OPENSSL_VERSION_TEXT "wasm-apk evp-shim (not OpenSSL)"

#endif
