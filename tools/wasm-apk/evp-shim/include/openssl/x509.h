/* x509.h - X.509 declarations used by libfetch.
 *
 * Part of tools/wasm-apk/evp-shim.  No certificate parsing or verification is
 * implemented: TLS cannot work in this guest because the host has no TCP
 * stack, so libfetch's HTTPS path fails before any X.509 object is created.
 * The declarations exist so the unmodified libfetch sources compile.
 */
#ifndef WASM_APK_X509_H
#define WASM_APK_X509_H

#include <stddef.h>
#include "evp.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct x509_st X509;
typedef struct x509_name_st X509_NAME;
typedef struct x509_name_entry_st X509_NAME_ENTRY;
typedef struct x509_store_st X509_STORE;
typedef struct x509_lookup_st X509_LOOKUP;
typedef struct x509_lookup_method_st X509_LOOKUP_METHOD;

#define X509_FILETYPE_PEM 1
#define X509_V_FLAG_CRL_CHECK 0x4
#define X509_V_FLAG_CRL_CHECK_ALL 0x8

/* Modern OpenSSL has X509_check_host; libfetch's openssl-compat.c then compiles
 * to nothing (this build does not compile it at all). */
#define X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT 0x1
#define X509_CHECK_FLAG_NO_WILDCARDS 0x2
#define X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS 0x4
#define X509_CHECK_FLAG_MULTI_LABEL_WILDCARDS 0x8
#define X509_CHECK_FLAG_SINGLE_LABEL_SUBDOMAINS 0x10

X509_NAME *X509_get_subject_name(X509 *x);
X509_NAME *X509_get_issuer_name(X509 *x);
char *X509_NAME_oneline(X509_NAME *name, char *buf, int size);
void X509_free(X509 *x);
int X509_check_host(X509 *x, const char *chk, size_t chklen,
                    unsigned int flags, char **peername);

X509_LOOKUP_METHOD *X509_LOOKUP_file(void);
X509_LOOKUP *X509_STORE_add_lookup(X509_STORE *store, X509_LOOKUP_METHOD *meth);
int X509_load_crl_file(X509_LOOKUP *ctx, const char *file, int type);
void X509_STORE_set_flags(X509_STORE *store, unsigned long flags);

#ifdef __cplusplus
}
#endif

#endif
