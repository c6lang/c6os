/* shim.c - wasm32-linux apk-tools crypto/OpenSSL compatibility layer.
 *
 * WHAT IS REAL
 *   MD5, SHA1, SHA256 and SHA512 are complete, independent implementations.
 *   They are used by apk-tools for package data hashes (SHA256 datahash),
 *   package identity checksums (SHA1) and installed-database file hashes, so
 *   a wrong byte here makes `apk add` fail.  build-apk.sh compiles
 *   evp-selftest.c against this file with the host compiler and checks
 *   published RFC test vectors, including split/streaming updates.
 *
 * WHAT IS NOT IMPLEMENTED (and cannot silently pretend to succeed)
 *   RSA signature verification, PEM key loading, BIO streams, X.509 parsing
 *   and TLS.  Every such entry point returns failure (NULL/0/-1); there is no
 *   boolean that claims a signature was verified.  apk-tools is used with
 *   --allow-untrusted against a local repository that contains no signature
 *   segment at all.  libfetch's fetch_ssl() fails at SSL_library_init(), so an
 *   https:// repository is rejected rather than served unverified.
 *
 * This file is compiled only into build/wasm-apk artifacts and is not a
 * replacement for OpenSSL on the host.  See README.md.
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <openssl/bio.h>
#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

/* ====================================================================== */
/* MD5 (RFC 1321)                                                         */
/* ====================================================================== */

struct md5_state {
	uint32_t a, b, c, d;
	uint64_t total;
	uint8_t buf[64];
};

static const uint32_t md5_k[64] = {
	0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf,
	0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af,
	0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e,
	0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
	0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6,
	0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
	0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
	0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
	0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039,
	0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244, 0x432aff97,
	0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d,
	0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
	0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
};

static const uint8_t md5_s[64] = {
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
};

static uint32_t rol32(uint32_t value, unsigned int bits)
{
	return (value << bits) | (value >> (32 - bits));
}

static uint32_t ror32(uint32_t value, unsigned int bits)
{
	return (value >> bits) | (value << (32 - bits));
}

static uint32_t load_le32(const uint8_t *p)
{
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
	       ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint32_t load_be32(const uint8_t *p)
{
	return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
	       ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint64_t load_be64(const uint8_t *p)
{
	return ((uint64_t)load_be32(p) << 32) | load_be32(p + 4);
}

static void store_le32(uint8_t *p, uint32_t v)
{
	p[0] = (uint8_t)v;
	p[1] = (uint8_t)(v >> 8);
	p[2] = (uint8_t)(v >> 16);
	p[3] = (uint8_t)(v >> 24);
}

static void store_be32(uint8_t *p, uint32_t v)
{
	p[0] = (uint8_t)(v >> 24);
	p[1] = (uint8_t)(v >> 16);
	p[2] = (uint8_t)(v >> 8);
	p[3] = (uint8_t)v;
}

static void store_be64(uint8_t *p, uint64_t v)
{
	store_be32(p, (uint32_t)(v >> 32));
	store_be32(p + 4, (uint32_t)v);
}

static void md5_block(struct md5_state *s, const uint8_t *p)
{
	uint32_t m[16];
	uint32_t a = s->a, b = s->b, c = s->c, d = s->d;
	unsigned int i;

	for (i = 0; i < 16; i++) m[i] = load_le32(p + 4 * i);

	for (i = 0; i < 64; i++) {
		uint32_t f;
		unsigned int g;
		uint32_t t;

		if (i < 16) {
			f = (b & c) | (~b & d);
			g = i;
		} else if (i < 32) {
			f = (d & b) | (~d & c);
			g = (5 * i + 1) & 15;
		} else if (i < 48) {
			f = b ^ c ^ d;
			g = (3 * i + 5) & 15;
		} else {
			f = c ^ (b | ~d);
			g = (7 * i) & 15;
		}
		t = d;
		d = c;
		c = b;
		b = b + rol32(a + f + md5_k[i] + m[g], md5_s[i]);
		a = t;
	}

	s->a += a;
	s->b += b;
	s->c += c;
	s->d += d;
}

static void md5_init(struct md5_state *s)
{
	s->a = 0x67452301;
	s->b = 0xefcdab89;
	s->c = 0x98badcfe;
	s->d = 0x10325476;
	s->total = 0;
}

static void md5_update(struct md5_state *s, const void *data, size_t len)
{
	const uint8_t *p = data;
	size_t have = (size_t)(s->total & 63);

	s->total += len;
	if (have) {
		size_t take = 64 - have;
		if (take > len) take = len;
		memcpy(s->buf + have, p, take);
		p += take;
		len -= take;
		if (have + take == 64) md5_block(s, s->buf);
	}
	while (len >= 64) {
		md5_block(s, p);
		p += 64;
		len -= 64;
	}
	if (len) memcpy(s->buf, p, len);
}

static void md5_final(struct md5_state *s, uint8_t out[16])
{
	uint64_t bits = s->total * 8;
	uint8_t pad[64];
	uint8_t lenbuf[8];
	size_t have = (size_t)(s->total & 63);
	size_t padlen = have < 56 ? 56 - have : 120 - have;

	memset(pad, 0, sizeof pad);
	pad[0] = 0x80;
	md5_update(s, pad, padlen);
	store_le32(lenbuf, (uint32_t)bits);
	store_le32(lenbuf + 4, (uint32_t)(bits >> 32));
	md5_update(s, lenbuf, 8);

	store_le32(out, s->a);
	store_le32(out + 4, s->b);
	store_le32(out + 8, s->c);
	store_le32(out + 12, s->d);
}

/* ====================================================================== */
/* SHA1 (FIPS 180-4)                                                      */
/* ====================================================================== */

struct sha1_state {
	uint32_t h[5];
	uint64_t total;
	uint8_t buf[64];
};

static void sha1_block(struct sha1_state *s, const uint8_t *p)
{
	uint32_t w[80];
	uint32_t a, b, c, d, e;
	unsigned int i;

	for (i = 0; i < 16; i++) w[i] = load_be32(p + 4 * i);
	for (i = 16; i < 80; i++)
		w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);

	a = s->h[0];
	b = s->h[1];
	c = s->h[2];
	d = s->h[3];
	e = s->h[4];
	for (i = 0; i < 80; i++) {
		uint32_t f, k, t;
		if (i < 20) {
			f = (b & c) | (~b & d);
			k = 0x5a827999;
		} else if (i < 40) {
			f = b ^ c ^ d;
			k = 0x6ed9eba1;
		} else if (i < 60) {
			f = (b & c) | (b & d) | (c & d);
			k = 0x8f1bbcdc;
		} else {
			f = b ^ c ^ d;
			k = 0xca62c1d6;
		}
		t = rol32(a, 5) + f + e + k + w[i];
		e = d;
		d = c;
		c = rol32(b, 30);
		b = a;
		a = t;
	}
	s->h[0] += a;
	s->h[1] += b;
	s->h[2] += c;
	s->h[3] += d;
	s->h[4] += e;
}

static void sha1_init(struct sha1_state *s)
{
	s->h[0] = 0x67452301;
	s->h[1] = 0xefcdab89;
	s->h[2] = 0x98badcfe;
	s->h[3] = 0x10325476;
	s->h[4] = 0xc3d2e1f0;
	s->total = 0;
}

static void sha1_update(struct sha1_state *s, const void *data, size_t len)
{
	const uint8_t *p = data;
	size_t have = (size_t)(s->total & 63);

	s->total += len;
	if (have) {
		size_t take = 64 - have;
		if (take > len) take = len;
		memcpy(s->buf + have, p, take);
		p += take;
		len -= take;
		if (have + take == 64) sha1_block(s, s->buf);
	}
	while (len >= 64) {
		sha1_block(s, p);
		p += 64;
		len -= 64;
	}
	if (len) memcpy(s->buf, p, len);
}

static void sha1_final(struct sha1_state *s, uint8_t out[20])
{
	uint64_t bits = s->total * 8;
	uint8_t pad[64];
	uint8_t lenbuf[8];
	size_t have = (size_t)(s->total & 63);
	size_t padlen = have < 56 ? 56 - have : 120 - have;
	unsigned int i;

	memset(pad, 0, sizeof pad);
	pad[0] = 0x80;
	sha1_update(s, pad, padlen);
	store_be64(lenbuf, bits);
	sha1_update(s, lenbuf, 8);

	for (i = 0; i < 5; i++) store_be32(out + 4 * i, s->h[i]);
}

/* ====================================================================== */
/* SHA256 (FIPS 180-4)                                                    */
/* ====================================================================== */

struct sha256_state {
	uint32_t h[8];
	uint64_t total;
	uint8_t buf[64];
};

static const uint32_t sha256_k[64] = {
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b,
	0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
	0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7,
	0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
	0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152,
	0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
	0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
	0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
	0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
	0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
	0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

static uint32_t bsig0(uint32_t x) { return ror32(x, 2) ^ ror32(x, 13) ^ ror32(x, 22); }
static uint32_t bsig1(uint32_t x) { return ror32(x, 6) ^ ror32(x, 11) ^ ror32(x, 25); }
static uint32_t ssig0(uint32_t x) { return ror32(x, 7) ^ ror32(x, 18) ^ (x >> 3); }
static uint32_t ssig1(uint32_t x) { return ror32(x, 17) ^ ror32(x, 19) ^ (x >> 10); }

static void sha256_block(struct sha256_state *s, const uint8_t *p)
{
	uint32_t w[64];
	uint32_t a, b, c, d, e, f, g, h;
	unsigned int i;

	for (i = 0; i < 16; i++) w[i] = load_be32(p + 4 * i);
	for (i = 16; i < 64; i++)
		w[i] = ssig1(w[i - 2]) + w[i - 7] + ssig0(w[i - 15]) + w[i - 16];

	a = s->h[0]; b = s->h[1]; c = s->h[2]; d = s->h[3];
	e = s->h[4]; f = s->h[5]; g = s->h[6]; h = s->h[7];
	for (i = 0; i < 64; i++) {
		uint32_t t1 = h + bsig1(e) + ((e & f) ^ (~e & g)) + sha256_k[i] + w[i];
		uint32_t t2 = bsig0(a) + ((a & b) ^ (a & c) ^ (b & c));
		h = g;
		g = f;
		f = e;
		e = d + t1;
		d = c;
		c = b;
		b = a;
		a = t1 + t2;
	}
	s->h[0] += a; s->h[1] += b; s->h[2] += c; s->h[3] += d;
	s->h[4] += e; s->h[5] += f; s->h[6] += g; s->h[7] += h;
}

static void sha256_init(struct sha256_state *s)
{
	static const uint32_t init[8] = {
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
		0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	};
	memcpy(s->h, init, sizeof init);
	s->total = 0;
}

static void sha256_update(struct sha256_state *s, const void *data, size_t len)
{
	const uint8_t *p = data;
	size_t have = (size_t)(s->total & 63);

	s->total += len;
	if (have) {
		size_t take = 64 - have;
		if (take > len) take = len;
		memcpy(s->buf + have, p, take);
		p += take;
		len -= take;
		if (have + take == 64) sha256_block(s, s->buf);
	}
	while (len >= 64) {
		sha256_block(s, p);
		p += 64;
		len -= 64;
	}
	if (len) memcpy(s->buf, p, len);
}

static void sha256_final(struct sha256_state *s, uint8_t out[32])
{
	uint64_t bits = s->total * 8;
	uint8_t pad[64];
	uint8_t lenbuf[8];
	size_t have = (size_t)(s->total & 63);
	size_t padlen = have < 56 ? 56 - have : 120 - have;
	unsigned int i;

	memset(pad, 0, sizeof pad);
	pad[0] = 0x80;
	sha256_update(s, pad, padlen);
	store_be64(lenbuf, bits);
	sha256_update(s, lenbuf, 8);

	for (i = 0; i < 8; i++) store_be32(out + 4 * i, s->h[i]);
}

/* ====================================================================== */
/* SHA512 (FIPS 180-4)                                                    */
/* ====================================================================== */

struct sha512_state {
	uint64_t h[8];
	uint64_t total;
	uint8_t buf[128];
};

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

static uint64_t ror64(uint64_t value, unsigned int bits)
{
	return (value >> bits) | (value << (64 - bits));
}

static uint64_t bsig0_64(uint64_t x) { return ror64(x, 28) ^ ror64(x, 34) ^ ror64(x, 39); }
static uint64_t bsig1_64(uint64_t x) { return ror64(x, 14) ^ ror64(x, 18) ^ ror64(x, 41); }
static uint64_t ssig0_64(uint64_t x) { return ror64(x, 1) ^ ror64(x, 8) ^ (x >> 7); }
static uint64_t ssig1_64(uint64_t x) { return ror64(x, 19) ^ ror64(x, 61) ^ (x >> 6); }

static void sha512_block(struct sha512_state *s, const uint8_t *p)
{
	uint64_t w[80];
	uint64_t a, b, c, d, e, f, g, h;
	unsigned int i;

	for (i = 0; i < 16; i++) w[i] = load_be64(p + 8 * i);
	for (i = 16; i < 80; i++)
		w[i] = ssig1_64(w[i - 2]) + w[i - 7] + ssig0_64(w[i - 15]) + w[i - 16];

	a = s->h[0]; b = s->h[1]; c = s->h[2]; d = s->h[3];
	e = s->h[4]; f = s->h[5]; g = s->h[6]; h = s->h[7];
	for (i = 0; i < 80; i++) {
		uint64_t t1 = h + bsig1_64(e) + ((e & f) ^ (~e & g)) + sha512_k[i] + w[i];
		uint64_t t2 = bsig0_64(a) + ((a & b) ^ (a & c) ^ (b & c));
		h = g;
		g = f;
		f = e;
		e = d + t1;
		d = c;
		c = b;
		b = a;
		a = t1 + t2;
	}
	s->h[0] += a; s->h[1] += b; s->h[2] += c; s->h[3] += d;
	s->h[4] += e; s->h[5] += f; s->h[6] += g; s->h[7] += h;
}

static void sha512_init(struct sha512_state *s)
{
	static const uint64_t init[8] = {
		0x6a09e667f3bcc908ULL, 0xbb67ae8584caa73bULL,
		0x3c6ef372fe94f82bULL, 0xa54ff53a5f1d36f1ULL,
		0x510e527fade682d1ULL, 0x9b05688c2b3e6c1fULL,
		0x1f83d9abfb41bd6bULL, 0x5be0cd19137e2179ULL,
	};
	memcpy(s->h, init, sizeof init);
	s->total = 0;
}

static void sha512_update(struct sha512_state *s, const void *data, size_t len)
{
	const uint8_t *p = data;
	size_t have = (size_t)(s->total & 127);

	s->total += len;
	if (have) {
		size_t take = 128 - have;
		if (take > len) take = len;
		memcpy(s->buf + have, p, take);
		p += take;
		len -= take;
		if (have + take == 128) sha512_block(s, s->buf);
	}
	while (len >= 128) {
		sha512_block(s, p);
		p += 128;
		len -= 128;
	}
	if (len) memcpy(s->buf, p, len);
}

static void sha512_final(struct sha512_state *s, uint8_t out[64])
{
	uint64_t bits_hi = s->total >> 61;
	uint64_t bits_lo = s->total << 3;
	uint8_t pad[128];
	uint8_t lenbuf[16];
	size_t have = (size_t)(s->total & 127);
	size_t padlen = have < 112 ? 112 - have : 240 - have;
	unsigned int i;

	memset(pad, 0, sizeof pad);
	pad[0] = 0x80;
	sha512_update(s, pad, padlen);
	store_be64(lenbuf, bits_hi);
	store_be64(lenbuf + 8, bits_lo);
	sha512_update(s, lenbuf, 16);

	for (i = 0; i < 8; i++) store_be64(out + 8 * i, s->h[i]);
}

/* ====================================================================== */
/* EVP surface                                                            */
/* ====================================================================== */

struct evp_md_st {
	int nid;
	unsigned int size;
};

static const struct evp_md_st evp_md5_desc = { NID_md5, 16 };
static const struct evp_md_st evp_sha1_desc = { NID_sha1, 20 };
static const struct evp_md_st evp_sha256_desc = { NID_sha256, 32 };
static const struct evp_md_st evp_sha512_desc = { NID_sha512, 64 };
static const struct evp_md_st evp_null_desc = { NID_undef, 0 };

struct evp_md_ctx_st {
	const EVP_MD *md;
	int flags;
	union {
		struct md5_state md5;
		struct sha1_state sha1;
		struct sha256_state sha256;
		struct sha512_state sha512;
	} u;
};

const EVP_MD *EVP_md5(void) { return &evp_md5_desc; }
const EVP_MD *EVP_sha1(void) { return &evp_sha1_desc; }
const EVP_MD *EVP_sha256(void) { return &evp_sha256_desc; }
const EVP_MD *EVP_sha512(void) { return &evp_sha512_desc; }
const EVP_MD *EVP_md_null(void) { return &evp_null_desc; }

const EVP_MD *EVP_get_digestbynid(int nid)
{
	switch (nid) {
	case NID_md5: return &evp_md5_desc;
	case NID_sha1: return &evp_sha1_desc;
	case NID_sha256: return &evp_sha256_desc;
	case NID_sha512: return &evp_sha512_desc;
	default: return NULL;
	}
}

int EVP_MD_size(const EVP_MD *md)
{
	return md ? (int)md->size : 0;
}

EVP_MD_CTX *EVP_MD_CTX_new(void)
{
	return calloc(1, sizeof(EVP_MD_CTX));
}

void EVP_MD_CTX_free(EVP_MD_CTX *ctx)
{
	free(ctx);
}

int EVP_MD_CTX_size(const EVP_MD_CTX *ctx)
{
	return ctx && ctx->md ? (int)ctx->md->size : 0;
}

void EVP_MD_CTX_set_flags(EVP_MD_CTX *ctx, int flags)
{
	if (ctx) ctx->flags |= flags;
}

int EVP_DigestInit_ex(EVP_MD_CTX *ctx, const EVP_MD *type, void *engine)
{
	(void)engine;
	if (!ctx || !type) return 0;
	ctx->md = type;
	switch (type->nid) {
	case NID_md5: md5_init(&ctx->u.md5); break;
	case NID_sha1: sha1_init(&ctx->u.sha1); break;
	case NID_sha256: sha256_init(&ctx->u.sha256); break;
	case NID_sha512: sha512_init(&ctx->u.sha512); break;
	default: break;
	}
	return 1;
}

int EVP_DigestUpdate(EVP_MD_CTX *ctx, const void *data, size_t count)
{
	if (!ctx || !ctx->md) return 0;
	if (count == 0) return 1;
	if (!data) return 0;
	switch (ctx->md->nid) {
	case NID_md5: md5_update(&ctx->u.md5, data, count); break;
	case NID_sha1: sha1_update(&ctx->u.sha1, data, count); break;
	case NID_sha256: sha256_update(&ctx->u.sha256, data, count); break;
	case NID_sha512: sha512_update(&ctx->u.sha512, data, count); break;
	default: break;
	}
	return 1;
}

int EVP_DigestFinal_ex(EVP_MD_CTX *ctx, unsigned char *md, unsigned int *size)
{
	uint8_t tmp[EVP_MAX_MD_SIZE];
	unsigned int len;

	if (!ctx || !ctx->md) return 0;
	len = ctx->md->size;
	switch (ctx->md->nid) {
	case NID_md5: md5_final(&ctx->u.md5, tmp); break;
	case NID_sha1: sha1_final(&ctx->u.sha1, tmp); break;
	case NID_sha256: sha256_final(&ctx->u.sha256, tmp); break;
	case NID_sha512: sha512_final(&ctx->u.sha512, tmp); break;
	default: len = 0; break;
	}
	if (md) memcpy(md, tmp, len);
	if (size) *size = len;
	return 1;
}

int EVP_Digest(const void *data, size_t count, unsigned char *md,
               unsigned int *size, const EVP_MD *type, void *engine)
{
	EVP_MD_CTX ctx;

	memset(&ctx, 0, sizeof ctx);
	if (!EVP_DigestInit_ex(&ctx, type, engine)) return 0;
	if (!EVP_DigestUpdate(&ctx, data, count)) return 0;
	return EVP_DigestFinal_ex(&ctx, md, size);
}

int EVP_VerifyFinal(EVP_MD_CTX *ctx, const unsigned char *sigbuf,
                    unsigned int siglen, EVP_PKEY *pkey)
{
	(void)ctx;
	(void)sigbuf;
	(void)siglen;
	(void)pkey;
	/* No RSA implementation: never report a verified signature. */
	return 0;
}

void EVP_PKEY_free(EVP_PKEY *pkey) { (void)pkey; }
void EVP_cleanup(void) { }
void OpenSSL_add_all_algorithms(void) { }
void CRYPTO_cleanup_all_ex_data(void) { }

/* ====================================================================== */
/* BIO / PEM / X509 / SSL: declarations exist for libfetch; nothing works */
/* ====================================================================== */

BIO *BIO_new_fp(FILE *stream, int close_flag)
{
	(void)stream;
	(void)close_flag;
	return NULL;
}

void BIO_free(BIO *bio) { (void)bio; }

EVP_PKEY *PEM_read_bio_PUBKEY(BIO *bp, EVP_PKEY **x, void *cb, void *u)
{
	(void)bp;
	(void)cb;
	(void)u;
	if (x) *x = NULL;
	return NULL;
}

void ERR_print_errors_fp(FILE *fp) { (void)fp; }

X509_NAME *X509_get_subject_name(X509 *x) { (void)x; return NULL; }
X509_NAME *X509_get_issuer_name(X509 *x) { (void)x; return NULL; }
char *X509_NAME_oneline(X509_NAME *name, char *buf, int size)
{
	(void)name;
	(void)size;
	if (buf) buf[0] = '\0';
	return buf;
}
void X509_free(X509 *x) { (void)x; }
int X509_check_host(X509 *x, const char *chk, size_t chklen,
                    unsigned int flags, char **peername)
{
	(void)x;
	(void)chk;
	(void)chklen;
	(void)flags;
	if (peername) *peername = NULL;
	return 0;
}
X509_LOOKUP_METHOD *X509_LOOKUP_file(void) { return NULL; }
X509_LOOKUP *X509_STORE_add_lookup(X509_STORE *store, X509_LOOKUP_METHOD *meth)
{
	(void)store;
	(void)meth;
	return NULL;
}
int X509_load_crl_file(X509_LOOKUP *ctx, const char *file, int type)
{
	(void)ctx;
	(void)file;
	(void)type;
	return 0;
}
void X509_STORE_set_flags(X509_STORE *store, unsigned long flags)
{
	(void)store;
	(void)flags;
}

int SSL_library_init(void)
{
	/* Deliberately fails: this shim has no TLS engine, so libfetch refuses an
	 * https:// URL instead of silently sending plaintext. */
	return 0;
}
void SSL_load_error_strings(void) { }
const SSL_METHOD *SSLv23_client_method(void) { return NULL; }
SSL_CTX *SSL_CTX_new(const SSL_METHOD *meth) { (void)meth; return NULL; }
void SSL_CTX_free(SSL_CTX *ctx) { (void)ctx; }
long SSL_CTX_set_mode(SSL_CTX *ctx, long mode) { (void)ctx; return mode; }
void SSL_CTX_set_verify(SSL_CTX *ctx, int mode, int (*cb)(int, void *))
{
	(void)ctx;
	(void)mode;
	(void)cb;
}
int SSL_CTX_load_verify_locations(SSL_CTX *ctx, const char *CAfile,
                                  const char *CApath)
{
	(void)ctx;
	(void)CAfile;
	(void)CApath;
	return 0;
}
int SSL_CTX_set_default_verify_paths(SSL_CTX *ctx) { (void)ctx; return 0; }
X509_STORE *SSL_CTX_get_cert_store(SSL_CTX *ctx) { (void)ctx; return NULL; }
int SSL_CTX_use_certificate_chain_file(SSL_CTX *ctx, const char *file)
{
	(void)ctx;
	(void)file;
	return 0;
}
int SSL_CTX_use_PrivateKey_file(SSL_CTX *ctx, const char *file, int type)
{
	(void)ctx;
	(void)file;
	(void)type;
	return 0;
}
SSL *SSL_new(SSL_CTX *ctx) { (void)ctx; return NULL; }
void SSL_free(SSL *ssl) { (void)ssl; }
int SSL_set_fd(SSL *ssl, int fd) { (void)ssl; (void)fd; return 0; }
int SSL_set_tlsext_host_name(SSL *ssl, const char *name)
{
	(void)ssl;
	(void)name;
	return 0;
}
int SSL_connect(SSL *ssl) { (void)ssl; return -1; }
int SSL_shutdown(SSL *ssl) { (void)ssl; return 0; }
void SSL_set_connect_state(SSL *ssl) { (void)ssl; }
int SSL_get_error(SSL *ssl, int ret) { (void)ssl; (void)ret; return SSL_ERROR_SYSCALL; }
int SSL_read(SSL *ssl, void *buf, int num) { (void)ssl; (void)buf; (void)num; return -1; }
int SSL_write(SSL *ssl, const void *buf, int num) { (void)ssl; (void)buf; (void)num; return -1; }
X509 *SSL_get_peer_certificate(SSL *ssl) { (void)ssl; return NULL; }
const char *SSL_get_cipher(SSL *ssl) { (void)ssl; return NULL; }
