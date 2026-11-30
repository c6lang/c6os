/* evp-selftest.c - verify the wasm-apk EVP digest shim on the host compiler.
 *
 * build-apk.sh compiles this file together with evp-shim/shim.c and runs it.
 * Published vectors are used, plus a streaming pass that feeds the same bytes
 * in irregular chunks; a single wrong byte fails the build before apk.wasm is
 * published.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <openssl/evp.h>

struct vector {
	const char *name;
	const EVP_MD *(*md)(void);
	const char *message;
	const char *hex;
};

static void to_hex(const unsigned char *p, unsigned int n, char *out)
{
	static const char digits[] = "0123456789abcdef";
	unsigned int i;
	for (i = 0; i < n; i++) {
		out[2 * i] = digits[p[i] >> 4];
		out[2 * i + 1] = digits[p[i] & 15];
	}
	out[2 * n] = '\0';
}

static int check(const struct vector *v)
{
	EVP_MD_CTX *ctx;
	unsigned char one[EVP_MAX_MD_SIZE], stream[EVP_MAX_MD_SIZE];
	unsigned int one_len = 0, stream_len = 0;
	char got[2 * EVP_MAX_MD_SIZE + 1];
	size_t len = strlen(v->message);
	size_t off = 0, step = 1;

	if (!EVP_Digest(v->message, len, one, &one_len, v->md(), NULL)) {
		fprintf(stderr, "FAIL: %s: one-shot EVP_Digest returned 0\n", v->name);
		return 1;
	}
	to_hex(one, one_len, got);
	if (strcmp(got, v->hex) != 0) {
		fprintf(stderr, "FAIL: %s: got %s want %s\n", v->name, got, v->hex);
		return 1;
	}

	ctx = EVP_MD_CTX_new();
	if (!ctx || !EVP_DigestInit_ex(ctx, v->md(), NULL)) {
		fprintf(stderr, "FAIL: %s: EVP_MD_CTX init failed\n", v->name);
		EVP_MD_CTX_free(ctx);
		return 1;
	}
	while (off < len) {
		size_t n = step;
		if (n > len - off) n = len - off;
		if (!EVP_DigestUpdate(ctx, v->message + off, n)) {
			fprintf(stderr, "FAIL: %s: EVP_DigestUpdate failed\n", v->name);
			EVP_MD_CTX_free(ctx);
			return 1;
		}
		off += n;
		step = step % 17 + 1;
	}
	if (!EVP_DigestFinal_ex(ctx, stream, &stream_len)) {
		fprintf(stderr, "FAIL: %s: EVP_DigestFinal_ex failed\n", v->name);
		EVP_MD_CTX_free(ctx);
		return 1;
	}
	if (stream_len != one_len || memcmp(stream, one, one_len) != 0) {
		to_hex(stream, stream_len, got);
		fprintf(stderr, "FAIL: %s: streaming %s != one-shot\n", v->name, got);
		EVP_MD_CTX_free(ctx);
		return 1;
	}
	EVP_MD_CTX_free(ctx);
	return 0;
}

int main(void)
{
	static const struct vector vectors[] = {
		{ "md5-empty", EVP_md5, "",
		  "d41d8cd98f00b204e9800998ecf8427e" },
		{ "md5-abc", EVP_md5, "abc",
		  "900150983cd24fb0d6963f7d28e17f72" },
		{ "md5-message-digest", EVP_md5, "message digest",
		  "f96b697d7cb7938d525a2f31aaf161d0" },
		{ "sha1-empty", EVP_sha1, "",
		  "da39a3ee5e6b4b0d3255bfef95601890afd80709" },
		{ "sha1-abc", EVP_sha1, "abc",
		  "a9993e364706816aba3e25717850c26c9cd0d89d" },
		{ "sha1-448bit", EVP_sha1,
		  "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
		  "84983e441c3bd26ebaae4aa1f95129e5e54670f1" },
		{ "sha256-empty", EVP_sha256, "",
		  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
		{ "sha256-abc", EVP_sha256, "abc",
		  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
		{ "sha256-448bit", EVP_sha256,
		  "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
		  "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1" },
		{ "sha512-empty", EVP_sha512, "",
		  "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce"
		  "47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e" },
		{ "sha512-abc", EVP_sha512, "abc",
		  "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a"
		  "2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f" },
	};
	unsigned int i;

	for (i = 0; i < sizeof vectors / sizeof vectors[0]; i++) {
		if (check(&vectors[i]) != 0) return 1;
		printf("ok %s %s\n", vectors[i].name, vectors[i].hex);
	}

	/* Long multi-block input: 1,000,000 'a' from FIPS 180-4. */
	{
		static const struct vector million = {
			"sha256-million-a", EVP_sha256, NULL,
			"cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
		};
		char *buf = malloc(1000000);
		EVP_MD_CTX *ctx;
		unsigned char out[EVP_MAX_MD_SIZE];
		unsigned int out_len = 0;
		char got[2 * EVP_MAX_MD_SIZE + 1];
		if (!buf) return 1;
		memset(buf, 'a', 1000000);
		ctx = EVP_MD_CTX_new();
		EVP_DigestInit_ex(ctx, EVP_sha256(), NULL);
		EVP_DigestUpdate(ctx, buf, 12345);
		EVP_DigestUpdate(ctx, buf + 12345, 1000000 - 12345);
		EVP_DigestFinal_ex(ctx, out, &out_len);
		EVP_MD_CTX_free(ctx);
		to_hex(out, out_len, got);
		if (strcmp(got, million.hex) != 0) {
			fprintf(stderr, "FAIL: %s: got %s want %s\n",
			        million.name, got, million.hex);
			free(buf);
			return 1;
		}
		printf("ok %s %s\n", million.name, million.hex);
		free(buf);
	}

	printf("PASS: evp shim digest self-test\n");
	return 0;
}
