/* c6os-verify — verify a c6os-app/1 package (§8) from a shell or the guest.
 *
 *   c6os-verify <pkg.tar[.gz]|manifest.json> [options]
 *
 *   --trust-dir DIR      anchors, <keyId>.pub (default /etc/c6os/trust.d)
 *   --revoked-dir DIR    <keyId> present = revoked (default: <trust-dir>/../revoked.d)
 *   --policy P           require (default) | allow-unsigned | strict
 *   --json               machine-readable result on stdout
 *   -h, --help           this text
 *
 * Exit codes (documented in CSIG.md and used by tools/guest-installer/
 * test-c6sig.mjs):
 *   0  verified (or accepted unsigned under allow-unsigned; --json reports
 *      "insecure": true and the caller must record verified:false)
 *   1  package rejected: -EKEYREJECTED / -ENOSIG / -EBADMSG / -ENOTSUP
 *   2  usage error: bad arguments, unknown policy, missing package path
 *   3  I/O or trust-material error opening the package or the trust store
 *
 * The human-readable line on rejection always carries the -E* name, the keyId
 * and the algorithm, per §8.4 ("error strings must contain keyId, algorithm and
 * cause; there is no verify-failed-but-continue branch").
 */
#include "c6sig.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void usage(FILE *f)
{
	fprintf(f,
		"usage: c6os-verify <pkg.tar[.gz]|manifest.json> [options]\n"
		"\n"
		"  --trust-dir DIR     trust anchors, <keyId>.pub (default %s)\n"
		"  --revoked-dir DIR   <keyId> present = revoked (default <trust-dir>/../revoked.d)\n"
		"  --policy P          require (default) | allow-unsigned | strict\n"
		"  --json              machine-readable result on stdout\n"
		"  -h, --help          this text\n"
		"\n"
		"exit: 0 verified, 1 rejected, 2 usage, 3 I/O or trust material\n",
		C6SIG_DEFAULT_TRUST_DIR);
}

static int read_package(const char *path, uint8_t **out, size_t *out_n)
{
	FILE *f = fopen(path, "rb");
	uint8_t *buf = NULL;
	size_t cap = 0, n = 0;

	if (!f) {
		fprintf(stderr, "c6os-verify: %s: %s\n", path, strerror(errno));
		return 3;
	}
	for (;;) {
		size_t got;
		if (n == cap) {
			uint8_t *p;
			cap = cap ? cap * 2 : 65536;
			p = realloc(buf, cap);
			if (!p) {
				fprintf(stderr, "c6os-verify: out of memory reading %s\n", path);
				free(buf);
				fclose(f);
				return 3;
			}
			buf = p;
		}
		got = fread(buf + n, 1, cap - n, f);
		n += got;
		if (got == 0)
			break;
	}
	if (ferror(f)) {
		fprintf(stderr, "c6os-verify: %s: %s\n", path, strerror(errno));
		free(buf);
		fclose(f);
		return 3;
	}
	fclose(f);
	*out = buf;
	*out_n = n;
	return 0;
}

/* JSON string escaping for --json: only what a machine reader needs, and the
 * same escaping the digest canonicaliser uses. */
static void json_string(const char *s)
{
	const unsigned char *p = (const unsigned char *)s;
	putchar('"');
	for (; *p; p++) {
		switch (*p) {
		case '"': fputs("\\\"", stdout); break;
		case '\\': fputs("\\\\", stdout); break;
		case '\n': fputs("\\n", stdout); break;
		case '\r': fputs("\\r", stdout); break;
		case '\t': fputs("\\t", stdout); break;
		default:
			if (*p < 0x20)
				printf("\\u%04x", (unsigned)*p);
			else
				putchar((int)*p);
		}
	}
	putchar('"');
}

int main(int argc, char **argv)
{
	const char *pkg = NULL, *trust_dir = NULL, *revoked_dir = NULL;
	const char *policy_name = "require";
	int policy = C6SIG_POLICY_REQUIRE;
	int want_json = 0;
	uint8_t *bytes = NULL;
	size_t n = 0;
	char reason[C6SIG_MAX_REASON];
	struct c6sig_info info;
	int rc, i, exit_code;
	char *canonical = NULL;
	char digest[65];

	c6sig_init();
	memset(&info, 0, sizeof info);
	reason[0] = '\0';

	for (i = 1; i < argc; i++) {
		const char *a = argv[i];
		if (strcmp(a, "-h") == 0 || strcmp(a, "--help") == 0) {
			usage(stdout);
			return 0;
		} else if (strcmp(a, "--json") == 0) {
			want_json = 1;
		} else if (strcmp(a, "--trust-dir") == 0) {
			if (++i >= argc) {
				usage(stderr);
				return 2;
			}
			trust_dir = argv[i];
		} else if (strcmp(a, "--revoked-dir") == 0) {
			if (++i >= argc) {
				usage(stderr);
				return 2;
			}
			revoked_dir = argv[i];
		} else if (strcmp(a, "--policy") == 0) {
			if (++i >= argc) {
				usage(stderr);
				return 2;
			}
			policy_name = argv[i];
			policy = c6sig_policy_from_name(policy_name);
			if (policy < 0) {
				fprintf(stderr,
					"c6os-verify: unknown --policy '%s' "
					"(known: require, allow-unsigned, strict)\n",
					policy_name);
				return 2;
			}
		} else if (a[0] == '-' && a[1] != '\0') {
			fprintf(stderr, "c6os-verify: unknown option '%s'\n", a);
			usage(stderr);
			return 2;
		} else if (!pkg) {
			pkg = a;
		} else {
			fprintf(stderr, "c6os-verify: more than one package path given\n");
			return 2;
		}
	}
	if (!pkg) {
		usage(stderr);
		return 2;
	}

	rc = read_package(pkg, &bytes, &n);
	if (rc != 0)
		return rc;

	rc = c6sig_verify_package_ex(bytes, n, trust_dir, revoked_dir, policy, &info,
				     reason, sizeof reason);
	if (rc == C6SIG_EINVAL || rc == C6SIG_EPOLICY) {
		fprintf(stderr, "c6os-verify: %s\n", reason);
		free(bytes);
		return 2;
	}
	if (rc != C6SIG_OK && (rc == C6SIG_ENOENT || rc == C6SIG_EIO)) {
		fprintf(stderr, "c6os-verify: %s\n", reason);
		free(bytes);
		return 3;
	}

	/* --json also reports the canonical text, so the C and Node canonicalisers
	 * can be diffed byte for byte.  It is only recoverable when the package IS
	 * a bare manifest.json; for a tar the digest from the verify result is the
	 * authoritative field. */
	if (want_json && bytes) {
		char creason[C6SIG_MAX_REASON];
		creason[0] = '\0';
		if (c6sig_canonical(bytes, n, &canonical, digest, creason, sizeof creason) != 0)
			canonical = NULL;
	}

	if (want_json) {
		printf("{\"ok\":%s", rc == C6SIG_OK ? "true" : "false");
		{
			char code[32];
			if (rc == C6SIG_OK)
				snprintf(code, sizeof code, "null");
			else
				snprintf(code, sizeof code, "\"-%s\"", c6sig_errname(rc));
			printf(",\"code\":%s", code);
		}
		printf(",\"reason\":");
		json_string(reason);
		printf(",\"policy\":");
		json_string(c6sig_policy_name(policy));
		printf(",\"digest\":");
		json_string(info.digest[0] ? info.digest : "");
		printf(",\"signerKeyId\":");
		json_string(info.key_id);
		printf(",\"signerRole\":");
		json_string(info.role);
		printf(",\"signerAlg\":");
		json_string(info.alg);
		printf(",\"insecure\":%s", info.insecure ? "true" : "false");
		printf(",\"verified\":%s",
		       (rc == C6SIG_OK && info.signed_ok) ? "true" : "false");
		printf(",\"app\":{\"name\":");
		json_string(info.app_name);
		printf(",\"version\":");
		json_string(info.app_version);
		printf("},\"artifacts\":%lu,\"signatures\":%lu",
		       info.n_artifacts, info.n_signatures);
		if (canonical) {
			printf(",\"canonical\":");
			json_string(canonical);
		}
		printf("}\n");
	} else if (rc == C6SIG_OK) {
		printf("ok %s %s%s%s%s\n", c6sig_policy_name(policy),
		       info.digest[0] ? info.digest : "-",
		       info.key_id[0] ? " keyId=" : "",
		       info.key_id[0] ? info.key_id : "",
		       info.insecure ? " insecure" : "");
	} else {
		printf("rejected %s\n", reason[0] ? reason : c6sig_strerror(rc));
	}

	free(canonical);
	free(bytes);

	switch (rc) {
	case C6SIG_OK: exit_code = 0; break;
	default: exit_code = 1; break;
	}
	return exit_code;
}