/* c6sig.c — self-contained c6os-app/1 package verification (docs §8).
 *
 * Contents, in order:
 *   §1  SHA-256 / SHA-512 (FIPS 180-4)
 *   §2  base64 / hex helpers
 *   §3  Ed25519 verification, RFC 8032 §5.1.7 (verify only)
 *   §4  JSON reader (RFC 8259, strict UTF-8, last duplicate key wins)
 *   §5  canonical JSON writer (§8.1: byte-sorted keys, shortest decimals)
 *   §6  manifest digest preimage (§8.1, byte-identical to SIGNING.md §3)
 *   §7  ustar reader and gzip/DEFLATE inflate
 *   §8  trust store (.pub anchors, revoked.d) and policy (require/allow-unsigned/strict)
 *   §9  c6sig_verify_package(): container -> digest -> signatures -> artifacts
 *
 * Portability: C11 + libc only.  No `long double`, no `__int128` except in the
 * Ed25519 field arithmetic (GCC/Clang on x86-64; a -DC6SIG_NO_INT128 build is
 * possible by swapping fe51_mul for a 3-limb fallback, not shipped because the
 * guest target is x86-64).
 *
 * Nothing here is derived from libsodium/OpenSSL source: the SHA compression
 * functions are the FIPS 180-4 pseudocode, the Ed25519 field/point formulas
 * are the published ones (ref10 / ed25519-donna / RFC 8032 appendix), and the
 * canonical JSON rule is the prose in docs/c6os-wasm-linux-app.md §8.1.
 */
#include "c6sig.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

/* ------------------------------------------------------------------------- */
/* §0 small helpers                                                          */
/* ------------------------------------------------------------------------- */

static void set_reason(char *reason, size_t cap, const char *fmt, ...);

static void *xmalloc(size_t n)
{
	void *p = malloc(n ? n : 1);
	return p;
}

static char *xstrdup(const char *s)
{
	size_t n = strlen(s);
	char *p = xmalloc(n + 1);
	if (p)
		memcpy(p, s, n + 1);
	return p;
}

static size_t c6sig_min(size_t a, size_t b) { return a < b ? a : b; }

const char *c6sig_errname(int rc)
{
	switch (rc) {
	case C6SIG_OK: return "OK";
	case C6SIG_EKEYREJECTED: return "EKEYREJECTED";
	case C6SIG_ENOSIG: return "ENOSIG";
	case C6SIG_EBADMSG: return "EBADMSG";
	case C6SIG_ENOTSUP: return "ENOTSUP";
	case C6SIG_EINVAL: return "EINVAL";
	case C6SIG_ENOMEM: return "ENOMEM";
	case C6SIG_EPOLICY: return "EPOLICY";
	case C6SIG_ENOENT: return "ENOENT";
	case C6SIG_EIO: return "EIO";
	default: return "EUNKNOWN";
	}
}

/* "-EKEYREJECTED" form, used to prefix reason strings like the Node CLI does. */
const char *c6sig_strerror(int rc)
{
	switch (rc) {
	case C6SIG_OK: return "-none-";
	case C6SIG_EKEYREJECTED:
		return "-EKEYREJECTED: invalid, unknown or revoked signing key";
	case C6SIG_ENOSIG:
		return "-ENOSIG: the package carries no signature but the policy requires one";
	case C6SIG_EBADMSG:
		return "-EBADMSG: manifest digest, artifact bytes, size or container bytes disagree";
	case C6SIG_ENOTSUP:
		return "-ENOTSUP: unsupported container form, artifact format or algorithm";
	case C6SIG_EINVAL: return "-EINVAL: bad argument";
	case C6SIG_ENOMEM: return "-ENOMEM: out of memory";
	case C6SIG_EPOLICY: return "-EPOLICY: unknown signature-policy value";
	case C6SIG_ENOENT: return "-ENOENT: missing file or tar member";
	case C6SIG_EIO: return "-EIO: short read";
	default: return "-EUNKNOWN: unknown error";
	}
}

const char *c6sig_policy_name(int policy)
{
	switch (policy) {
	case C6SIG_POLICY_REQUIRE: return "require";
	case C6SIG_POLICY_ALLOW_UNSIGNED: return "allow-unsigned";
	case C6SIG_POLICY_STRICT: return "strict";
	default: return "unknown";
	}
}

int c6sig_policy_from_name(const char *name)
{
	if (!name)
		return -1;
	if (strcmp(name, "require") == 0)
		return C6SIG_POLICY_REQUIRE;
	if (strcmp(name, "allow-unsigned") == 0)
		return C6SIG_POLICY_ALLOW_UNSIGNED;
	if (strcmp(name, "strict") == 0)
		return C6SIG_POLICY_STRICT;
	return -1;
}

/* ------------------------------------------------------------------------- */
/* §1 SHA-256 / SHA-512 (FIPS 180-4)                                         */
/* ------------------------------------------------------------------------- */

#define ROR32(x, n) (((x) >> (n)) | ((x) << (32 - (n))))
#define ROL32(x, n) (((x) << (n)) | ((x) >> (32 - (n))))
#define ROR64(x, n) (((x) >> (n)) | ((x) << (64 - (n))))

static const uint32_t sha256_k[64] = {
	0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
	0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
	0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
	0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
	0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
	0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
	0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
	0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
	0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
	0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
	0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
	0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
	0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
	0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
	0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
	0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static void sha256_block(uint32_t h[8], const uint8_t blk[64])
{
	uint32_t w[64], a, b, c, d, e, f, g, k, t1, t2;
	int i;

	for (i = 0; i < 16; i++)
		w[i] = ((uint32_t)blk[i * 4] << 24) | ((uint32_t)blk[i * 4 + 1] << 16) |
		       ((uint32_t)blk[i * 4 + 2] << 8) | (uint32_t)blk[i * 4 + 3];
	for (i = 16; i < 64; i++) {
		uint32_t s0 = ROR32(w[i - 15], 7) ^ ROR32(w[i - 15], 18) ^ (w[i - 15] >> 3);
		uint32_t s1 = ROR32(w[i - 2], 17) ^ ROR32(w[i - 2], 19) ^ (w[i - 2] >> 10);
		w[i] = w[i - 16] + s0 + w[i - 7] + s1;
	}
	a = h[0]; b = h[1]; c = h[2]; d = h[3];
	e = h[4]; f = h[5]; g = h[6]; k = h[7];
	for (i = 0; i < 64; i++) {
		uint32_t S1 = ROR32(e, 6) ^ ROR32(e, 11) ^ ROR32(e, 25);
		uint32_t ch = (e & f) ^ ((~e) & g);
		uint32_t S0 = ROR32(a, 2) ^ ROR32(a, 13) ^ ROR32(a, 22);
		uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
		t1 = k + S1 + ch + sha256_k[i] + w[i];
		t2 = S0 + maj;
		k = g; g = f; f = e; e = d + t1;
		d = c; c = b; b = a; a = t1 + t2;
	}
	h[0] += a; h[1] += b; h[2] += c; h[3] += d;
	h[4] += e; h[5] += f; h[6] += g; h[7] += k;
}

struct sha256_ctx {
	uint32_t h[8];
	uint64_t len;
	uint8_t buf[64];
	size_t have;
};

static void sha256_init(struct sha256_ctx *c)
{
	static const uint32_t iv[8] = {
		0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
		0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
	};
	memcpy(c->h, iv, sizeof iv);
	c->len = 0;
	c->have = 0;
}

static void sha256_update(struct sha256_ctx *c, const void *data, size_t n)
{
	const uint8_t *p = data;

	c->len += n;
	while (n > 0) {
		size_t take = c6sig_min(n, 64 - c->have);
		memcpy(c->buf + c->have, p, take);
		c->have += take;
		p += take;
		n -= take;
		if (c->have == 64) {
			sha256_block(c->h, c->buf);
			c->have = 0;
		}
	}
}

static void sha256_final(struct sha256_ctx *c, uint8_t out[32])
{
	uint8_t pad[72];
	size_t padlen;
	uint64_t bits = c->len * 8;
	int i;

	memset(pad, 0, sizeof pad);
	pad[0] = 0x80;
	padlen = (c->have < 56) ? (56 - c->have) : (120 - c->have);
	sha256_update(c, pad, padlen);
	for (i = 0; i < 8; i++)
		pad[i] = (uint8_t)(bits >> (56 - i * 8));
	sha256_update(c, pad, 8);
	for (i = 0; i < 8; i++) {
		out[i * 4] = (uint8_t)(c->h[i] >> 24);
		out[i * 4 + 1] = (uint8_t)(c->h[i] >> 16);
		out[i * 4 + 2] = (uint8_t)(c->h[i] >> 8);
		out[i * 4 + 3] = (uint8_t)c->h[i];
	}
}

void c6sig_sha256(const void *data, size_t len, uint8_t out[32])
{
	struct sha256_ctx c;
	sha256_init(&c);
	sha256_update(&c, data, len);
	sha256_final(&c, out);
}

static const uint64_t sha512_k[80] = {
	0x428a2f98d728ae22ULL, 0x7137449123ef65cdULL, 0xb5c0fbcfec4d3b2fULL,
	0xe9b5dba58189dbbcULL, 0x3956c25bf348b538ULL, 0x59f111f1b605d019ULL,
	0x923f82a4af194f9bULL, 0xab1c5ed5da6d8118ULL, 0xd807aa98a3030242ULL,
	0x12835b0145706fbeULL, 0x243185be4ee4b28cULL, 0x550c7dc3d5ffb4e2ULL,
	0x72be5d74f27b896fULL, 0x80deb1fe3b1696b1ULL, 0x9bdc06a725c71235ULL,
	0xc19bf174cf692694ULL, 0xe49b69c19ef14ad2ULL, 0xefbe4786384f25e3ULL,
	0x0fc19dc68b8cd5b5ULL, 0x240ca1cc77ac9c65ULL, 0x2de92c6f592b0275ULL,
	0x4a7484aa6ea6e483ULL, 0x5cb0a9dcbd41fbd4ULL, 0x76f988da831153b5ULL,
	0x983e5152ee66dfabULL, 0xa831c66d2db43210ULL, 0xb00327c898fb213fULL,
	0xbf597fc7beef0ee4ULL, 0xc6e00bf33da88fc2ULL, 0xd5a79147930aa725ULL,
	0x06ca6351e003826fULL, 0x142929670a0e6e70ULL, 0x27b70a8546d22ffcULL,
	0x2e1b21385c26c926ULL, 0x4d2c6dfc5ac42aedULL, 0x53380d139d95b3dfULL,
	0x650a73548baf63deULL, 0x766a0abb3c77b2a8ULL, 0x81c2c92e47edaee6ULL,
	0x92722c851482353bULL, 0xa2bfe8a14cf10364ULL, 0xa81a664bbc423001ULL,
	0xc24b8b70d0f89791ULL, 0xc76c51a30654be30ULL, 0xd192e819d6ef5218ULL,
	0xd69906245565a910ULL, 0xf40e35855771202aULL, 0x106aa07032bbd1b8ULL,
	0x19a4c116b8d2d0c8ULL, 0x1e376c085141ab53ULL, 0x2748774cdf8eeb99ULL,
	0x34b0bcb5e19b48a8ULL, 0x391c0cb3c5c95a63ULL, 0x4ed8aa4ae3418acbULL,
	0x5b9cca4f7763e373ULL, 0x682e6ff3d6b2b8a3ULL, 0x748f82ee5defb2fcULL,
	0x78a5636f43172f60ULL, 0x84c87814a1f0ab72ULL, 0x8cc702081a6439ecULL,
	0x90befffa23631e28ULL, 0xa4506cebde82bde9ULL, 0xbef9a3f7b2c67915ULL,
	0xc67178f2e372532bULL, 0xca273eceea26619cULL, 0xd186b8c721c0c207ULL,
	0xeada7dd6cde0eb1eULL, 0xf57d4f7fee6ed178ULL, 0x06f067aa72176fbaULL,
	0x0a637dc5a2c898a6ULL, 0x113f9804bef90daeULL, 0x1b710b35131c471bULL,
	0x28db77f523047d84ULL, 0x32caab7b40c72493ULL, 0x3c9ebe0a15c9bebcULL,
	0x431d67c49c100d4cULL, 0x4cc5d4becb3e42b6ULL, 0x597f299cfc657e2aULL,
	0x5fcb6fab3ad6faecULL, 0x6c44198c4a475817ULL,
};

static void sha512_block(uint64_t h[8], const uint8_t blk[128])
{
	uint64_t w[80], a, b, c, d, e, f, g, k, t1, t2;
	int i;

	for (i = 0; i < 16; i++) {
		w[i] = 0;
		for (int j = 0; j < 8; j++)
			w[i] = (w[i] << 8) | blk[i * 8 + j];
	}
	for (i = 16; i < 80; i++) {
		uint64_t s0 = ROR64(w[i - 15], 1) ^ ROR64(w[i - 15], 8) ^ (w[i - 15] >> 7);
		uint64_t s1 = ROR64(w[i - 2], 19) ^ ROR64(w[i - 2], 61) ^ (w[i - 2] >> 6);
		w[i] = w[i - 16] + s0 + w[i - 7] + s1;
	}
	a = h[0]; b = h[1]; c = h[2]; d = h[3];
	e = h[4]; f = h[5]; g = h[6]; k = h[7];
	for (i = 0; i < 80; i++) {
		uint64_t S1 = ROR64(e, 14) ^ ROR64(e, 18) ^ ROR64(e, 41);
		uint64_t ch = (e & f) ^ ((~e) & g);
		uint64_t S0 = ROR64(a, 28) ^ ROR64(a, 34) ^ ROR64(a, 39);
		uint64_t maj = (a & b) ^ (a & c) ^ (b & c);
		t1 = k + S1 + ch + sha512_k[i] + w[i];
		t2 = S0 + maj;
		k = g; g = f; f = e; e = d + t1;
		d = c; c = b; b = a; a = t1 + t2;
	}
	h[0] += a; h[1] += b; h[2] += c; h[3] += d;
	h[4] += e; h[5] += f; h[6] += g; h[7] += k;
}

struct sha512_ctx {
	uint64_t h[8];
	uint64_t len;
	uint8_t buf[128];
	size_t have;
};

static void sha512_init(struct sha512_ctx *c)
{
	static const uint64_t iv[8] = {
		0x6a09e667f3bcc908ULL, 0xbb67ae8584caa73bULL,
		0x3c6ef372fe94f82bULL, 0xa54ff53a5f1d36f1ULL,
		0x510e527fade682d1ULL, 0x9b05688c2b3e6c1fULL,
		0x1f83d9abfb41bd6bULL, 0x5be0cd19137e2179ULL,
	};
	memcpy(c->h, iv, sizeof iv);
	c->len = 0;
	c->have = 0;
}

static void sha512_update(struct sha512_ctx *c, const void *data, size_t n)
{
	const uint8_t *p = data;

	c->len += n;
	while (n > 0) {
		size_t take = c6sig_min(n, 128 - c->have);
		memcpy(c->buf + c->have, p, take);
		c->have += take;
		p += take;
		n -= take;
		if (c->have == 128) {
			sha512_block(c->h, c->buf);
			c->have = 0;
		}
	}
}

static void sha512_final(struct sha512_ctx *c, uint8_t out[64])
{
	uint8_t pad[144];
	size_t padlen;
	uint64_t bits = c->len * 8; /* length in bits mod 2^64 is plenty here */
	int i;

	memset(pad, 0, sizeof pad);
	pad[0] = 0x80;
	/* SHA-512's length field is 128 bits, so the zero padding runs to byte 112
	 * of the final block and the low 64 bits of the length go in pad[8..15]. */
	padlen = (c->have < 112) ? (112 - c->have) : (240 - c->have);
	sha512_update(c, pad, padlen);
	memset(pad, 0, 16);
	for (i = 0; i < 8; i++)
		pad[8 + i] = (uint8_t)(bits >> (56 - i * 8));
	sha512_update(c, pad, 16);
	for (i = 0; i < 8; i++)
		for (int j = 0; j < 8; j++)
			out[i * 8 + j] = (uint8_t)(c->h[i] >> (56 - j * 8));
}

void c6sig_sha512(const void *data, size_t len, uint8_t out[64])
{
	struct sha512_ctx c;
	sha512_init(&c);
	sha512_update(&c, data, len);
	sha512_final(&c, out);
}

/* ------------------------------------------------------------------------- */
/* §2 base64 / hex                                                           */
/* ------------------------------------------------------------------------- */

static int b64_val(int ch)
{
	if (ch >= 'A' && ch <= 'Z') return ch - 'A';
	if (ch >= 'a' && ch <= 'z') return ch - 'a' + 26;
	if (ch >= '0' && ch <= '9') return ch - '0' + 52;
	if (ch == '+' || ch == '-') return 62;
	if (ch == '/' || ch == '_') return 63;
	return -1;
}

/* Lenient like Buffer.from(s, 'base64'): whitespace is skipped, '=' stops the
 * stream, stray trailing bits are ignored.  Returns 0, or -1 on overflow. */
int c6sig_b64_decode(const char *in, uint8_t *out, size_t out_cap, size_t *out_len)
{
	size_t n = 0;
	uint32_t acc = 0;
	int bits = 0;

	if (!in || !out || !out_len)
		return -1;
	for (const char *p = in; *p; p++) {
		int v;
		if (*p == '=')
			break;
		if (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')
			continue;
		v = b64_val((unsigned char)*p);
		if (v < 0)
			return -1;
		acc = (acc << 6) | (uint32_t)v;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			if (n >= out_cap)
				return -1;
			out[n++] = (uint8_t)(acc >> bits);
			acc &= (1u << bits) - 1;
		}
	}
	*out_len = n;
	return 0;
}

size_t c6sig_b64_encode(const uint8_t *in, size_t n, char *out, size_t out_cap)
{
	static const char tab[] =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	size_t o = 0, i = 0;

	while (i + 2 < n && o + 4 < out_cap) {
		uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8) | in[i + 2];
		out[o++] = tab[(v >> 18) & 63];
		out[o++] = tab[(v >> 12) & 63];
		out[o++] = tab[(v >> 6) & 63];
		out[o++] = tab[v & 63];
		i += 3;
	}
	if (i < n && o + 4 < out_cap) {
		uint32_t v = (uint32_t)in[i] << 16;
		int rem = (int)(n - i);
		if (rem == 2)
			v |= (uint32_t)in[i + 1] << 8;
		out[o++] = tab[(v >> 18) & 63];
		out[o++] = tab[(v >> 12) & 63];
		out[o++] = rem == 2 ? tab[(v >> 6) & 63] : '=';
		out[o++] = '=';
		i = n;
	}
	if (out_cap)
		out[o < out_cap ? o : out_cap - 1] = '\0';
	return o;
}

void c6sig_hex(const uint8_t *in, size_t n, char *out)
{
	static const char hex[] = "0123456789abcdef";
	size_t i;

	for (i = 0; i < n; i++) {
		out[i * 2] = hex[in[i] >> 4];
		out[i * 2 + 1] = hex[in[i] & 15];
	}
	out[n * 2] = '\0';
}

static int hexval(int ch)
{
	if (ch >= '0' && ch <= '9') return ch - '0';
	if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
	if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
	return -1;
}

/* 1 if s is exactly 2*n lowercase hex characters. */
static int is_hex_lower(const char *s, size_t n)
{
	size_t i;
	if (!s || strlen(s) != n * 2)
		return 0;
	for (i = 0; i < n * 2; i++)
		if (hexval((unsigned char)s[i]) < 0 || (s[i] >= 'A' && s[i] <= 'F'))
			return 0;
	return 1;
}

/* ------------------------------------------------------------------------- */
/* §0 (cont.) reason formatting                                              */
/* ------------------------------------------------------------------------- */

#include <stdarg.h>

static void set_reason(char *reason, size_t cap, const char *fmt, ...)
{
	va_list ap;
	if (!reason || cap == 0)
		return;
	va_start(ap, fmt);
	vsnprintf(reason, cap, fmt, ap);
	va_end(ap);
}
/* ------------------------------------------------------------------------- */
/* §3 Ed25519 verification (RFC 8032 §5.1.7)                                 */
/*                                                                           */
/* Field: GF(2^255-19) in 5 x 51-bit limbs, products in unsigned __int128.    */
/* Points: extended twisted-Edwards coordinates (X:Y:Z:T), a = -1.           */
/* Verify only: there is no secret scalar anywhere in this file, so the       */
/* variable-time ladder and the branch-free-vs-branchy choice do not matter.  */
/* ------------------------------------------------------------------------- */

typedef unsigned __int128 u128;

typedef struct {
	uint64_t v[5];
} fe51;

#define FE_MASK 0x7ffffffffffffULL /* 2^51 - 1 */

static uint64_t load64le(const uint8_t *p)
{
	return (uint64_t)p[0] | ((uint64_t)p[1] << 8) | ((uint64_t)p[2] << 16) |
	       ((uint64_t)p[3] << 24) | ((uint64_t)p[4] << 32) | ((uint64_t)p[5] << 40) |
	       ((uint64_t)p[6] << 48) | ((uint64_t)p[7] << 56);
}

static void store64le(uint8_t *p, uint64_t v)
{
	int i;
	for (i = 0; i < 8; i++)
		p[i] = (uint8_t)(v >> (i * 8));
}

static void fe_zero(fe51 *h) { memset(h->v, 0, sizeof h->v); }

static void fe_one(fe51 *h)
{
	memset(h->v, 0, sizeof h->v);
	h->v[0] = 1;
}

static void fe_copy(fe51 *h, const fe51 *f) { *h = *f; }

static void fe_add(fe51 *h, const fe51 *f, const fe51 *g)
{
	int i;
	for (i = 0; i < 5; i++)
		h->v[i] = f->v[i] + g->v[i];
}

static void fe_sub(fe51 *h, const fe51 *f, const fe51 *g)
{
	/* add 2p so every limb stays positive: 2*(2^51-19) and 2*(2^51-1). */
	static const uint64_t two_p0 = 0xFFFFFFFFFFFDAULL;
	static const uint64_t two_p1 = 0xFFFFFFFFFFFFEULL;
	h->v[0] = f->v[0] + two_p0 - g->v[0];
	h->v[1] = f->v[1] + two_p1 - g->v[1];
	h->v[2] = f->v[2] + two_p1 - g->v[2];
	h->v[3] = f->v[3] + two_p1 - g->v[3];
	h->v[4] = f->v[4] + two_p1 - g->v[4];
}

static void fe_neg(fe51 *h, const fe51 *f)
{
	fe51 z;
	fe_zero(&z);
	fe_sub(h, &z, f);
}

/* h = f * g, with the 2^255 = 19 reduction folded into the carry chain. */
static void fe_mul(fe51 *h, const fe51 *f, const fe51 *g)
{
	uint64_t f0 = f->v[0], f1 = f->v[1], f2 = f->v[2], f3 = f->v[3], f4 = f->v[4];
	uint64_t g0 = g->v[0], g1 = g->v[1], g2 = g->v[2], g3 = g->v[3], g4 = g->v[4];
	u128 r0, r1, r2, r3, r4;
	uint64_t c;

	/* Limb i of the product lands at 2^(51i).  Limbs 5..9 fold back into 0..4
	 * with 2^255 == 19 (mod p), so the wrapped cross terms carry a factor 19
	 * (the *2-style shortcut used when squaring is not valid for f != g). */
	uint64_t h1 = g1 * 19, h2 = g2 * 19, h3 = g3 * 19, h4 = g4 * 19;

	r0 = (u128)f0 * g0 + (u128)f1 * h4 + (u128)f2 * h3 + (u128)f3 * h2 +
	     (u128)f4 * h1;
	r1 = (u128)f0 * g1 + (u128)f1 * g0 + (u128)f2 * h4 + (u128)f3 * h3 +
	     (u128)f4 * h2;
	r2 = (u128)f0 * g2 + (u128)f1 * g1 + (u128)f2 * g0 + (u128)f3 * h4 +
	     (u128)f4 * h3;
	r3 = (u128)f0 * g3 + (u128)f1 * g2 + (u128)f2 * g1 + (u128)f3 * g0 +
	     (u128)f4 * h4;
	r4 = (u128)f0 * g4 + (u128)f1 * g3 + (u128)f2 * g2 + (u128)f3 * g1 +
	     (u128)f4 * g0;

	c = (uint64_t)(r0 >> 51); r0 &= FE_MASK; r1 += c;
	c = (uint64_t)(r1 >> 51); r1 &= FE_MASK; r2 += c;
	c = (uint64_t)(r2 >> 51); r2 &= FE_MASK; r3 += c;
	c = (uint64_t)(r3 >> 51); r3 &= FE_MASK; r4 += c;
	c = (uint64_t)(r4 >> 51); r4 &= FE_MASK; r0 += (u128)c * 19;
	c = (uint64_t)(r0 >> 51); r0 &= FE_MASK; r1 += c;

	h->v[0] = (uint64_t)r0;
	h->v[1] = (uint64_t)r1;
	h->v[2] = (uint64_t)r2;
	h->v[3] = (uint64_t)r3;
	h->v[4] = (uint64_t)r4;
}

static void fe_sq(fe51 *h, const fe51 *f) { fe_mul(h, f, f); }

static void fe_frombytes(fe51 *h, const uint8_t s[32])
{
	uint64_t w0 = load64le(s), w1 = load64le(s + 8);
	uint64_t w2 = load64le(s + 16), w3 = load64le(s + 24);

	h->v[0] = w0 & FE_MASK;
	h->v[1] = ((w0 >> 51) | (w1 << 13)) & FE_MASK;
	h->v[2] = ((w1 >> 38) | (w2 << 26)) & FE_MASK;
	h->v[3] = ((w2 >> 25) | (w3 << 39)) & FE_MASK;
	h->v[4] = (w3 >> 12) & FE_MASK; /* clears bit 255 */
}

static void fe_tobytes(uint8_t s[32], const fe51 *h)
{
	uint64_t t0 = h->v[0], t1 = h->v[1], t2 = h->v[2], t3 = h->v[3], t4 = h->v[4];
	uint64_t q, c;
	int pass;

	for (pass = 0; pass < 3; pass++) {
		c = t0 >> 51; t0 &= FE_MASK; t1 += c;
		c = t1 >> 51; t1 &= FE_MASK; t2 += c;
		c = t2 >> 51; t2 &= FE_MASK; t3 += c;
		c = t3 >> 51; t3 &= FE_MASK; t4 += c;
		c = t4 >> 51; t4 &= FE_MASK; t0 += c * 19;
	}
	/* t is now in [0, 2^255+18) and congruent to the value mod p.  Subtract p
	 * once iff t + 19 >= 2^255 (i.e. iff t >= p). */
	q = (t0 + 19) >> 51;
	q = (t1 + q) >> 51;
	q = (t2 + q) >> 51;
	q = (t3 + q) >> 51;
	q = (t4 + q) >> 51;
	t0 += 19 * q;
	c = t0 >> 51; t0 &= FE_MASK; t1 += c;
	c = t1 >> 51; t1 &= FE_MASK; t2 += c;
	c = t2 >> 51; t2 &= FE_MASK; t3 += c;
	c = t3 >> 51; t3 &= FE_MASK; t4 += c;
	t4 &= FE_MASK; /* the 2^255 carry is the modulus, drop it */

	store64le(s, t0 | (t1 << 51));
	store64le(s + 8, (t1 >> 13) | (t2 << 38));
	store64le(s + 16, (t2 >> 26) | (t3 << 25));
	store64le(s + 24, (t3 >> 39) | (t4 << 12));
}

static int fe_isnonzero(const fe51 *f)
{
	uint8_t s[32];
	uint8_t acc = 0;
	int i;
	fe_tobytes(s, f);
	for (i = 0; i < 32; i++)
		acc |= s[i];
	return acc != 0;
}

static int fe_isnegative(const fe51 *f)
{
	uint8_t s[32];
	fe_tobytes(s, f);
	return s[0] & 1;
}

/* out = a^exp for a big-endian 32-byte exponent (square and multiply). */
static void fe_pow(fe51 *out, const fe51 *a, const uint8_t exp[32])
{
	fe51 r, base;
	int i;

	fe_one(&r);
	fe_copy(&base, a);
	for (i = 255; i >= 0; i--) {
		fe_sq(&r, &r);
		if ((exp[31 - (i >> 3)] >> (i & 7)) & 1) /* exp is big-endian */
			fe_mul(&r, &r, &base);
	}
	*out = r;
}

/* exp = 2^bits - sub, big-endian (bits <= 255, sub < 256).  The exponents the
 * RFC needs are all of this shape: p-2 = 2^255-21, (p-5)/8 = 2^252-3,
 * (p-1)/4 = 2^253-5. */
static void exp_from_pow2(uint8_t out[32], unsigned bits, unsigned sub)
{
	uint8_t le[32];
	int i;

	memset(le, 0, sizeof le);
	le[bits >> 3] = (uint8_t)(1u << (bits & 7));
	for (i = 0; i < 32 && sub; i++) {
		unsigned cur = le[i];
		if (cur >= (sub & 0xff)) {
			le[i] = (uint8_t)(cur - (sub & 0xff));
			sub = 0;
		} else {
			le[i] = (uint8_t)(cur + 256 - (sub & 0xff));
			sub = 1; /* borrow one from the next limb */
		}
	}
	for (i = 0; i < 32; i++)
		out[i] = le[31 - i];
}

static void fe_invert(fe51 *out, const fe51 *a)
{
	uint8_t exp[32];
	exp_from_pow2(exp, 255, 21); /* p - 2 */
	fe_pow(out, a, exp);
}

static void fe_pow22523(fe51 *out, const fe51 *a)
{
	uint8_t exp[32];
	exp_from_pow2(exp, 252, 3); /* (p - 5) / 8 */
	fe_pow(out, a, exp);
}

/* ---- group law --------------------------------------------------------- */

typedef struct {
	fe51 X, Y, Z, T;
} ge_p3;

static fe51 ed_d;      /* d = -121665/121666 */
static fe51 ed_d2;     /* 2d */
static fe51 ed_sqrtm1; /* sqrt(-1) = 2^((p-1)/4) */
static ge_p3 ed_base;  /* B = (x, 4/5) */
static int ed_inited;

static void ge_identity(ge_p3 *p)
{
	fe_zero(&p->X);
	fe_one(&p->Y);
	fe_one(&p->Z);
	fe_zero(&p->T);
}

/* r = p + q  (add-2008-hwcd-3, a = -1) */
static void ge_add(ge_p3 *r, const ge_p3 *p, const ge_p3 *q)
{
	fe51 a, b, c, d, e, f, g, h, t, u;

	fe_sub(&t, &p->Y, &p->X);
	fe_sub(&u, &q->Y, &q->X);
	fe_mul(&a, &t, &u);
	fe_add(&t, &p->Y, &p->X);
	fe_add(&u, &q->Y, &q->X);
	fe_mul(&b, &t, &u);
	fe_mul(&c, &p->T, &q->T);
	fe_mul(&c, &c, &ed_d2);
	fe_mul(&d, &p->Z, &q->Z);
	fe_add(&d, &d, &d);
	fe_sub(&e, &b, &a);
	fe_sub(&f, &d, &c);
	fe_add(&g, &d, &c);
	fe_add(&h, &b, &a);
	fe_mul(&r->X, &e, &f);
	fe_mul(&r->Y, &g, &h);
	fe_mul(&r->T, &e, &h);
	fe_mul(&r->Z, &f, &g);
}

/* r = 2p  (dbl-2008-hwcd, a = -1) */
static void ge_dbl(ge_p3 *r, const ge_p3 *p)
{
	fe51 a, b, c, d, e, f, g, h, t;

	fe_sq(&a, &p->X);
	fe_sq(&b, &p->Y);
	fe_sq(&c, &p->Z);
	fe_add(&c, &c, &c);
	fe_neg(&d, &a); /* a*A with a = -1 */
	fe_add(&t, &p->X, &p->Y);
	fe_sq(&e, &t);
	fe_sub(&e, &e, &a);
	fe_sub(&e, &e, &b);
	fe_add(&g, &d, &b);
	fe_sub(&f, &g, &c);
	fe_sub(&h, &d, &b);
	fe_mul(&r->X, &e, &f);
	fe_mul(&r->Y, &g, &h);
	fe_mul(&r->T, &e, &h);
	fe_mul(&r->Z, &f, &g);
}

static void ge_scalarmult(ge_p3 *r, const uint8_t scalar[32], const ge_p3 *p)
{
	ge_p3 acc, tmp;
	int i;

	ge_identity(&acc);
	for (i = 255; i >= 0; i--) {
		ge_dbl(&tmp, &acc);
		acc = tmp;
		if ((scalar[i >> 3] >> (i & 7)) & 1) {
			ge_add(&tmp, &acc, p);
			acc = tmp;
		}
	}
	*r = acc;
}

static void ge_tobytes(uint8_t s[32], const ge_p3 *p)
{
	fe51 zinv, x, y;

	fe_invert(&zinv, &p->Z);
	fe_mul(&x, &p->X, &zinv);
	fe_mul(&y, &p->Y, &zinv);
	fe_tobytes(s, &y);
	s[31] ^= (uint8_t)((x.v[0] & 1) << 7);
}

/* Decode a point from its 33.. 32-byte encoding; rejects non-canonical y
 * (y >= p) and any y that is not on the curve.  Returns 0 or -1. */
static int ge_frombytes(ge_p3 *h, const uint8_t s[32])
{
	fe51 u, v, v3, vxx, check;
	uint8_t reenc[32];
	int sign = s[31] >> 7;

	fe_frombytes(&h->Y, s);
	fe_tobytes(reenc, &h->Y);
	reenc[31] |= (uint8_t)(sign << 7);
	if (memcmp(reenc, s, 32) != 0)
		return -1; /* y >= p: not a canonical encoding */

	fe_one(&h->Z);
	fe_sq(&u, &h->Y);        /* y^2 */
	fe_mul(&v, &u, &ed_d);   /* dy^2 */
	fe_sub(&u, &u, &h->Z);   /* u = y^2 - 1 */
	fe_add(&v, &v, &h->Z);   /* v = dy^2 + 1 */

	fe_sq(&v3, &v);
	fe_mul(&v3, &v3, &v);    /* v^3 */
	fe_sq(&h->X, &v3);
	fe_mul(&h->X, &h->X, &v); /* v^7 */
	fe_mul(&h->X, &h->X, &u); /* u v^7 */
	fe_pow22523(&h->X, &h->X);
	fe_mul(&h->X, &h->X, &v3); /* uv^3 (uv^7)^((p-5)/8) */
	fe_mul(&h->X, &h->X, &u);

	fe_sq(&vxx, &h->X);
	fe_mul(&vxx, &vxx, &v);   /* v x^2 */
	fe_sub(&check, &vxx, &u);
	if (fe_isnonzero(&check)) {
		fe_add(&check, &vxx, &u);
		if (fe_isnonzero(&check))
			return -1;
		fe_mul(&h->X, &h->X, &ed_sqrtm1);
	}
	if (fe_isnegative(&h->X) != sign)
		fe_neg(&h->X, &h->X);
	fe_mul(&h->T, &h->X, &h->Y);
	return 0;
}

void c6sig_init(void)
{
	fe51 n121665, n121666, inv, four, five, y, two, zero;
	uint8_t exp[32], ybytes[32];

	if (ed_inited)
		return;
	memset(&n121665, 0, sizeof n121665);
	memset(&n121666, 0, sizeof n121666);
	n121665.v[0] = 121665;
	n121666.v[0] = 121666;

	fe_invert(&inv, &n121666);
	fe_mul(&ed_d, &n121665, &inv);
	fe_neg(&ed_d, &ed_d);
	fe_add(&ed_d2, &ed_d, &ed_d);

	memset(&two, 0, sizeof two);
	two.v[0] = 2;
	exp_from_pow2(exp, 253, 5); /* (p - 1) / 4 */
	fe_pow(&ed_sqrtm1, &two, exp);

	/* B = (x, 4/5): the RFC 8032 base point. */
	memset(&four, 0, sizeof four);
	memset(&five, 0, sizeof five);
	fe_zero(&zero);
	four.v[0] = 4;
	five.v[0] = 5;
	fe_invert(&inv, &five);
	fe_mul(&y, &four, &inv);
	fe_tobytes(ybytes, &y);
	ybytes[31] &= 0x7f; /* sign bit 0: Bx is even */
	ge_identity(&ed_base);
	if (ge_frombytes(&ed_base, ybytes) != 0) {
		/* p and the derivation above are fixed, so this cannot happen; if it
		 * ever does, verification must fail closed rather than accept. */
		ge_identity(&ed_base);
		ed_base.Z.v[0] = 0; /* an invalid point: every verify will fail */
	}
	(void)zero;
	ed_inited = 1;
}

/* ---- scalars mod L = 2^252 + 27742317777372353535851937790883648493 ---- */

static const uint64_t SC_L[4] = {
	0x5812631a5cf5d3edULL, 0x14def9dea2f79cd6ULL, 0x0000000000000000ULL,
	0x1000000000000000ULL,
};

static int sc_cmp_l(const uint64_t a[4])
{
	int i;
	for (i = 3; i >= 0; i--) {
		if (a[i] != SC_L[i])
			return a[i] < SC_L[i] ? -1 : 1;
	}
	return 0;
}

static void sc_sub_l(uint64_t a[4])
{
	uint64_t borrow = 0;
	int i;
	for (i = 0; i < 4; i++) {
		u128 d = (u128)a[i] - SC_L[i] - borrow;
		a[i] = (uint64_t)d;
		borrow = (uint64_t)(d >> 64) & 1;
	}
}

/* h[64] little-endian -> out[32] little-endian, mod L (bitwise long division;
 * 512 iterations of a 256-bit shift/compare/subtract, microseconds). */
static void sc_reduce(const uint8_t h[64], uint8_t out[32])
{
	uint64_t r[4] = { 0, 0, 0, 0 };
	int i, j;

	for (i = 511; i >= 0; i--) {
		uint64_t carry = (uint64_t)((h[i >> 3] >> (i & 7)) & 1);
		for (j = 0; j < 4; j++) {
			uint64_t nw = (r[j] << 1) | carry;
			carry = r[j] >> 63;
			r[j] = nw;
		}
		if (sc_cmp_l(r) >= 0)
			sc_sub_l(r);
	}
	for (j = 0; j < 4; j++)
		store64le(out + j * 8, r[j]);
}

int c6sig_ed25519_verify(const uint8_t sig[64], const void *msg, size_t msg_len,
			 const uint8_t pub[32])
{
	struct sha512_ctx sc;
	uint8_t h[64], k[32], enc[32];
	uint64_t s[4];
	ge_p3 A, R, sB, kA, sum;
	int i;

	if (!sig || !pub)
		return -1;
	c6sig_init();
	for (i = 0; i < 4; i++)
		s[i] = load64le(sig + 32 + i * 8);
	if (sc_cmp_l(s) >= 0)
		return -1; /* S is not canonical (>= L) */
	if (ge_frombytes(&A, pub) != 0)
		return -1;
	if (ge_frombytes(&R, sig) != 0)
		return -1;

	sha512_init(&sc);
	sha512_update(&sc, sig, 32);   /* R */
	sha512_update(&sc, pub, 32);   /* A */
	if (msg_len)
		sha512_update(&sc, msg, msg_len);
	sha512_final(&sc, h);
	sc_reduce(h, k);

	ge_scalarmult(&sB, sig + 32, &ed_base);
	fe_neg(&A.X, &A.X);
	fe_neg(&A.T, &A.T);
	ge_scalarmult(&kA, k, &A);
	ge_add(&sum, &sB, &kA);
	ge_tobytes(enc, &sum);
	return memcmp(enc, sig, 32) == 0 ? 0 : -1;
}

/* ------------------------------------------------------------------------- */
/* §4 JSON reader                                                            */
/*                                                                           */
/* RFC 8259 with the two behaviours tools/c6app-manifest.mjs relies on:       */
/*   * a duplicate key keeps the LAST value (JSON.parse semantics);          */
/*   * strings are decoded to code points, so lone \uD800 escapes survive and  */
/*     re-serialise as \ud800 exactly like JSON.stringify does;              */
/*   * the input must be valid UTF-8: Node would substitute U+FFFD, but here  */
/*     a broken byte is a -EBADMSG instead of a digest mismatch.             */
/* ------------------------------------------------------------------------- */

enum c6j_type {
	C6J_NULL = 0,
	C6J_FALSE,
	C6J_TRUE,
	C6J_NUM,
	C6J_STR,
	C6J_ARR,
	C6J_OBJ,
};

struct c6j_val;

struct c6j_mem {
	uint32_t *key;     /* decoded key code points */
	size_t key_n;
	uint8_t *sort;     /* key as raw UTF-8, lone surrogates -> U+FFFD, for ordering */
	size_t sort_n;
	struct c6j_val *val;
};

struct c6j_val {
	uint8_t type;
	double num;
	uint32_t *cp;      /* C6J_STR */
	size_t cp_n;
	struct c6j_val **arr; /* C6J_ARR */
	size_t arr_n;
	struct c6j_mem *obj;  /* C6J_OBJ */
	size_t obj_n;
};

#define C6J_MAX_DEPTH 64

struct jparse {
	const uint8_t *p;
	size_t n;
	size_t i;
	int depth;
	char err[192];
};

static void json_free(struct c6j_val *v)
{
	size_t i;

	if (!v)
		return;
	if (v->type == C6J_ARR) {
		for (i = 0; i < v->arr_n; i++)
			json_free(v->arr[i]);
		free(v->arr);
	} else if (v->type == C6J_OBJ) {
		for (i = 0; i < v->obj_n; i++) {
			free(v->obj[i].key);
			free(v->obj[i].sort);
			json_free(v->obj[i].val);
		}
		free(v->obj);
	}
	free(v->cp);
	free(v);
}

static struct c6j_val *json_new(uint8_t type)
{
	struct c6j_val *v = xmalloc(sizeof *v);
	if (!v)
		return NULL;
	memset(v, 0, sizeof *v);
	v->type = type;
	return v;
}

static int jp_fail(struct jparse *j, const char *fmt, ...)
{
	va_list ap;
	char msg[160];
	if (j->err[0])
		return -1;
	va_start(ap, fmt);
	vsnprintf(msg, sizeof msg, fmt, ap);
	va_end(ap);
	snprintf(j->err, sizeof j->err, "manifest JSON at byte %lu: %s",
		 (unsigned long)j->i, msg);
	return -1;
}

static void jp_ws(struct jparse *j)
{
	while (j->i < j->n && (j->p[j->i] == ' ' || j->p[j->i] == '\t' ||
			       j->p[j->i] == '\n' || j->p[j->i] == '\r'))
		j->i++;
}

/* Decode one UTF-8 scalar from j->p[j->i..]; returns code point or -1. */
static long utf8_next(struct jparse *j)
{
	const uint8_t *p = j->p;
	size_t i = j->i;
	uint32_t cp;
	int need, k;
	uint8_t c = p[i];

	if (c < 0x80)
		return (long)c;
	if ((c & 0xe0) == 0xc0) { cp = c & 0x1f; need = 1; }
	else if ((c & 0xf0) == 0xe0) { cp = c & 0x0f; need = 2; }
	else if ((c & 0xf8) == 0xf0) { cp = c & 0x07; need = 3; }
	else return -1;
	if (i + (size_t)need >= j->n)
		return -1;
	for (k = 1; k <= need; k++) {
		uint8_t cc = p[i + (size_t)k];
		if ((cc & 0xc0) != 0x80)
			return -1;
		cp = (cp << 6) | (cc & 0x3f);
	}
	/* reject overlongs, surrogates and out-of-range */
	if (need == 1 && cp < 0x80) return -1;
	if (need == 2 && cp < 0x800) return -1;
	if (need == 3 && cp < 0x10000) return -1;
	if (cp > 0x10ffff) return -1;
	if (cp >= 0xd800 && cp <= 0xdfff) return -1;
	return (long)cp;
}

static int cp_append(uint32_t **arr, size_t *n, uint32_t cp)
{
	uint32_t *p = realloc(*arr, (*n + 1) * sizeof **arr);
	if (!p)
		return -1;
	p[(*n)++] = cp;
	*arr = p;
	return 0;
}

static int hex4(const uint8_t *p, unsigned *out)
{
	unsigned v = 0;
	int i;
	for (i = 0; i < 4; i++) {
		int d = hexval(p[i]);
		if (d < 0)
			return -1;
		v = (v << 4) | (unsigned)d;
	}
	*out = v;
	return 0;
}

/* Parse a JSON string; returns decoded code points. */
static int jp_string(struct jparse *j, uint32_t **out, size_t *out_n)
{
	uint32_t *cp = NULL;
	size_t n = 0;

	if (j->i >= j->n || j->p[j->i] != '"')
		return jp_fail(j, "expected a string");
	j->i++;
	for (;;) {
		uint8_t c;
		if (j->i >= j->n) {
			free(cp);
			return jp_fail(j, "unterminated string");
		}
		c = j->p[j->i];
		if (c == '"') {
			j->i++;
			break;
		}
		if (c == '\\') {
			j->i++;
			if (j->i >= j->n) {
				free(cp);
				return jp_fail(j, "unterminated escape");
			}
			c = j->p[j->i];
			j->i++;
			switch (c) {
			case '"': case '\\': case '/':
				if (cp_append(&cp, &n, c)) goto oom;
				break;
			case 'b': if (cp_append(&cp, &n, 0x08)) goto oom; break;
			case 'f': if (cp_append(&cp, &n, 0x0c)) goto oom; break;
			case 'n': if (cp_append(&cp, &n, 0x0a)) goto oom; break;
			case 'r': if (cp_append(&cp, &n, 0x0d)) goto oom; break;
			case 't': if (cp_append(&cp, &n, 0x09)) goto oom; break;
			case 'u': {
				unsigned u;
				if (j->i + 4 > j->n || hex4(j->p + j->i, &u)) {
					free(cp);
					return jp_fail(j, "bad \\u escape");
				}
				j->i += 4;
				if (u >= 0xd800 && u <= 0xdbff && j->i + 6 <= j->n &&
				    j->p[j->i] == '\\' && j->p[j->i + 1] == 'u') {
					unsigned lo;
					if (hex4(j->p + j->i + 2, &lo) == 0 &&
					    lo >= 0xdc00 && lo <= 0xdfff) {
						j->i += 6;
						u = 0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00);
					}
				}
				if (cp_append(&cp, &n, u)) goto oom;
				break;
			}
			default:
				free(cp);
				return jp_fail(j, "unknown escape '\\%c'", c);
			}
			continue;
		}
		if (c < 0x20) {
			free(cp);
			return jp_fail(j, "raw control byte 0x%02x in a string", c);
		}
		{
			long got = utf8_next(j);
			if (got < 0) {
				free(cp);
				return jp_fail(j, "the manifest is not valid UTF-8");
			}
			j->i += (c < 0x80) ? 1 : ((c & 0xe0) == 0xc0) ? 2 :
				((c & 0xf0) == 0xe0) ? 3 : 4;
			if (cp_append(&cp, &n, (uint32_t)got)) goto oom;
		}
	}
	*out = cp;
	*out_n = n;
	return 0;
oom:
	free(cp);
	return jp_fail(j, "out of memory");
}

static int jp_number(struct jparse *j, double *out)
{
	size_t start = j->i;
	char buf[64];
	size_t len;
	char *end = NULL;

	if (j->i < j->n && (j->p[j->i] == '-' || j->p[j->i] == '+'))
		j->i++;
	while (j->i < j->n && j->p[j->i] >= '0' && j->p[j->i] <= '9')
		j->i++;
	if (j->i < j->n && j->p[j->i] == '.') {
		j->i++;
		if (!(j->i < j->n && j->p[j->i] >= '0' && j->p[j->i] <= '9'))
			return jp_fail(j, "number has no digits after '.'");
		while (j->i < j->n && j->p[j->i] >= '0' && j->p[j->i] <= '9')
			j->i++;
	}
	if (j->i < j->n && (j->p[j->i] == 'e' || j->p[j->i] == 'E')) {
		j->i++;
		if (j->i < j->n && (j->p[j->i] == '-' || j->p[j->i] == '+'))
			j->i++;
		if (!(j->i < j->n && j->p[j->i] >= '0' && j->p[j->i] <= '9'))
			return jp_fail(j, "number has no exponent digits");
		while (j->i < j->n && j->p[j->i] >= '0' && j->p[j->i] <= '9')
			j->i++;
	}
	len = j->i - start;
	if (len == 0 || len >= sizeof buf)
		return jp_fail(j, "malformed number");
	memcpy(buf, j->p + start, len);
	buf[len] = '\0';
	/* The verifier never calls setlocale(), so strtod runs in the "C"
	 * locale and the decimal point is '.', which is what JSON requires. */
	*out = strtod(buf, &end);
	if (!end || *end != '\0')
		return jp_fail(j, "malformed number");
	return 0;
}

static int jp_value(struct jparse *j, struct c6j_val **out);

static int jp_array(struct jparse *j, struct c6j_val *v)
{
	size_t cap = 0;

	j->i++; /* '[' */
	jp_ws(j);
	if (j->i < j->n && j->p[j->i] == ']') {
		j->i++;
		return 0;
	}
	for (;;) {
		struct c6j_val *item = NULL;
		if (jp_value(j, &item))
			return -1;
		if (v->arr_n == cap) {
			size_t ncap = cap ? cap * 2 : 8;
			struct c6j_val **p = realloc(v->arr, ncap * sizeof *p);
			if (!p) {
				json_free(item);
				return jp_fail(j, "out of memory");
			}
			v->arr = p;
			cap = ncap;
		}
		v->arr[v->arr_n++] = item;
		jp_ws(j);
		if (j->i < j->n && j->p[j->i] == ',') {
			j->i++;
			jp_ws(j);
			continue;
		}
		if (j->i < j->n && j->p[j->i] == ']') {
			j->i++;
			return 0;
		}
		return jp_fail(j, "expected ',' or ']' in an array");
	}
}

static int utf8_encode_sort(const uint32_t *cp, size_t n, uint8_t **out, size_t *out_n)
{
	uint8_t *b = xmalloc(n * 3 + 4);
	size_t o = 0, i;

	if (!b)
		return -1;
	for (i = 0; i < n; i++) {
		uint32_t c = cp[i];
		if (c >= 0xd800 && c <= 0xdfff)
			c = 0xfffd; /* what Buffer.from(s, 'utf8') does */
		if (c < 0x80) {
			b[o++] = (uint8_t)c;
		} else if (c < 0x800) {
			b[o++] = (uint8_t)(0xc0 | (c >> 6));
			b[o++] = (uint8_t)(0x80 | (c & 0x3f));
		} else if (c < 0x10000) {
			b[o++] = (uint8_t)(0xe0 | (c >> 12));
			b[o++] = (uint8_t)(0x80 | ((c >> 6) & 0x3f));
			b[o++] = (uint8_t)(0x80 | (c & 0x3f));
		} else {
			b[o++] = (uint8_t)(0xf0 | (c >> 18));
			b[o++] = (uint8_t)(0x80 | ((c >> 12) & 0x3f));
			b[o++] = (uint8_t)(0x80 | ((c >> 6) & 0x3f));
			b[o++] = (uint8_t)(0x80 | (c & 0x3f));
		}
	}
	*out = b;
	*out_n = o;
	return 0;
}

static int jp_object(struct jparse *j, struct c6j_val *v)
{
	size_t cap = 0;

	j->i++; /* '{' */
	jp_ws(j);
	if (j->i < j->n && j->p[j->i] == '}') {
		j->i++;
		return 0;
	}
	for (;;) {
		uint32_t *key = NULL;
		size_t key_n = 0, m;
		struct c6j_val *val = NULL;

		if (jp_string(j, &key, &key_n))
			return -1;
		jp_ws(j);
		if (j->i >= j->n || j->p[j->i] != ':') {
			free(key);
			return jp_fail(j, "expected ':' after an object key");
		}
		j->i++;
		jp_ws(j);
		if (jp_value(j, &val)) {
			free(key);
			return -1;
		}
		/* duplicate key: last value wins, like JSON.parse */
		for (m = 0; m < v->obj_n; m++) {
			if (v->obj[m].key_n == key_n &&
			    (key_n == 0 || memcmp(v->obj[m].key, key, key_n * 4) == 0)) {
				json_free(v->obj[m].val);
				v->obj[m].val = val;
				free(key);
				val = NULL;
				break;
			}
		}
		if (val) {
			if (v->obj_n == cap) {
				size_t ncap = cap ? cap * 2 : 8;
				struct c6j_mem *p = realloc(v->obj, ncap * sizeof *p);
				if (!p) {
					free(key);
					json_free(val);
					return jp_fail(j, "out of memory");
				}
				v->obj = p;
				cap = ncap;
			}
			memset(&v->obj[v->obj_n], 0, sizeof v->obj[0]);
			v->obj[v->obj_n].key = key;
			v->obj[v->obj_n].key_n = key_n;
			if (utf8_encode_sort(key, key_n, &v->obj[v->obj_n].sort,
					     &v->obj[v->obj_n].sort_n)) {
				json_free(val);
				return jp_fail(j, "out of memory");
			}
			v->obj[v->obj_n].val = val;
			v->obj_n++;
		}
		jp_ws(j);
		if (j->i < j->n && j->p[j->i] == ',') {
			j->i++;
			jp_ws(j);
			continue;
		}
		if (j->i < j->n && j->p[j->i] == '}') {
			j->i++;
			return 0;
		}
		return jp_fail(j, "expected ',' or '}' in an object");
	}
}

static int jp_value(struct jparse *j, struct c6j_val **out)
{
	struct c6j_val *v;

	*out = NULL;
	jp_ws(j);
	if (j->i >= j->n)
		return jp_fail(j, "unexpected end of input");
	if (++j->depth > C6J_MAX_DEPTH)
		return jp_fail(j, "nesting deeper than %d", C6J_MAX_DEPTH);

	switch (j->p[j->i]) {
	case '{':
		v = json_new(C6J_OBJ);
		if (!v)
			return jp_fail(j, "out of memory");
		if (jp_object(j, v)) {
			json_free(v);
			return -1;
		}
		break;
	case '[':
		v = json_new(C6J_ARR);
		if (!v)
			return jp_fail(j, "out of memory");
		if (jp_array(j, v)) {
			json_free(v);
			return -1;
		}
		break;
	case '"':
		v = json_new(C6J_STR);
		if (!v)
			return jp_fail(j, "out of memory");
		if (jp_string(j, &v->cp, &v->cp_n)) {
			json_free(v);
			return -1;
		}
		break;
	case 't':
		if (j->n - j->i < 4 || memcmp(j->p + j->i, "true", 4) != 0)
			return jp_fail(j, "expected 'true'");
		j->i += 4;
		v = json_new(C6J_TRUE);
		break;
	case 'f':
		if (j->n - j->i < 5 || memcmp(j->p + j->i, "false", 5) != 0)
			return jp_fail(j, "expected 'false'");
		j->i += 5;
		v = json_new(C6J_FALSE);
		break;
	case 'n':
		if (j->n - j->i < 4 || memcmp(j->p + j->i, "null", 4) != 0)
			return jp_fail(j, "expected 'null'");
		j->i += 4;
		v = json_new(C6J_NULL);
		break;
	default:
		if (j->p[j->i] == '-' || j->p[j->i] == '+' ||
		    (j->p[j->i] >= '0' && j->p[j->i] <= '9')) {
			double d = 0.0;
			if (jp_number(j, &d))
				return -1;
			v = json_new(C6J_NUM);
			if (v)
				v->num = d;
		} else {
			return jp_fail(j, "unexpected byte 0x%02x", j->p[j->i]);
		}
		break;
	}
	j->depth--;
	if (!v)
		return jp_fail(j, "out of memory");
	*out = v;
	return 0;
}

static struct c6j_val *json_parse(const uint8_t *text, size_t n, char *err, size_t errcap)
{
	struct jparse j;
	struct c6j_val *root = NULL;

	memset(&j, 0, sizeof j);
	j.p = text;
	j.n = n;
	if (jp_value(&j, &root)) {
		if (err && errcap)
			snprintf(err, errcap, "%s", j.err[0] ? j.err : "manifest JSON is invalid");
		json_free(root);
		return NULL;
	}
	jp_ws(&j);
	if (j.i != j.n) {
		if (err && errcap)
			snprintf(err, errcap, "%s", j.err[0] ? j.err : "trailing bytes after the JSON value");
		json_free(root);
		return NULL;
	}
	return root;
}

static int cp_is(const uint32_t *cp, size_t n, const char *ascii)
{
	size_t i, m = strlen(ascii);
	if (n != m)
		return 0;
	for (i = 0; i < m; i++)
		if (cp[i] != (uint32_t)(unsigned char)ascii[i])
			return 0;
	return 1;
}

static struct c6j_val *obj_get(const struct c6j_val *obj, const char *name)
{
	size_t i;
	if (!obj || obj->type != C6J_OBJ)
		return NULL;
	for (i = 0; i < obj->obj_n; i++)
		if (cp_is(obj->obj[i].key, obj->obj[i].key_n, name))
			return obj->obj[i].val;
	return NULL;
}

/* ------------------------------------------------------------------------- */
/* §5 canonical JSON writer (docs §8.1)                                      */
/* ------------------------------------------------------------------------- */

struct cbuf {
	uint8_t *p;
	size_t n;
	size_t cap;
};

static int cbuf_reserve(struct cbuf *b, size_t extra)
{
	if (b->n + extra + 1 > b->cap) {
		size_t ncap = b->cap ? b->cap : 256;
		uint8_t *p;
		while (ncap < b->n + extra + 1)
			ncap *= 2;
		p = realloc(b->p, ncap);
		if (!p)
			return -1;
		b->p = p;
		b->cap = ncap;
	}
	return 0;
}

static int cbuf_put(struct cbuf *b, const void *d, size_t n)
{
	if (cbuf_reserve(b, n))
		return -1;
	if (n)
		memcpy(b->p + b->n, d, n);
	b->n += n;
	b->p[b->n] = 0;
	return 0;
}

static int cbuf_putc(struct cbuf *b, int c)
{
	uint8_t ch = (uint8_t)c;
	return cbuf_put(b, &ch, 1);
}

static int cbuf_puts(struct cbuf *b, const char *s) { return cbuf_put(b, s, strlen(s)); }

static void cbuf_free(struct cbuf *b)
{
	free(b->p);
	b->p = NULL;
	b->n = b->cap = 0;
}

/* JSON.stringify's string escaping, minus the surrounding quotes: control
 * characters use the short escapes where JSON has one, everything else below
 * 0x20 and lone surrogates become lowercase \uXXXX, and all other code points
 * are emitted as UTF-8. */
static int esc_json(struct cbuf *b, const uint32_t *cp, size_t n)
{
	size_t i;

	for (i = 0; i < n; i++) {
		uint32_t c = cp[i];
		char tmp[8];
		switch (c) {
		case '"': if (cbuf_puts(b, "\\\"")) return -1; continue;
		case '\\': if (cbuf_puts(b, "\\\\")) return -1; continue;
		case 0x08: if (cbuf_puts(b, "\\b")) return -1; continue;
		case 0x09: if (cbuf_puts(b, "\\t")) return -1; continue;
		case 0x0a: if (cbuf_puts(b, "\\n")) return -1; continue;
		case 0x0c: if (cbuf_puts(b, "\\f")) return -1; continue;
		case 0x0d: if (cbuf_puts(b, "\\r")) return -1; continue;
		default: break;
		}
		if (c < 0x20 || (c >= 0xd800 && c <= 0xdfff)) {
			snprintf(tmp, sizeof tmp, "\\u%04x", (unsigned)c);
			if (cbuf_puts(b, tmp))
				return -1;
		} else if (c < 0x80) {
			if (cbuf_putc(b, (int)c))
				return -1;
		} else if (c < 0x800) {
			if (cbuf_putc(b, (int)(0xc0 | (c >> 6))) ||
			    cbuf_putc(b, (int)(0x80 | (c & 0x3f))))
				return -1;
		} else if (c < 0x10000) {
			if (cbuf_putc(b, (int)(0xe0 | (c >> 12))) ||
			    cbuf_putc(b, (int)(0x80 | ((c >> 6) & 0x3f))) ||
			    cbuf_putc(b, (int)(0x80 | (c & 0x3f))))
				return -1;
		} else {
			if (cbuf_putc(b, (int)(0xf0 | (c >> 18))) ||
			    cbuf_putc(b, (int)(0x80 | ((c >> 12) & 0x3f))) ||
			    cbuf_putc(b, (int)(0x80 | ((c >> 6) & 0x3f))) ||
			    cbuf_putc(b, (int)(0x80 | (c & 0x3f))))
				return -1;
		}
	}
	return 0;
}

static int dbl_finite(double v) { return v == v && v - v == 0.0; }

static int dbl_is_int(double v)
{
	if (!dbl_finite(v))
		return 0;
	/* Every double with |v| >= 2^52 is an integer. */
	if (v >= 4503599627370496.0 || v <= -4503599627370496.0)
		return 1;
	return v == (double)(long long)v;
}

/* ECMAScript Number::toString(base 10): the shortest round-trip digits, then
 * the fixed/exponential layout ECMAScript mandates.  This is what makes the C
 * digest agree with JSON.stringify on `6.0` -> "6", `-0` -> "0",
 * `1e21` -> "1e+21", `0.1` -> "0.1". */
static int js_number(char *out, size_t cap, double v)
{
	char tmp[64], digits[24], mant[24];
	int prec, k, n, exp10, i, neg = 0;
	size_t o = 0;
	const char *q;

	if (!dbl_finite(v))
		return -1;
	if (v < 0) {
		neg = 1;
		v = -v;
	}
	if (v == 0) {
		if (cap < 2)
			return -1;
		out[0] = '0';
		out[1] = '\0';
		return 0;
	}
	for (prec = 0; prec <= 16; prec++) {
		snprintf(tmp, sizeof tmp, "%.*e", prec, v);
		if (strtod(tmp, NULL) == v)
			break;
	}
	/* tmp is "d[.ddd]e[+-]XX" */
	q = tmp;
	if (*q == '-')
		q++;
	k = 0;
	digits[k++] = *q++;
	if (*q == '.') {
		q++;
		while (*q && *q != 'e' && *q != 'E' && k < 20)
			digits[k++] = *q++;
	}
	while (*q && *q != 'e' && *q != 'E')
		q++;
	exp10 = 0;
	if (*q) {
		int sgn = 1;
		q++;
		if (*q == '+' || *q == '-') {
			if (*q == '-')
				sgn = -1;
			q++;
		}
		while (*q >= '0' && *q <= '9')
			exp10 = exp10 * 10 + (*q++ - '0');
		exp10 *= sgn;
	}
	while (k > 1 && digits[k - 1] == '0')
		k--; /* shortest form never needs the trailing zeros, but be safe */
	n = exp10 + 1; /* value == 0.digits * 10^n */

#define APPEND(ch)                                                                                 \
	do {                                                                                       \
		if (o + 1 >= cap)                                                                  \
			return -1;                                                                 \
		out[o++] = (ch);                                                                   \
	} while (0)
	if (neg)
		APPEND('-');
	if (k <= n && n <= 21) {
		for (i = 0; i < k; i++)
			APPEND(digits[i]);
		for (i = 0; i < n - k; i++)
			APPEND('0');
	} else if (0 < n && n <= 21) {
		for (i = 0; i < n; i++)
			APPEND(digits[i]);
		APPEND('.');
		for (i = n; i < k; i++)
			APPEND(digits[i]);
	} else if (-6 < n && n <= 0) {
		APPEND('0');
		APPEND('.');
		for (i = 0; i < -n; i++)
			APPEND('0');
		for (i = 0; i < k; i++)
			APPEND(digits[i]);
	} else {
		APPEND(digits[0]);
		if (k > 1) {
			APPEND('.');
			for (i = 1; i < k; i++)
				APPEND(digits[i]);
		}
		APPEND('e');
		if (n - 1 < 0) {
			APPEND('-');
			snprintf(mant, sizeof mant, "%d", -(n - 1));
		} else {
			APPEND('+');
			snprintf(mant, sizeof mant, "%d", n - 1);
		}
		for (i = 0; mant[i]; i++)
			APPEND(mant[i]);
	}
#undef APPEND
	out[o] = '\0';
	return 0;
}

/* Stable bottom-up merge sort of member indices by key UTF-8 bytes (exactly
 * Buffer.compare, which is what the Node implementation sorts with). */
static int mem_cmp(const struct c6j_mem *a, const struct c6j_mem *b)
{
	size_t n = a->sort_n < b->sort_n ? a->sort_n : b->sort_n;
	int c = n ? memcmp(a->sort, b->sort, n) : 0;
	if (c)
		return c < 0 ? -1 : 1;
	if (a->sort_n == b->sort_n)
		return 0;
	return a->sort_n < b->sort_n ? -1 : 1;
}

static int sort_members(const struct c6j_val *v, size_t **out)
{
	size_t *a, *tmp, width;
	size_t n = v->obj_n;

	a = xmalloc((n ? n : 1) * sizeof *a);
	tmp = xmalloc((n ? n : 1) * sizeof *tmp);
	if (!a || !tmp) {
		free(a);
		free(tmp);
		return -1;
	}
	for (width = 0; width < n; width++)
		a[width] = width;
	for (width = 1; width < n; width *= 2) {
		size_t i;
		for (i = 0; i < n; i += 2 * width) {
			size_t l = i, m = i + width < n ? i + width : n;
			size_t r = i + 2 * width < n ? i + 2 * width : n;
			size_t li = l, ri = m, o = l;
			while (li < m && ri < r)
				tmp[o++] = mem_cmp(&v->obj[a[li]], &v->obj[a[ri]]) <= 0
						   ? a[li++]
						   : a[ri++];
			while (li < m)
				tmp[o++] = a[li++];
			while (ri < r)
				tmp[o++] = a[ri++];
		}
		memcpy(a, tmp, n * sizeof *a);
	}
	free(tmp);
	*out = a;
	return 0;
}

/* Canonical text.  `top` drops the top-level `signatures` member (§8.1). */
static int canon_write(struct cbuf *b, const struct c6j_val *v, int top)
{
	size_t i;

	switch (v->type) {
	case C6J_NULL: return cbuf_puts(b, "null");
	case C6J_TRUE: return cbuf_puts(b, "true");
	case C6J_FALSE: return cbuf_puts(b, "false");
	case C6J_NUM: {
		char num[48];
		if (js_number(num, sizeof num, v->num))
			return -1;
		return cbuf_puts(b, num);
	}
	case C6J_STR:
		if (cbuf_putc(b, '"'))
			return -1;
		if (esc_json(b, v->cp, v->cp_n))
			return -1;
		return cbuf_putc(b, '"');
	case C6J_ARR:
		if (cbuf_putc(b, '['))
			return -1;
		for (i = 0; i < v->arr_n; i++) {
			if (i && cbuf_putc(b, ','))
				return -1;
			if (canon_write(b, v->arr[i], 0))
				return -1;
		}
		return cbuf_putc(b, ']');
	case C6J_OBJ: {
		size_t *order = NULL, written = 0;
		if (sort_members(v, &order))
			return -1;
		if (cbuf_putc(b, '{')) {
			free(order);
			return -1;
		}
		for (i = 0; i < v->obj_n; i++) {
			const struct c6j_mem *m = &v->obj[order[i]];
			if (top && cp_is(m->key, m->key_n, "signatures"))
				continue;
			if (written++ && cbuf_putc(b, ',')) {
				free(order);
				return -1;
			}
			if (cbuf_putc(b, '"') || esc_json(b, m->key, m->key_n) ||
			    cbuf_putc(b, '"') || cbuf_putc(b, ':') ||
			    canon_write(b, m->val, 0)) {
				free(order);
				return -1;
			}
		}
		free(order);
		return cbuf_putc(b, '}');
	}
	default:
		return -1;
	}
}

/* ------------------------------------------------------------------------- */
/* §6 manifest digest (docs §8.1 / SIGNING.md §3)                            */
/* ------------------------------------------------------------------------- */

#define C6SIG_DIGEST_DOMAIN "c6os-app/1:manifest-digest"

static int digest_field_ok(const struct c6j_val *v)
{
	return v && v->type == C6J_STR && v->cp_n > 0;
}

static int str_has_separator(const struct c6j_val *v)
{
	size_t i;
	for (i = 0; i < v->cp_n; i++)
		if (v->cp[i] == '|' || v->cp[i] == '\n' || v->cp[i] == '\r' || v->cp[i] == 0)
			return 1;
	return 0;
}

/* Value of a digest field as UTF-8 (raw, no escaping). */
static int str_utf8(const struct c6j_val *v, struct cbuf *out)
{
	size_t i;
	for (i = 0; i < v->cp_n; i++) {
		uint32_t c = v->cp[i];
		if (c >= 0xd800 && c <= 0xdfff)
			c = 0xfffd;
		if (c < 0x80) {
			if (cbuf_putc(out, (int)c)) return -1;
		} else if (c < 0x800) {
			if (cbuf_putc(out, (int)(0xc0 | (c >> 6))) ||
			    cbuf_putc(out, (int)(0x80 | (c & 0x3f)))) return -1;
		} else if (c < 0x10000) {
			if (cbuf_putc(out, (int)(0xe0 | (c >> 12))) ||
			    cbuf_putc(out, (int)(0x80 | ((c >> 6) & 0x3f))) ||
			    cbuf_putc(out, (int)(0x80 | (c & 0x3f)))) return -1;
		} else {
			if (cbuf_putc(out, (int)(0xf0 | (c >> 18))) ||
			    cbuf_putc(out, (int)(0x80 | ((c >> 12) & 0x3f))) ||
			    cbuf_putc(out, (int)(0x80 | ((c >> 6) & 0x3f))) ||
			    cbuf_putc(out, (int)(0x80 | (c & 0x3f)))) return -1;
		}
	}
	return 0;
}

/* sha256 is accepted in either case here, exactly like the Node SHA256_RE. */
static int sha256_text_ok(const struct c6j_val *v)
{
	size_t i;
	if (!digest_field_ok(v) || v->cp_n != 64)
		return 0;
	for (i = 0; i < 64; i++)
		if (hexval((int)v->cp[i]) < 0)
			return 0;
	return 1;
}

static void lower_hex_in_place(const struct c6j_val *v, char out[65])
{
	size_t i;
	for (i = 0; i < 64; i++) {
		char c = (char)v->cp[i];
		out[i] = (c >= 'A' && c <= 'F') ? (char)(c - 'A' + 'a') : c;
	}
	out[64] = '\0';
}

static int build_digest_preimage(const struct c6j_val *root, struct cbuf *canon,
				 struct cbuf *pre, char *reason, size_t cap)
{
	const struct c6j_val *arts;
	size_t i, count = 0;
	char line[80];

	if (!root || root->type != C6J_OBJ) {
		set_reason(reason, cap, "-EBADMSG: manifest is not a JSON object");
		return C6SIG_EBADMSG;
	}
	if (canon_write(canon, root, 1)) {
		set_reason(reason, cap, "-EBADMSG: manifest cannot be canonicalised (non-finite number)");
		return C6SIG_EBADMSG;
	}
	arts = obj_get(root, "artifacts");
	if (arts && arts->type == C6J_ARR)
		count = arts->arr_n;

	if (cbuf_puts(pre, C6SIG_DIGEST_DOMAIN "\n")) return C6SIG_ENOMEM;
	snprintf(line, sizeof line, "manifest %lu\n", (unsigned long)canon->n);
	if (cbuf_puts(pre, line)) return C6SIG_ENOMEM;
	if (cbuf_put(pre, canon->p, canon->n)) return C6SIG_ENOMEM;
	snprintf(line, sizeof line, "artifacts %lu\n", (unsigned long)count);
	if (cbuf_puts(pre, line)) return C6SIG_ENOMEM;

	for (i = 0; i < count; i++) {
		const struct c6j_val *a = arts->arr[i];
		const struct c6j_val *fmt, *path, *sha, *size;

		if (!a || a->type != C6J_OBJ) {
			set_reason(reason, cap, "-EBADMSG: manifest digest: artifacts[%lu] is not an object",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		fmt = obj_get(a, "format");
		path = obj_get(a, "path");
		sha = obj_get(a, "sha256");
		size = obj_get(a, "size");
		if (!digest_field_ok(fmt)) {
			set_reason(reason, cap, "-EBADMSG: manifest digest: artifacts[%lu].format is missing",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		if (!digest_field_ok(path)) {
			set_reason(reason, cap, "-EBADMSG: manifest digest: artifacts[%lu].path is missing",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		if (!digest_field_ok(sha)) {
			set_reason(reason, cap, "-EBADMSG: manifest digest: artifacts[%lu].sha256 is missing",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		if (str_has_separator(fmt) || str_has_separator(path)) {
			set_reason(reason, cap,
				   "-EBADMSG: manifest digest: artifacts[%lu] format/path contains '|', newline or NUL",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		if (!sha256_text_ok(sha)) {
			set_reason(reason, cap,
				   "-EBADMSG: manifest digest: artifacts[%lu].sha256 is not 64 hex digits",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		if (!size || size->type != C6J_NUM || !dbl_is_int(size->num) || size->num < 0) {
			set_reason(reason, cap,
				   "-EBADMSG: manifest digest: artifacts[%lu].size is not a non-negative integer",
				   (unsigned long)i);
			return C6SIG_EBADMSG;
		}
		if (cbuf_puts(pre, "artifact ") || str_utf8(fmt, pre) || cbuf_putc(pre, '|') ||
		    str_utf8(path, pre) || cbuf_putc(pre, '|')) {
			return C6SIG_ENOMEM;
		}
		{
			char hex[65];
			lower_hex_in_place(sha, hex);
			if (cbuf_puts(pre, hex))
				return C6SIG_ENOMEM;
		}
		if (cbuf_putc(pre, '|')) return C6SIG_ENOMEM;
		{
			char num[48];
			if (js_number(num, sizeof num, size->num))
				return C6SIG_EBADMSG;
			if (cbuf_puts(pre, num))
				return C6SIG_ENOMEM;
		}
		if (cbuf_putc(pre, '\n'))
			return C6SIG_ENOMEM;
	}
	return C6SIG_OK;
}

static int digest_from_text(const uint8_t *text, size_t n, char **canonical,
			    char digest_hex[65], uint8_t digest_raw[32], char *reason,
			    size_t cap)
{
	struct c6j_val *root;
	struct cbuf canon = { 0 }, pre = { 0 };
	int rc;

	root = json_parse(text, n, reason, cap);
	if (!root)
		return C6SIG_EBADMSG;
	rc = build_digest_preimage(root, &canon, &pre, reason, cap);
	if (rc == C6SIG_OK) {
		c6sig_sha256(pre.p, pre.n, digest_raw);
		c6sig_hex(digest_raw, 32, digest_hex);
		if (canonical) {
			/* the canonical text is NUL-terminated by cbuf_put already */
			*canonical = (char *)canon.p;
			canon.p = NULL;
		}
	}
	cbuf_free(&canon);
	cbuf_free(&pre);
	json_free(root);
	return rc;
}

int c6sig_manifest_digest(const uint8_t *manifest, size_t n, char digest[65],
			  char *reason, size_t reason_len)
{
	uint8_t raw[32];
	return digest_from_text(manifest, n, NULL, digest, raw, reason, reason_len);
}

int c6sig_canonical(const uint8_t *manifest, size_t n, char **canonical,
		    char digest[65], char *reason, size_t reason_len)
{
	uint8_t raw[32];
	if (canonical)
		*canonical = NULL;
	return digest_from_text(manifest, n, canonical, digest, raw, reason, reason_len);
}

/* ------------------------------------------------------------------------- */
/* §7 ustar reader and gzip/DEFLATE inflate                                  */
/* ------------------------------------------------------------------------- */

#define TAR_BLOCK 512

struct tar_member {
	uint8_t *name;
	size_t name_n;
	size_t size;
	const uint8_t *data;
	uint8_t type; /* 0 = regular file, 5 = directory, other = ignored */
};

struct tar_reader {
	struct tar_member *m;
	size_t n;
	size_t cap;
};

static void tar_free(struct tar_reader *t)
{
	free(t->m);
	t->m = NULL;
	t->n = t->cap = 0;
}

static int tar_field(const uint8_t *hdr, size_t off, size_t len, size_t *out)
{
	size_t i = off, end = off + len, v = 0, digits = 0;

	while (i < end && (hdr[i] == ' ' || hdr[i] == '\0'))
		i++;
	while (i < end && hdr[i] >= '0' && hdr[i] <= '7') {
		if (v > (~(size_t)0 >> 3))
			return -1;
		v = (v << 3) | (size_t)(hdr[i] - '0');
		i++;
		digits++;
	}
	while (i < end && (hdr[i] == ' ' || hdr[i] == '\0'))
		i++;
	if (digits == 0)
		return 0;
	if (i != end)
		return -1;
	*out = v;
	return 0;
}

static unsigned tar_checksum(const uint8_t *hdr)
{
	unsigned sum = 0;
	size_t i;
	for (i = 0; i < TAR_BLOCK; i++)
		sum += (i >= 148 && i < 156) ? 0x20u : (unsigned)hdr[i];
	return sum;
}

/* Read every member; mirrors tools/c6app-manifest.mjs tarMembers(): header
 * checksums are verified, PAX is rejected, trailing garbage is an error. */
static int tar_read(const uint8_t *buf, size_t n, struct tar_reader *out,
		    char *reason, size_t cap)
{
	size_t p = 0;
	int saw_end = 0;

	memset(out, 0, sizeof *out);
	if (n == 0) {
		set_reason(reason, cap, "-EBADMSG: the package file is empty");
		return C6SIG_EBADMSG;
	}
	while (p + TAR_BLOCK <= n) {
		const uint8_t *hdr = buf + p;
		size_t i, size = 0, stored = 0;
		uint8_t type;
		int all_zero = 1;

		for (i = 0; i < TAR_BLOCK; i++) {
			if (hdr[i]) {
				all_zero = 0;
				break;
			}
		}
		if (all_zero) {
			saw_end = 1;
			break;
		}
		if (memcmp(hdr + 257, "ustar", 5) != 0) {
			set_reason(reason, cap,
				   "-EBADMSG: tar member at byte %lu is not a ustar header",
				   (unsigned long)p);
			tar_free(out);
			return C6SIG_EBADMSG;
		}
		if (tar_field(hdr, 148, 8, &stored)) {
			set_reason(reason, cap, "-EBADMSG: tar header checksum field at byte %lu is not octal",
				   (unsigned long)p);
			tar_free(out);
			return C6SIG_EBADMSG;
		}
		if (stored != tar_checksum(hdr)) {
			set_reason(reason, cap,
				   "-EBADMSG: tar header checksum at byte %lu does not match",
				   (unsigned long)p);
			tar_free(out);
			return C6SIG_EBADMSG;
		}
		if (tar_field(hdr, 124, 12, &size)) {
			set_reason(reason, cap, "-EBADMSG: tar size field at byte %lu is not octal",
				   (unsigned long)p);
			tar_free(out);
			return C6SIG_EBADMSG;
		}
		type = hdr[156] ? hdr[156] : '0';
		if (type == 'x' || type == 'g') {
			set_reason(reason, cap,
				   "-ENOTSUP: PAX/global tar extensions are not supported (member at byte %lu)",
				   (unsigned long)p);
			tar_free(out);
			return C6SIG_ENOTSUP;
		}
		if (p + TAR_BLOCK + size > n) {
			set_reason(reason, cap,
				   "-EBADMSG: tar member at byte %lu claims %lu bytes but the archive ends early",
				   (unsigned long)p, (unsigned long)size);
			tar_free(out);
			return C6SIG_EBADMSG;
		}
		if (out->n == out->cap) {
			size_t ncap = out->cap ? out->cap * 2 : 8;
			struct tar_member *m = realloc(out->m, ncap * sizeof *m);
			if (!m) {
				tar_free(out);
				set_reason(reason, cap, "-ENOMEM: out of memory reading the tar");
				return C6SIG_ENOMEM;
			}
			out->m = m;
			out->cap = ncap;
		}
		{
			struct tar_member *m = &out->m[out->n++];
			size_t prefix_n = 0, short_n = 0;
			/* ustar: name[0..100) + prefix[345..500) joined by '/' */
			while (short_n < 100 && hdr[short_n])
				short_n++;
			while (prefix_n < 155 && hdr[345 + prefix_n])
				prefix_n++;
			m->name = xmalloc(short_n + prefix_n + 2);
			if (!m->name) {
				set_reason(reason, cap, "-ENOMEM: out of memory");
				return C6SIG_ENOMEM;
			}
			if (prefix_n) {
				memcpy(m->name, hdr + 345, prefix_n);
				m->name[prefix_n] = '/';
				memcpy(m->name + prefix_n + 1, hdr, short_n);
				m->name_n = prefix_n + 1 + short_n;
			} else {
				memcpy(m->name, hdr, short_n);
				m->name_n = short_n;
			}
			m->name[m->name_n] = 0;
			m->size = size;
			m->data = buf + p + TAR_BLOCK;
			m->type = (type == '0' || type == '\0') ? 0 : (type == '5' ? 5 : 1);
		}
		p += TAR_BLOCK + size + (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
	}
	if (out->n == 0) {
		set_reason(reason, cap, "-EBADMSG: the tar archive has no members");
		tar_free(out);
		return C6SIG_EBADMSG;
	}
	if (!saw_end && p < n) {
		set_reason(reason, cap, "-EBADMSG: trailing garbage after the last tar member");
		tar_free(out);
		return C6SIG_EBADMSG;
	}
	return C6SIG_OK;
}

/* ---- inflate (RFC 1951) ------------------------------------------------- */

#define INFLATE_MAXBITS 15

struct ihuff {
	short count[INFLATE_MAXBITS + 1];
	short symbol[288];
};

struct istate {
	const uint8_t *in;
	size_t in_n;
	size_t in_pos;
	uint32_t bitbuf;
	int bitcnt;
	uint8_t *out;
	size_t out_n;
	size_t out_cap;
	int err;
};

static int ibits(struct istate *s, int need)
{
	int v;
	while (s->bitcnt < need) {
		if (s->in_pos >= s->in_n) {
			s->err = 1;
			return 0;
		}
		s->bitbuf |= (uint32_t)s->in[s->in_pos++] << s->bitcnt;
		s->bitcnt += 8;
	}
	v = (int)(s->bitbuf & ((1u << need) - 1));
	s->bitbuf >>= need;
	s->bitcnt -= need;
	return v;
}

/* Canonical Huffman construction and bit-at-a-time decoding, exactly the
 * accounting in RFC 1951 §3.2.2 (the same shape zlib and Mark Adler's puff.c
 * use; this transcription is our own). */
static int ihuff_build(struct ihuff *h, const short *length, int n)
{
	int symbol, len, left;
	short offs[INFLATE_MAXBITS + 1];

	for (len = 0; len <= INFLATE_MAXBITS; len++)
		h->count[len] = 0;
	for (symbol = 0; symbol < n; symbol++) {
		if (length[symbol] < 0 || length[symbol] > INFLATE_MAXBITS)
			return -1;
		h->count[length[symbol]]++;
	}
	if (h->count[0] == n)
		return 0; /* no codes at all: valid, and decoding one is an error */
	left = 1;
	for (len = 1; len <= INFLATE_MAXBITS; len++) {
		left <<= 1;
		left -= h->count[len];
		if (left < 0)
			return -1; /* over-subscribed */
	}
	offs[1] = 0;
	for (len = 1; len < INFLATE_MAXBITS; len++)
		offs[len + 1] = (short)(offs[len] + h->count[len]);
	for (symbol = 0; symbol < n; symbol++)
		if (length[symbol])
			h->symbol[offs[length[symbol]]++] = (short)symbol;
	return left; /* 0 = complete, >0 = incomplete */
}

static int ihuff_decode(struct istate *s, const struct ihuff *h)
{
	int len, code = 0, first = 0, index = 0, count;

	for (len = 1; len <= INFLATE_MAXBITS; len++) {
		code |= ibits(s, 1);
		if (s->err)
			return -1;
		count = h->count[len];
		if (code - count < first)
			return h->symbol[index + (code - first)];
		index += count;
		first = (first + count) << 1;
		code <<= 1;
	}
	return -1;
}

static int iput(struct istate *s, uint8_t b)
{
	if (s->out_n >= s->out_cap) {
		size_t ncap = s->out_cap ? s->out_cap * 2 : 65536;
		uint8_t *p;
		if (ncap > C6SIG_MAX_UNPACKED)
			ncap = C6SIG_MAX_UNPACKED;
		if (ncap <= s->out_n) {
			s->err = 1;
			return -1;
		}
		p = realloc(s->out, ncap);
		if (!p) {
			s->err = 1;
			return -1;
		}
		s->out = p;
		s->out_cap = ncap;
	}
	s->out[s->out_n++] = b;
	return 0;
}

static int iemit(struct istate *s, size_t dist, size_t len)
{
	if (dist == 0 || dist > s->out_n) {
		s->err = 1;
		return -1;
	}
	while (len--) {
		if (iput(s, s->out[s->out_n - dist]))
			return -1;
	}
	return 0;
}

static const unsigned short ilen_base[29] = {
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43,
	51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
};
static const unsigned char ilen_extra[29] = {
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3,
	3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
};
static const unsigned short idist_base[30] = {
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385,
	513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
};
static const unsigned char idist_extra[30] = {
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7,
	8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
};

static int icodes(struct istate *s, const struct ihuff *lencode,
		  const struct ihuff *distcode)
{
	for (;;) {
		int sym = ihuff_decode(s, lencode);
		if (sym < 0) {
			s->err = 1;
			return -1;
		}
		if (sym < 256) {
			if (iput(s, (uint8_t)sym))
				return -1;
			continue;
		}
		if (sym == 256)
			return 0;
		sym -= 257;
		if (sym >= 29) {
			s->err = 1;
			return -1;
		}
		{
			size_t len = ilen_base[sym];
			int extra = ilen_extra[sym];
			int dsym, dextra;
			size_t dist;
			if (extra)
				len += (size_t)ibits(s, extra);
			dsym = ihuff_decode(s, distcode);
			if (dsym < 0 || dsym >= 30 || s->err) {
				s->err = 1;
				return -1;
			}
			dextra = idist_extra[dsym];
			dist = idist_base[dsym];
			if (dextra)
				dist += (size_t)ibits(s, dextra);
			if (s->err || iemit(s, dist, len))
				return -1;
		}
	}
}

static int ifixed(struct istate *s)
{
	static struct ihuff lencode, distcode;
	static int built;
	short lengths[288];
	int i;

	if (!built) {
		for (i = 0; i < 144; i++)
			lengths[i] = 8;
		for (; i < 256; i++)
			lengths[i] = 9;
		for (; i < 280; i++)
			lengths[i] = 7;
		for (; i < 288; i++)
			lengths[i] = 8;
		if (ihuff_build(&lencode, lengths, 288) < 0)
			return -1;
		for (i = 0; i < 30; i++)
			lengths[i] = 5;
		if (ihuff_build(&distcode, lengths, 30) < 0)
			return -1;
		built = 1;
	}
	return icodes(s, &lencode, &distcode);
}

static int idynamic(struct istate *s)
{
	static const unsigned char order[19] = {
		16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
	};
	short lengths[320];
	struct ihuff lencode, distcode, codelen;
	int nlen, ndist, ncode, i;

	nlen = ibits(s, 5) + 257;
	ndist = ibits(s, 5) + 1;
	ncode = ibits(s, 4) + 4;
	if (s->err || nlen > 286 || ndist > 30) {
		s->err = 1;
		return -1;
	}
	for (i = 0; i < 19; i++)
		lengths[i] = 0;
	for (i = 0; i < ncode; i++)
		lengths[order[i]] = (short)ibits(s, 3);
	if (s->err || ihuff_build(&codelen, lengths, 19) != 0) {
		s->err = 1;
		return -1;
	}
	for (i = 0; i < nlen + ndist;) {
		int sym = ihuff_decode(s, &codelen);
		if (s->err || sym < 0 || sym > 18) {
			s->err = 1;
			return -1;
		}
		if (sym < 16) {
			lengths[i++] = (short)sym;
		} else {
			int rep, val = 0;
			if (sym == 16) {
				if (i == 0) {
					s->err = 1;
					return -1;
				}
				val = lengths[i - 1];
				rep = 3 + ibits(s, 2);
			} else if (sym == 17) {
				rep = 3 + ibits(s, 3);
			} else {
				rep = 11 + ibits(s, 7);
			}
			if (s->err || i + rep > nlen + ndist) {
				s->err = 1;
				return -1;
			}
			while (rep--)
				lengths[i++] = (short)val;
		}
	}
	if (lengths[256] == 0) {
		/* no end-of-block code: the stream can never terminate */
		s->err = 1;
		return -1;
	}
	if (ihuff_build(&lencode, lengths, nlen) < 0 ||
	    ihuff_build(&distcode, lengths + nlen, ndist) < 0) {
		s->err = 1;
		return -1;
	}
	return icodes(s, &lencode, &distcode);
}

static int istored(struct istate *s)
{
	size_t len, nlen;

	s->bitbuf = 0;
	s->bitcnt = 0;
	if (s->in_pos + 4 > s->in_n) {
		s->err = 1;
		return -1;
	}
	len = (size_t)s->in[s->in_pos] | ((size_t)s->in[s->in_pos + 1] << 8);
	nlen = (size_t)s->in[s->in_pos + 2] | ((size_t)s->in[s->in_pos + 3] << 8);
	s->in_pos += 4;
	if (len != (~nlen & 0xffffu) || s->in_pos + len > s->in_n) {
		s->err = 1;
		return -1;
	}
	while (len--) {
		if (iput(s, s->in[s->in_pos++]))
			return -1;
	}
	return 0;
}

static int inflate_raw(const uint8_t *in, size_t n, uint8_t **out, size_t *out_n)
{
	struct istate s;
	int last = 0;

	memset(&s, 0, sizeof s);
	s.in = in;
	s.in_n = n;
	do {
		int type;
		last = ibits(&s, 1);
		type = ibits(&s, 2);
		if (s.err)
			break;
		if (type == 0)
			istored(&s);
		else if (type == 1)
			ifixed(&s);
		else if (type == 2)
			idynamic(&s);
		else
			s.err = 1;
	} while (!s.err && !last);
	if (s.err || !last) {
		free(s.out);
		return -1;
	}
	*out = s.out;
	*out_n = s.out_n;
	return 0;
}

static uint32_t crc32_buf(const uint8_t *p, size_t n)
{
	static uint32_t table[256];
	static int built;
	uint32_t crc = 0xffffffffu;
	size_t i;

	if (!built) {
		uint32_t c;
		int k, j;
		for (k = 0; k < 256; k++) {
			c = (uint32_t)k;
			for (j = 0; j < 8; j++)
				c = (c & 1) ? 0xedb88320u ^ (c >> 1) : c >> 1;
			table[k] = c;
		}
		built = 1;
	}
	for (i = 0; i < n; i++)
		crc = table[(crc ^ p[i]) & 0xff] ^ (crc >> 8);
	return crc ^ 0xffffffffu;
}

int c6sig_is_gzip(const void *p, size_t n)
{
	const uint8_t *b = p;
	return n >= 2 && b[0] == 0x1f && b[1] == 0x8b;
}

int c6sig_gunzip(const uint8_t *gz, size_t n, uint8_t **out, size_t *out_n)
{
	size_t pos = 10;
	uint8_t flg;
	uint8_t *raw = NULL;
	size_t raw_n = 0;
	uint32_t crc, isize;

	if (out)
		*out = NULL;
	if (out_n)
		*out_n = 0;
	if (!c6sig_is_gzip(gz, n) || n < 18)
		return C6SIG_EBADMSG;
	if (gz[2] != 8)
		return C6SIG_ENOTSUP; /* not DEFLATE */
	flg = gz[3];
	if (pos > n)
		return C6SIG_EBADMSG;
	if (flg & 4) { /* FEXTRA */
		size_t xlen;
		if (pos + 2 > n)
			return C6SIG_EBADMSG;
		xlen = (size_t)gz[pos] | ((size_t)gz[pos + 1] << 8);
		pos += 2 + xlen;
	}
	if (flg & 8) { /* FNAME */
		while (pos < n && gz[pos])
			pos++;
		pos++;
	}
	if (flg & 16) { /* FCOMMENT */
		while (pos < n && gz[pos])
			pos++;
		pos++;
	}
	if (flg & 2) /* FHCRC */
		pos += 2;
	if (pos >= n || pos + 8 > n)
		return C6SIG_EBADMSG;
	if (inflate_raw(gz + pos, n - pos - 8, &raw, &raw_n))
		return C6SIG_EBADMSG;
	crc = (uint32_t)gz[n - 8] | ((uint32_t)gz[n - 7] << 8) |
	      ((uint32_t)gz[n - 6] << 16) | ((uint32_t)gz[n - 5] << 24);
	isize = (uint32_t)gz[n - 4] | ((uint32_t)gz[n - 3] << 8) |
		((uint32_t)gz[n - 2] << 16) | ((uint32_t)gz[n - 1] << 24);
	if (crc != crc32_buf(raw, raw_n) || isize != (uint32_t)raw_n) {
		free(raw);
		return C6SIG_EBADMSG;
	}
	{
		uint8_t *p = realloc(raw, raw_n + 1);
		if (!p) {
			free(raw);
			return C6SIG_ENOMEM;
		}
		p[raw_n] = 0;
		raw = p;
	}
	*out = raw;
	*out_n = raw_n;
	return C6SIG_OK;
}

/* ------------------------------------------------------------------------- */
/* §8 trust store and policy (docs §8.3)                                     */
/* ------------------------------------------------------------------------- */

/* Only the first failure is kept, like reasons[0] in the Node result. */
static void first_reason(char *reason, size_t cap, const char *fmt, ...)
{
	va_list ap;
	if (!reason || !cap || reason[0])
		return;
	va_start(ap, fmt);
	vsnprintf(reason, cap, fmt, ap);
	va_end(ap);
}

static int cp_to_ascii(const struct c6j_val *v, char *out, size_t cap)
{
	size_t i;
	if (!v || v->type != C6J_STR || v->cp_n + 1 > cap)
		return -1;
	for (i = 0; i < v->cp_n; i++) {
		if (v->cp[i] == 0 || v->cp[i] > 0x7f)
			return -1;
		out[i] = (char)v->cp[i];
	}
	out[v->cp_n] = '\0';
	return 0;
}

static char *path_join(const char *dir, const char *name, const char *suffix)
{
	size_t dl = strlen(dir), nl = strlen(name);
	char *p = xmalloc(dl + nl + 4);
	if (!p)
		return NULL;
	memcpy(p, dir, dl);
	p[dl] = '/';
	memcpy(p + dl + 1, name, nl);
	p[dl + 1 + nl] = '\0';
	if (suffix) {
		size_t sl = strlen(suffix);
		memcpy(p + dl + 1 + nl, suffix, sl + 1);
	}
	return p;
}

/* dirname() without touching the caller's buffer. */
static char *dir_parent(const char *dir)
{
	size_t n = strlen(dir);
	char *p;

	if (!strchr(dir, '/')) {
		p = xmalloc(2);
		if (p) {
			p[0] = '.';
			p[1] = '\0';
		}
		return p;
	}
	while (n > 1 && dir[n - 1] == '/')
		n--;
	while (n > 1 && dir[n - 1] != '/')
		n--;
	while (n > 1 && dir[n - 1] == '/')
		n--;
	p = xmalloc(n + 1);
	if (!p)
		return NULL;
	memcpy(p, dir, n);
	p[n] = '\0';
	return p;
}

static int file_exists(const char *path)
{
	struct stat st;
	return stat(path, &st) == 0;
}

/* Read a whole small file.  Returns 0, C6SIG_ENOENT or C6SIG_EIO. */
static int read_file(const char *path, uint8_t **out, size_t *out_n)
{
	FILE *f = fopen(path, "rb");
	size_t cap = 4096, n = 0;
	uint8_t *buf;

	*out = NULL;
	*out_n = 0;
	if (!f)
		return errno == ENOENT || errno == ENOTDIR ? C6SIG_ENOENT : C6SIG_EIO;
	buf = xmalloc(cap + 1);
	if (!buf) {
		fclose(f);
		return C6SIG_ENOMEM;
	}
	for (;;) {
		size_t got;
		if (n == cap) {
			uint8_t *p;
			cap *= 2;
			p = realloc(buf, cap + 1);
			if (!p) {
				free(buf);
				fclose(f);
				return C6SIG_ENOMEM;
			}
			buf = p;
			if (cap > 65536) {
				free(buf);
				fclose(f);
				return C6SIG_EBADMSG;
			}
		}
		got = fread(buf + n, 1, cap - n, f);
		n += got;
		if (got == 0)
			break;
	}
	fclose(f);
	buf[n] = 0;
	*out = buf;
	*out_n = n;
	return 0;
}

struct anchor {
	uint8_t raw[32];
	int raw_len;   /* 32 for ed25519 */
	int is_p256;   /* 65-byte uncompressed point: keyId known, alg unsupported */
};

/* A trust.d file is "# comments" plus either SPKI PEM or base64 of the raw
 * key (what `c6app-sign keygen` writes).  The raw form is what keeps the C
 * verifier free of an ASN.1 parser; the PEM form is accepted only for the
 * fixed Ed25519 SPKI prefix. */
static int parse_anchor(const uint8_t *text, size_t n, struct anchor *a)
{
	char *s = xmalloc(n + 1);
	size_t i, token_start = 0, token_len = 0;
	uint8_t *der = NULL;
	size_t der_n = 0;
	int have_pem = 0;

	if (!s)
		return C6SIG_ENOMEM;
	memcpy(s, text, n);
	s[n] = '\0';
	memset(a, 0, sizeof *a);

	for (i = 0; i + 10 < n; i++) {
		if (memcmp(s + i, "-----BEGIN", 10) == 0) {
			have_pem = 1;
			break;
		}
	}
	if (have_pem) {
		size_t b = 0, e = n;
		char *body;
		for (i = 0; i + 10 < n; i++)
			if (memcmp(s + i, "-----BEGIN", 10) == 0) {
				b = i;
				break;
			}
		for (i = b; i + 8 < n; i++)
			if (memcmp(s + i, "-----END", 8) == 0) {
				e = i;
				break;
			}
		if (e == n || e <= b) {
			free(s);
			return C6SIG_EKEYREJECTED;
		}
		/* body = everything after the BEGIN line's newline, up to END */
		b = b + 10;
		while (b < e && s[b] != '\n')
			b++;
		body = s + b;
		der = xmalloc((e - b) * 3 / 4 + 8);
		if (!der) {
			free(s);
			return C6SIG_ENOMEM;
		}
		if (c6sig_b64_decode(body, der, (e - b) * 3 / 4 + 8, &der_n) != 0 ||
		    der_n <= 0) {
			free(der);
			free(s);
			return C6SIG_EKEYREJECTED;
		}
		if (der_n == 44 && memcmp(der, "\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00", 12) == 0) {
			memcpy(a->raw, der + 12, 32);
			a->raw_len = 32;
		} else {
			free(der);
			free(s);
			return C6SIG_ENOTSUP;
		}
		free(der);
		free(s);
		return 0;
	}

	/* first non-comment line that looks like base64 */
	for (i = 0; i < n;) {
		size_t start = i, end;
		while (i < n && s[i] != '\n')
			i++;
		end = i;
		if (i < n)
			i++;
		while (start < end && (s[start] == ' ' || s[start] == '\t'))
			start++;
		while (end > start && (s[end - 1] == ' ' || s[end - 1] == '\t' ||
				       s[end - 1] == '\r'))
			end--;
		if (start == end || s[start] == '#')
			continue;
		{
			size_t k, ok = 1;
			for (k = start; k < end; k++) {
				if (b64_val((unsigned char)s[k]) < 0 && s[k] != '=') {
					ok = 0;
					break;
				}
			}
			if (!ok)
				continue;
		}
		token_start = start;
		token_len = end - start;
		break;
	}
	if (token_len == 0) {
		free(s);
		return C6SIG_EKEYREJECTED;
	}
	{
		uint8_t tmp[128];
		size_t got = 0;
		char *token = xmalloc(token_len + 1);
		if (!token) {
			free(s);
			return C6SIG_ENOMEM;
		}
		memcpy(token, s + token_start, token_len);
		token[token_len] = '\0';
		if (c6sig_b64_decode(token, tmp, sizeof tmp, &got) != 0) {
			free(token);
			free(s);
			return C6SIG_EKEYREJECTED;
		}
		free(token);
		if (got == 32) {
			memcpy(a->raw, tmp, 32);
			a->raw_len = 32;
		} else if (got == 65 && tmp[0] == 0x04) {
			a->is_p256 = 1;
			memcpy(a->raw, tmp, 32);
			a->raw_len = 32;
		} else {
			free(s);
			return C6SIG_EKEYREJECTED;
		}
	}
	free(s);
	return 0;
}

/* Load <trust_dir>/<keyId>.pub and cross-check that it really hashes to its
 * own file name (renaming an anchor must never widen the trust set). */
static int load_anchor(const char *trust_dir, const char *key_id, struct anchor *a,
		       char *reason, size_t cap)
{
	char *file, *name;
	uint8_t *text = NULL, raw[32], hash[32];
	size_t text_n = 0;
	char actual[33];
	int rc;

	name = xmalloc(strlen(key_id) + 5);
	if (!name) {
		set_reason(reason, cap, "-ENOMEM: out of memory");
		return C6SIG_ENOMEM;
	}
	sprintf(name, "%s.pub", key_id);
	file = path_join(trust_dir, name, NULL);
	free(name);
	if (!file) {
		set_reason(reason, cap, "-ENOMEM: out of memory");
		return C6SIG_ENOMEM;
	}
	rc = read_file(file, &text, &text_n);
	if (rc == C6SIG_ENOENT) {
		first_reason(reason, cap, "-EKEYREJECTED: keyId=%s is not in the trust store (%s)",
			     key_id, trust_dir);
		free(file);
		return C6SIG_ENOENT;
	}
	if (rc != 0) {
		first_reason(reason, cap, "-EKEYREJECTED: trust anchor %s is unreadable", file);
		free(file);
		return C6SIG_EKEYREJECTED;
	}
	rc = parse_anchor(text, text_n, a);
	free(text);
	if (rc == C6SIG_ENOTSUP) {
		first_reason(reason, cap,
			     "-EKEYREJECTED: trust anchor %s holds an unsupported key (ed25519 only)",
			     file);
		free(file);
		return C6SIG_EKEYREJECTED;
	}
	if (rc != 0) {
		first_reason(reason, cap, "-EKEYREJECTED: trust anchor %s is unreadable (%s)",
			     file, c6sig_errname(rc));
		free(file);
		return C6SIG_EKEYREJECTED;
	}
	c6sig_sha256(a->raw, 32, hash);
	c6sig_hex(hash, 16, actual);
	if (strcmp(actual, key_id) != 0) {
		first_reason(reason, cap,
			     "-EKEYREJECTED: trust anchor file name %s does not match its key (%s)",
			     file, actual);
		free(file);
		return C6SIG_EKEYREJECTED;
	}
	(void)raw;
	free(file);
	return 0;
}

/* ------------------------------------------------------------------------- */
/* §9 c6sig_verify_package()                                                 */
/* ------------------------------------------------------------------------- */

static int is_known_artifact_format(const char *fmt)
{
	return strcmp(fmt, "x64") == 0 || strcmp(fmt, "c6wasm") == 0 ||
	       strcmp(fmt, "arm64") == 0 || strcmp(fmt, "riscv64") == 0;
}

static int is_known_role(const char *role)
{
	return strcmp(role, "publisher") == 0 || strcmp(role, "repository") == 0 ||
	       strcmp(role, "distro") == 0;
}

/* "a/b/manifest.json" -> "manifest.json", like path.posix.basename. */
static const uint8_t *member_basename(const uint8_t *name, size_t n, size_t *out_n)
{
	size_t i = n;
	while (i > 0 && name[i - 1] != '/')
		i--;
	*out_n = n - i;
	return name + i;
}

/* normaliseMemberName() in the Node library: one leading "./", then all
 * leading '/'.  Declaration paths and tar member names are compared this way. */
static void norm_name(const uint8_t *in, size_t n, const uint8_t **out, size_t *out_n)
{
	size_t i = 0;
	if (n >= 2 && in[0] == '.' && in[1] == '/') {
		i = 2;
	} else if (n >= 1 && in[0] == '/') {
		while (i < n && in[i] == '/')
			i++;
	}
	if (i > n)
		i = n;
	*out = in + i;
	*out_n = n - i;
}

static const struct tar_member *find_member(const struct tar_reader *t,
					     const uint8_t *path, size_t path_n)
{
	size_t i;
	for (i = 0; i < t->n; i++) {
		const uint8_t *a, *b;
		size_t an, bn;
		if (t->m[i].type != 0)
			continue;
		norm_name(t->m[i].name, t->m[i].name_n, &a, &an);
		norm_name(path, path_n, &b, &bn);
		if (an == bn && (an == 0 || memcmp(a, b, an) == 0))
			return &t->m[i];
	}
	return NULL;
}

static void info_init(struct c6sig_info *info)
{
	if (!info)
		return;
	memset(info, 0, sizeof *info);
}

static void info_copy_str(char *dst, size_t cap, const char *src)
{
	if (!src || cap == 0)
		return;
	snprintf(dst, cap, "%s", src);
}

int c6sig_verify_package_ex(const uint8_t *tar, size_t n, const char *trust_dir,
			    const char *revoked_dir, int policy,
			    struct c6sig_info *info, char *reason, size_t reason_len)
{
	const uint8_t *buf;
	const uint8_t *manifest_text;
	size_t manifest_n;
	uint8_t *plain = NULL;
	size_t plain_n = 0;
	struct tar_reader tars;
	int have_tar = 0;
	struct c6j_val *root = NULL;
	struct cbuf canon = { 0 }, pre = { 0 };
	uint8_t digest_raw[32];
	char digest_hex[65];
	char *tdir = NULL, *rdir = NULL;
	int rc, art_rc = C6SIG_OK;
	size_t i;
	const struct c6j_val *sigs, *arts;

	if (reason && reason_len)
		reason[0] = '\0';
	info_init(info);
	memset(&tars, 0, sizeof tars);
	if (!tar || n == 0) {
		set_reason(reason, reason_len, "-EINVAL: no package bytes");
		return C6SIG_EINVAL;
	}
	if (policy != C6SIG_POLICY_REQUIRE && policy != C6SIG_POLICY_ALLOW_UNSIGNED &&
	    policy != C6SIG_POLICY_STRICT) {
		set_reason(reason, reason_len,
			   "-EPOLICY: unknown signature policy %d (known: require, allow-unsigned, strict)",
			   policy);
		return C6SIG_EPOLICY;
	}
	if (trust_dir) {
		tdir = xstrdup(trust_dir);
	} else {
		tdir = xstrdup(C6SIG_DEFAULT_TRUST_DIR);
	}
	if (revoked_dir) {
		rdir = xstrdup(revoked_dir);
	} else if (trust_dir) {
		char *parent = dir_parent(trust_dir);
		rdir = parent ? path_join(parent, "revoked.d", NULL) : NULL;
		free(parent);
	} else {
		rdir = xstrdup(C6SIG_DEFAULT_REVOKED_DIR);
	}
	if (!tdir || !rdir) {
		set_reason(reason, reason_len, "-ENOMEM: out of memory");
		rc = C6SIG_ENOMEM;
		goto done;
	}

	buf = tar;
	if (c6sig_is_gzip(tar, n)) {
		rc = c6sig_gunzip(tar, n, &plain, &plain_n);
		if (rc != C6SIG_OK) {
			set_reason(reason, reason_len,
				   "-EBADMSG: gzip container cannot be inflated (%s)",
				   c6sig_errname(rc));
			goto done;
		}
		buf = plain;
		n = plain_n;
	}

	/* Container: bare manifest.json (tooling form) or ustar (§0.2). */
	{
		size_t s = 0;
		if (n >= 3 && buf[0] == 0xef && buf[1] == 0xbb && buf[2] == 0xbf)
			s = 3; /* UTF-8 BOM, stripped by readPackage() too */
		while (s < n && (buf[s] == ' ' || buf[s] == '\t' || buf[s] == '\n' ||
				 buf[s] == '\r'))
			s++;
		if (s < n && buf[s] == '{') {
			/* readPackage() only strips the BOM for detection, then hands the
			 * whole buffer to JSON.parse, so a BOM is an -EBADMSG there too. */
			manifest_text = buf;
			manifest_n = n;
		} else if (n >= TAR_BLOCK && memcmp(buf + 257, "ustar", 5) == 0) {
			rc = tar_read(buf, n, &tars, reason, reason_len);
			if (rc != C6SIG_OK)
				goto done;
			have_tar = 1;
			{
				const struct tar_member *first = NULL;
				size_t bn = 0;
				const uint8_t *base;
				for (i = 0; i < tars.n; i++)
					if (tars.m[i].type == 0) {
						first = &tars.m[i];
						break;
					}
				base = first ? member_basename(first->name, first->name_n, &bn) : NULL;
				if (!first || bn != strlen(C6SIG_MANIFEST_NAME) ||
				    memcmp(base, C6SIG_MANIFEST_NAME, bn) != 0) {
					set_reason(reason, reason_len,
						   "-EBADMSG: the first tar member is '%s', not '%s' "
						   "(%s requires it first)",
						   first ? (const char *)first->name : "(none)",
						   C6SIG_MANIFEST_NAME, C6SIG_CONTAINER_FORMAT);
					rc = C6SIG_EBADMSG;
					goto done;
				}
				manifest_text = first->data;
				manifest_n = first->size;
			}
		} else {
			set_reason(reason, reason_len,
				   "-EBADMSG: not a %s container (neither a JSON manifest nor a ustar tar)",
				   C6SIG_CONTAINER_FORMAT);
			rc = C6SIG_EBADMSG;
			goto done;
		}
	}

	root = json_parse(manifest_text, manifest_n, reason, reason_len);
	if (!root) {
		rc = C6SIG_EBADMSG;
		goto done;
	}

	rc = build_digest_preimage(root, &canon, &pre, reason, reason_len);
	if (rc != C6SIG_OK)
		goto done;
	c6sig_sha256(pre.p, pre.n, digest_raw);
	c6sig_hex(digest_raw, 32, digest_hex);
	if (info)
		snprintf(info->digest, sizeof info->digest, "%s", digest_hex);

	/* ---- signatures under the policy (§8.3) ---- */
	sigs = obj_get(root, "signatures");
	{
		size_t nsig = (sigs && sigs->type == C6J_ARR) ? sigs->arr_n : 0;
		size_t valid_trusted = 0;
		int fatal = C6SIG_OK;
		int all_trusted_valid = 1;
		int any_revoked = 0;
		int has_publisher = 0;
		char signer_key[33] = "", signer_role[16] = "", signer_alg[16] = "";

		if (info)
			info->n_signatures = (unsigned long)nsig;
		for (i = 0; i < nsig; i++) {
			const struct c6j_val *s = sigs->arr[i];
			const struct c6j_val *v_alg, *v_key, *v_sig, *v_role;
			char alg[32] = "", keyid[40] = "", role[24] = "";
			uint8_t sigbuf[256];
			size_t sig_n = 0;
			struct anchor a;
			char *anchor_path = NULL;
			memset(&a, 0, sizeof a);

			if (!s || s->type != C6J_OBJ) {
				first_reason(reason, reason_len,
					     "-EBADMSG: signatures[%lu] is not an object; keyId=(none) alg=(none)",
					     (unsigned long)i);
				if (!fatal)
					fatal = C6SIG_EBADMSG;
				all_trusted_valid = 0;
				continue;
			}
			v_alg = obj_get(s, "alg");
			v_key = obj_get(s, "keyId");
			v_sig = obj_get(s, "sig");
			v_role = obj_get(s, "role");
			cp_to_ascii(v_alg, alg, sizeof alg);
			cp_to_ascii(v_key, keyid, sizeof keyid);
			cp_to_ascii(v_role, role, sizeof role);

			if (strcmp(alg, "ed25519") != 0 && strcmp(alg, "ecdsa-p256-sha256") != 0) {
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: signatures[%lu]: unsupported algorithm '%s' "
					     "(known: ed25519, ecdsa-p256-sha256), keyId=%s",
					     (unsigned long)i, alg[0] ? alg : "(none)",
					     keyid[0] ? keyid : "(none)");
				if (!fatal)
					fatal = C6SIG_EKEYREJECTED;
				all_trusted_valid = 0;
				continue;
			}
			if (!is_known_role(role)) {
				first_reason(reason, reason_len,
					     "-EBADMSG: signatures[%lu]: role '%s' is not publisher/repository/distro, "
					     "keyId=%s",
					     (unsigned long)i, role, keyid[0] ? keyid : "(none)");
				if (!fatal)
					fatal = C6SIG_EBADMSG;
				all_trusted_valid = 0;
				continue;
			}
			if (!is_hex_lower(keyid, 16)) {
				first_reason(reason, reason_len,
					     "-EBADMSG: signatures[%lu]: keyId '%s' is not a 16-byte sha256 "
					     "fingerprint",
					     (unsigned long)i, keyid);
				if (!fatal)
					fatal = C6SIG_EBADMSG;
				all_trusted_valid = 0;
				continue;
			}
			if (!v_sig || v_sig->type != C6J_STR || v_sig->cp_n == 0 ||
			    cp_to_ascii(v_sig, (char *)sigbuf, sizeof sigbuf) != 0 ||
			    c6sig_b64_decode((char *)sigbuf, sigbuf, sizeof sigbuf, &sig_n) != 0 ||
			    sig_n == 0) {
				first_reason(reason, reason_len,
					     "-EBADMSG: signatures[%lu]: sig is missing or not base64, "
					     "keyId=%s alg=%s",
					     (unsigned long)i, keyid, alg);
				if (!fatal)
					fatal = C6SIG_EBADMSG;
				all_trusted_valid = 0;
				continue;
			}
			anchor_path = path_join(rdir, keyid, NULL);
			if (anchor_path && file_exists(anchor_path)) {
				any_revoked = 1;
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: signatures[%lu]: keyId=%s alg=%s is revoked in %s",
					     (unsigned long)i, keyid, alg, rdir);
				if (!fatal)
					fatal = C6SIG_EKEYREJECTED;
				all_trusted_valid = 0;
				free(anchor_path);
				continue;
			}
			free(anchor_path);
			{
				char anchor_reason[C6SIG_MAX_REASON];
				anchor_reason[0] = '\0';
				rc = load_anchor(tdir, keyid, &a, anchor_reason,
						 sizeof anchor_reason);
				if (rc != C6SIG_OK) {
					first_reason(reason, reason_len, "%s",
						     anchor_reason[0] ? anchor_reason
								      : "-EKEYREJECTED: keyId is not trusted");
					if (!fatal)
						fatal = C6SIG_EKEYREJECTED;
					all_trusted_valid = 0;
					rc = C6SIG_OK;
					continue;
				}
			}
			/* trusted */
			if (a.is_p256 || strcmp(alg, "ed25519") != 0) {
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: signatures[%lu]: keyId=%s alg=%s is not "
					     "supported by this verifier (ed25519 only)",
					     (unsigned long)i, keyid, alg);
				if (!fatal)
					fatal = C6SIG_EKEYREJECTED;
				all_trusted_valid = 0;
				continue;
			}
			if (sig_n != 64 ||
			    c6sig_ed25519_verify(sigbuf, digest_raw, 32, a.raw) != 0) {
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: signatures[%lu]: keyId=%s alg=%s signature "
					     "does not verify over digest %s",
					     (unsigned long)i, keyid, alg, digest_hex);
				if (!fatal)
					fatal = C6SIG_EKEYREJECTED;
				all_trusted_valid = 0;
				continue;
			}
			valid_trusted++;
			if (strcmp(role, "publisher") == 0)
				has_publisher = 1;
			if (!signer_key[0] ||
			    (strcmp(role, "publisher") == 0 && strcmp(signer_role, "publisher") != 0)) {
				info_copy_str(signer_key, sizeof signer_key, keyid);
				info_copy_str(signer_role, sizeof signer_role, role);
				info_copy_str(signer_alg, sizeof signer_alg, alg);
			}
		}

		if (policy == C6SIG_POLICY_ALLOW_UNSIGNED) {
			int unsigned_ok = (nsig == 0) || valid_trusted == 0;
			if (info) {
				info->insecure = unsigned_ok;
				info->unsigned_ok = (nsig == 0);
				info->signed_ok = valid_trusted > 0;
				/* a valid signature is still reported when there is one, so
				 * the caller can record who signed even if it may not
				 * enforce the result */
				if (valid_trusted && signer_key[0]) {
					info_copy_str(info->key_id, sizeof info->key_id, signer_key);
					info_copy_str(info->role, sizeof info->role, signer_role);
					info_copy_str(info->alg, sizeof info->alg, signer_alg);
				}
			}
			if (nsig == 0)
				first_reason(reason, reason_len,
					     "-ENOSIG: policy allow-unsigned: the manifest carries no "
					     "signature; record verified:false insecure:true");
			else if (valid_trusted == 0)
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: policy allow-unsigned: none of the %lu "
					     "signature(s) is trusted and valid; record insecure:true",
					     (unsigned long)nsig);
			rc = any_revoked ? C6SIG_EKEYREJECTED : C6SIG_OK;
			goto artifacts;
		}
		if (nsig == 0) {
			first_reason(reason, reason_len,
				     "-ENOSIG: policy %s: the manifest carries no signature (%s)",
				     c6sig_policy_name(policy),
				     policy == C6SIG_POLICY_STRICT
					     ? "strict needs every signature trusted"
					     : "require needs one valid signature");
			rc = C6SIG_ENOSIG;
			goto done;
		}
		if (policy == C6SIG_POLICY_REQUIRE) {
			if (valid_trusted == 0) {
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: policy require: no trusted, non-revoked, valid "
					     "signature among %lu",
					     (unsigned long)nsig);
				rc = fatal ? fatal : C6SIG_EKEYREJECTED;
				goto done;
			}
			/* One trusted signature suffices: untrusted extras are reported,
			 * not fatal (that is what `strict` rejects). */
			rc = any_revoked ? C6SIG_EKEYREJECTED : C6SIG_OK;
			if (info && valid_trusted) {
				info->signed_ok = 1;
				info_copy_str(info->key_id, sizeof info->key_id, signer_key);
				info_copy_str(info->role, sizeof info->role, signer_role);
				info_copy_str(info->alg, sizeof info->alg, signer_alg);
			}
			if (rc != C6SIG_OK) {
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: policy require: a revoked keyId is present "
					     "in the package (%lu signature(s))",
					     (unsigned long)nsig);
				goto done;
			}
			goto artifacts;
		}
		/* strict */
		{
			int ok = all_trusted_valid && has_publisher && !any_revoked;
			if (info && ok) {
				info->signed_ok = 1;
				info_copy_str(info->key_id, sizeof info->key_id, signer_key);
				info_copy_str(info->role, sizeof info->role, signer_role);
				info_copy_str(info->alg, sizeof info->alg, signer_alg);
			}
			if (!ok) {
				first_reason(reason, reason_len,
					     "-EKEYREJECTED: policy strict: %s%s",
					     has_publisher ? "" : "no trusted publisher signature; ",
					     all_trusted_valid
						     ? ""
						     : "not every signature is trusted and valid");
				rc = fatal ? fatal : C6SIG_EKEYREJECTED;
				goto done;
			}
			rc = C6SIG_OK;
			goto artifacts;
		}
	}

artifacts:
	/* ---- artifact bytes (§8.4) ---- */
	arts = obj_get(root, "artifacts");
	{
		size_t nart = (arts && arts->type == C6J_ARR) ? arts->arr_n : 0;
		if (info)
			info->n_artifacts = (unsigned long)nart;
		if (have_tar) {
			if (nart == 0) {
				first_reason(reason, reason_len,
					     "-EBADMSG: manifest has no artifacts to verify");
				if (art_rc == C6SIG_OK)
					art_rc = C6SIG_EBADMSG;
			}
			for (i = 0; i < nart; i++) {
				const struct c6j_val *a = arts->arr[i];
				const struct c6j_val *v_fmt, *v_path, *v_sha, *v_size;
				char fmt[32] = "", declared[65] = "";
				char actual_hex[65];
				uint8_t hash[32];
				const uint8_t *path_bytes;
				const struct tar_member *m;
				struct cbuf pathbuf;
				size_t want;

				memset(&pathbuf, 0, sizeof pathbuf);
				if (!a || a->type != C6J_OBJ) {
					first_reason(reason, reason_len,
						     "-EBADMSG: artifacts[%lu] is not an object",
						     (unsigned long)i);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					continue;
				}
				v_fmt = obj_get(a, "format");
				v_path = obj_get(a, "path");
				v_sha = obj_get(a, "sha256");
				v_size = obj_get(a, "size");
				cp_to_ascii(v_fmt, fmt, sizeof fmt);
				if (!is_known_artifact_format(fmt)) {
					first_reason(reason, reason_len,
						     "-ENOTSUP: artifacts[%lu] (%s): artifact format '%s' is "
						     "unknown (known: x64, c6wasm, arm64, riscv64)",
						     (unsigned long)i,
						     v_path && v_path->type == C6J_STR ? "(path below)" : "?",
						     fmt[0] ? fmt : "(missing)");
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_ENOTSUP;
					continue;
				}
				if (!sha256_text_ok(v_sha)) {
					first_reason(reason, reason_len,
						     "-EBADMSG: artifacts[%lu]: sha256 is missing or not 64 hex digits",
						     (unsigned long)i);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					continue;
				}
				lower_hex_in_place(v_sha, declared);
				if (!v_size || v_size->type != C6J_NUM || !dbl_is_int(v_size->num) ||
				    v_size->num < 0) {
					first_reason(reason, reason_len,
						     "-EBADMSG: artifacts[%lu]: size is missing or not a "
						     "non-negative integer",
						     (unsigned long)i);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					continue;
				}
				if (!v_path || v_path->type != C6J_STR || v_path->cp_n == 0) {
					first_reason(reason, reason_len,
						     "-EBADMSG: artifacts[%lu]: path is missing", (unsigned long)i);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					continue;
				}
				if (str_utf8(v_path, &pathbuf) != 0) {
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_ENOMEM;
					continue;
				}
				path_bytes = pathbuf.p;
				m = find_member(&tars, path_bytes, pathbuf.n);
				if (!m) {
					first_reason(reason, reason_len,
						     "-EBADMSG: %s (format %s): bytes are missing from the "
						     "package",
						     (const char *)pathbuf.p, fmt);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					cbuf_free(&pathbuf);
					continue;
				}
				if (!dbl_finite(v_size->num) ||
				    v_size->num > (double)SIZE_MAX) {
					first_reason(reason, reason_len,
						     "-EBADMSG: %s: declared size is not representable",
						     (const char *)pathbuf.p);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					cbuf_free(&pathbuf);
					continue;
				}
				want = (size_t)v_size->num;
				if (m->size != want) {
					first_reason(reason, reason_len,
						     "-EBADMSG: %s (format %s): size %lu != %lu declared",
						     (const char *)pathbuf.p, fmt, (unsigned long)m->size,
						     (unsigned long)want);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					cbuf_free(&pathbuf);
					continue;
				}
				c6sig_sha256(m->data, m->size, hash);
				c6sig_hex(hash, 32, actual_hex);
				if (strcmp(actual_hex, declared) != 0) {
					first_reason(reason, reason_len,
						     "-EBADMSG: %s (format %s): sha256 %s != %s declared",
						     (const char *)pathbuf.p, fmt, actual_hex, declared);
					if (art_rc == C6SIG_OK)
						art_rc = C6SIG_EBADMSG;
					cbuf_free(&pathbuf);
					continue;
				}
				cbuf_free(&pathbuf);
			}
		}
	}

	if (rc == C6SIG_OK && art_rc != C6SIG_OK)
		rc = art_rc;
	if (rc != C6SIG_OK && reason && reason_len && !reason[0])
		set_reason(reason, reason_len, "%s", c6sig_strerror(rc));
	if (info && rc == C6SIG_OK && policy == C6SIG_POLICY_ALLOW_UNSIGNED && !info->signed_ok)
		info->insecure = 1;

done:
	if (info) {
		const struct c6j_val *app = obj_get(root, "app");
		const struct c6j_val *nm = app ? obj_get(app, "name") : NULL;
		const struct c6j_val *ver = app ? obj_get(app, "version") : NULL;
		struct cbuf tmp;
		memset(&tmp, 0, sizeof tmp);
		if (nm && nm->type == C6J_STR && str_utf8(nm, &tmp) == 0) {
			info_copy_str(info->app_name, sizeof info->app_name, (const char *)tmp.p);
			cbuf_free(&tmp);
			memset(&tmp, 0, sizeof tmp);
		}
		if (ver && ver->type == C6J_STR && str_utf8(ver, &tmp) == 0) {
			info_copy_str(info->app_version, sizeof info->app_version,
				      (const char *)tmp.p);
			cbuf_free(&tmp);
		} else if (ver && ver->type == C6J_NUM) {
			char num[48];
			if (js_number(num, sizeof num, ver->num) == 0)
				info_copy_str(info->app_version, sizeof info->app_version, num);
		}
	}
	cbuf_free(&canon);
	cbuf_free(&pre);
	json_free(root);
	if (have_tar) {
		for (i = 0; i < tars.n; i++)
			free(tars.m[i].name);
		tar_free(&tars);
	}
	free(plain);
	free(tdir);
	free(rdir);
	return rc;
}

int c6sig_verify_package(const uint8_t *tar, size_t n, const char *trust_dir,
			 const char *revoked_dir, int policy, char *reason,
			 size_t reason_len)
{
	return c6sig_verify_package_ex(tar, n, trust_dir, revoked_dir, policy, NULL,
				       reason, reason_len);
}
