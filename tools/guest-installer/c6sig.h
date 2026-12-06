/* c6sig.h — c6os-app/1 package signature verification (docs §8).
 *
 * Implements docs/c6os-wasm-linux-app.md §8 (c6os-app signatures) and §0.2
 * (the `c6os-app/1` container): parse a package tar (optionally gzip-wrapped),
 * read its first member `manifest.json`, canonicalise it per §8.1, verify the
 * ed25519 signatures in `signatures[]` against the trust store
 * (`<trust_dir>/<keyId>.pub`, missing file = untrusted; `<revoked_dir>/<keyId>`
 * present = revoked), and check every artifact's sha256/size.
 *
 * Ed25519 (RFC 8032) VERIFY ONLY.  The implementation is written from the
 * RFC and the well-known public-domain arithmetic layout (5 x 51-bit limbs,
 * extended twisted-Edwards coordinates); it derives the curve constants at
 * run time from p = 2^255-19 and performs no secret-key operation, so its
 * variable-time scalar multiplication is safe for signature verification.
 * There is no keygen and no sign path by design: only the verifier ships in
 * the guest.  Attribution note: the field/point formulas are the standard
 * public-domain ones (ref10, ed25519-donna, tweetnacl lineage, RFC 8032
 * appendix); no code was copied, the arithmetic is a direct transcription of
 * the published formulas.
 *
 * The canonical-JSON + digest rule is byte-for-byte the one in
 * tools/c6app-manifest.mjs (SIGNING.md §2/§3): keys sorted by UTF-8 bytes, no
 * whitespace, shortest round-trip decimals, top-level `signatures` removed,
 * then `artifact <format>|<path>|<sha256>|<size>` lines.  `c6os-verify --json`
 * prints `canonical` and `digest` so the two implementations can be diffed.
 *
 * No dependencies beyond a C11 libc (stdio for reading the trust store,
 * malloc).  Self-contained: SHA-256, SHA-512, Ed25519, JSON, ustar and
 * DEFLATE/gzip all live in c6sig.c.
 *
 * Build: see Makefile in this directory (`make c6sig c6os-verify`).
 *
 * Not thread-safe on first use: c6sig_init() derives the curve constants into
 * static storage.  The verify entry points call it themselves; call it once
 * up front if you verify from several threads.
 */
#ifndef C6SIG_H
#define C6SIG_H

#include <stddef.h>
#include <stdint.h>

/* Error codes.  Values that exist in Linux errno.h keep the kernel number so
 * the guest installer can pipe them straight into strerror(); -ENOSIG is the
 * §8.4 name for "policy requires a signature, the package has none". */
#define C6SIG_EKEYREJECTED (-129) /* -EKEYREJECTED: invalid/unknown/revoked key */
#define C6SIG_ENOSIG       (-128) /* policy requires a signature, none present */
#define C6SIG_EBADMSG      (-74)  /* -EBADMSG: malformed/digest/size mismatch */
#define C6SIG_ENOTSUP      (-95)  /* -EOPNOTSUPP: unsupported format/alg/number */
#define C6SIG_EINVAL       (-22)  /* -EINVAL: bad argument in the caller */
#define C6SIG_ENOMEM       (-12)  /* -ENOMEM */
#define C6SIG_EPOLICY      (-1)   /* unknown signature-policy value (§8.3) */
#define C6SIG_ENOENT       (-2)   /* -ENOENT: missing file/member */
#define C6SIG_EIO          (-5)   /* -EIO: short/overlong file read */

#define C6SIG_OK 0

/* Signature policies, docs §8.3. */
enum {
	C6SIG_POLICY_REQUIRE = 0,        /* production default: no valid sig -> ENOSIG */
	C6SIG_POLICY_ALLOW_UNSIGNED = 1, /* dev: unsigned is accepted (caller records
	                                    verified:false, insecure:true) */
	C6SIG_POLICY_STRICT = 2          /* every signature must be trusted and
	                                    unrevoked, and >= 1 publisher */
};

#define C6SIG_DEFAULT_TRUST_DIR "/etc/c6os/trust.d"
#define C6SIG_DEFAULT_REVOKED_DIR "/etc/c6os/revoked.d"
#define C6SIG_CONTAINER_FORMAT "c6os-app/1"
#define C6SIG_MANIFEST_NAME "manifest.json"
#define C6SIG_MAX_MANIFEST (4u * 1024u * 1024u)  /* §0.2 keeps it small */
#define C6SIG_MAX_UNPACKED (512u * 1024u * 1024u) /* gzip bomb ceiling */
#define C6SIG_MAX_REASON 1024

/* Outcome details for the guest installer's manifest record.  All strings are
 * NUL-terminated and owned by the struct. */
struct c6sig_info {
	char digest[65];      /* hex sha256 of the canonical manifest + artifact block */
	char key_id[33];      /* hex keyId of the signature that verified, "" if unsigned */
	char role[16];        /* its role (publisher/repository/distro/"" ) */
	char alg[16];         /* "ed25519" */
	char app_name[128];   /* manifest app.name */
	char app_version[64]; /* manifest app.version (empty if numeric/absent) */
	int signed_ok;        /* 1 = at least one signature verified */
	int unsigned_ok;      /* 1 = accepted with no signature (allow-unsigned) */
	int insecure;         /* 1 = allow-unsigned accepted something unverified */
	unsigned long n_artifacts;   /* artifacts[] length */
	unsigned long n_signatures;  /* signatures[] length as shipped */
};

/* Derive the curve constants.  Idempotent; called by the verify entry points. */
void c6sig_init(void);

/* Verify one package.  `tar` is the raw package image: a ustar tar, a
 * gzip-compressed ustar tar (auto-detected by the 1f 8b magic), or a bare
 * `manifest.json` (the tooling form; artifact bytes cannot be checked there).
 * `n` is its byte length.  `trust_dir`/`revoked_dir` may be NULL for the
 * defaults above (and if `revoked_dir` is NULL the sibling `revoked.d` of
 * `trust_dir` is used).  Returns C6SIG_OK (0) or a negative C6SIG_E*.
 * `reason` receives a human-readable explanation that always names the keyId,
 * algorithm and cause on signature failures (docs §8.4). */
int c6sig_verify_package(const uint8_t *tar, size_t n, const char *trust_dir,
			 const char *revoked_dir, int policy, char *reason,
			 size_t reason_len);

/* Same, plus the outcome details (optional out-param, may be NULL). */
int c6sig_verify_package_ex(const uint8_t *tar, size_t n, const char *trust_dir,
			    const char *revoked_dir, int policy,
			    struct c6sig_info *info, char *reason,
			    size_t reason_len);

/* Error/policy names, for CLI and manifest text. */
const char *c6sig_errname(int rc);        /* "EKEYREJECTED" / "EBADMSG" / ... */
const char *c6sig_strerror(int rc);       /* one-line description */
const char *c6sig_policy_name(int policy);/* "require" / "allow-unsigned" / "strict" */
int c6sig_policy_from_name(const char *name); /* -1 if unknown */

/* Primitives, exported for the host test suite and other tools. */
void c6sig_sha256(const void *data, size_t len, uint8_t out[32]);
void c6sig_sha512(const void *data, size_t len, uint8_t out[64]);
int c6sig_ed25519_verify(const uint8_t sig[64], const void *msg, size_t msg_len,
			 const uint8_t pub[32]); /* 0 ok, -1 bad */
int c6sig_b64_decode(const char *in, uint8_t *out, size_t out_cap, size_t *out_len);
size_t c6sig_b64_encode(const uint8_t *in, size_t n, char *out, size_t out_cap);
void c6sig_hex(const uint8_t *in, size_t n, char *out); /* out: 2n+1 bytes */

/* Canonical manifest digest (docs §8.1) for a manifest buffer, without needing
 * a whole package: fills `digest` with 64 hex chars.  Returns 0 or a negative
 * C6SIG_E*.  Exposed so the Node signer can be cross-checked byte for byte. */
int c6sig_manifest_digest(const uint8_t *manifest, size_t n, char digest[65],
			  char *reason, size_t reason_len);

/* Same, and hand back the canonical UTF-8 text the digest is taken over:
 * `*canonical` receives a malloc'd NUL-terminated copy (caller frees) when
 * `canonical` is not NULL.  This is the exact byte sequence `c6os-verify
 * --json` reports as `canonical`. */
int c6sig_canonical(const uint8_t *manifest, size_t n, char **canonical,
		    char digest[65], char *reason, size_t reason_len);

/* gzip (RFC 1952) -> raw DEFLATE (RFC 1951) inflate.  `*out` is malloc'd and
 * NUL-terminated (one spare byte, not counted in `*out_n`).  Returns 0 or a
 * negative C6SIG_E*.  Exported because the installer also unpacks packages. */
int c6sig_gunzip(const uint8_t *gz, size_t n, uint8_t **out, size_t *out_n);
int c6sig_is_gzip(const void *p, size_t n); /* 1 if the 1f 8b magic is present */

#endif /* C6SIG_H */