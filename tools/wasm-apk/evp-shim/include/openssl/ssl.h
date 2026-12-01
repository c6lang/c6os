/* ssl.h - TLS declarations used by libfetch.
 *
 * Part of tools/wasm-apk/evp-shim.  There is deliberately NO TLS engine here:
 * SSL_library_init() returns 0, so libfetch's fetch_ssl() fails cleanly before
 * using any other symbol.  https:// repositories are reported as unsupported;
 * the local wasm repository uses a plain directory path.
 */
#ifndef WASM_APK_SSL_H
#define WASM_APK_SSL_H

#include "x509.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ssl_st SSL;
typedef struct ssl_ctx_st SSL_CTX;
typedef struct ssl_method_st SSL_METHOD;

#define SSL_VERIFY_NONE 0
#define SSL_VERIFY_PEER 0x01
#define SSL_FILETYPE_PEM 1
#define SSL_MODE_AUTO_RETRY 0x00000004L

#define SSL_ERROR_NONE 0
#define SSL_ERROR_SSL 1
#define SSL_ERROR_WANT_READ 2
#define SSL_ERROR_WANT_WRITE 3
#define SSL_ERROR_WANT_X509_LOOKUP 4
#define SSL_ERROR_SYSCALL 5
#define SSL_ERROR_ZERO_RETURN 6

int SSL_library_init(void);
void SSL_load_error_strings(void);
const SSL_METHOD *SSLv23_client_method(void);

SSL_CTX *SSL_CTX_new(const SSL_METHOD *meth);
void SSL_CTX_free(SSL_CTX *ctx);
long SSL_CTX_set_mode(SSL_CTX *ctx, long mode);
void SSL_CTX_set_verify(SSL_CTX *ctx, int mode,
                        int (*verify_callback)(int, void *));
int SSL_CTX_load_verify_locations(SSL_CTX *ctx, const char *CAfile,
                                  const char *CApath);
int SSL_CTX_set_default_verify_paths(SSL_CTX *ctx);
X509_STORE *SSL_CTX_get_cert_store(SSL_CTX *ctx);
int SSL_CTX_use_certificate_chain_file(SSL_CTX *ctx, const char *file);
int SSL_CTX_use_PrivateKey_file(SSL_CTX *ctx, const char *file, int type);

SSL *SSL_new(SSL_CTX *ctx);
void SSL_free(SSL *ssl);
int SSL_set_fd(SSL *ssl, int fd);
int SSL_set_tlsext_host_name(SSL *ssl, const char *name);
int SSL_connect(SSL *ssl);
int SSL_shutdown(SSL *ssl);
void SSL_set_connect_state(SSL *ssl);
int SSL_get_error(SSL *ssl, int ret);
int SSL_read(SSL *ssl, void *buf, int num);
int SSL_write(SSL *ssl, const void *buf, int num);
X509 *SSL_get_peer_certificate(SSL *ssl);
const char *SSL_get_cipher(SSL *ssl);

#ifdef __cplusplus
}
#endif

#endif
