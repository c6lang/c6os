/* string: the string/memory instruction families.
 *
 * The compiler emits rep movsb/stosb, SSE-vectorised copies, or libc calls
 * depending on the size, and the guest's own libc supplies memcpy/memset/strlen/
 * strcmp/strstr.  Every result is printed with an explicit length so a stale
 * byte or an early terminator changes the bytes on the wire.
 *
 * build: gcc -static -O1
 */
#include <stdio.h>
#include <string.h>

static void dump(const char *tag, const char *s, size_t n)
{
	size_t i;
	printf("%s(%zu)=", tag, n);
	for (i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (c >= 32 && c < 127 && c != '\\')
			putchar(c);
		else
			printf("\\x%02x", c);
	}
	putchar('\n');
}

int main(void)
{
	char buf[64];
	char big[512];
	const char *hay = "the quick brown fox jumps over the lazy dog";
	int i;

	memset(buf, 'a', sizeof(buf));
	buf[sizeof(buf) - 1] = 0;
	memcpy(buf, "hello", 5);
	dump("memcpy", buf, 8);

	/* overlapping move: memmove must be forward-safe */
	memmove(buf + 2, buf, 10);
	dump("memmove", buf, 12);

	/* vector-width fill and copy */
	memset(big, 0x5a, sizeof(big));
	memcpy(big + 300, big, 100);
	dump("vecfill", big + 295, 16);

	printf("strlen=%zu\n", strlen(hay));
	printf("strcmp=%d %d %d\n", strcmp("abc", "abd"), strcmp("abd", "abc"),
	       strcmp("abc", "abc"));
	printf("memcmp=%d\n", memcmp(big, big + 1, 32));
	printf("strstr=%td\n", strstr(hay, "brown") ? strstr(hay, "brown") - hay : -1);
	printf("strchr=%td\n", strchr(hay, 'z') ? strchr(hay, 'z') - hay : -1);

	for (i = 0; i < 3; i++) {
		char line[32];
		snprintf(line, sizeof(line), "line-%d-%s", i, i ? "odd" : "even");
		dump("snprintf", line, strlen(line));
	}
	/* strncpy/strncat with an exact-length boundary */
	{
		char dst[16];
		memset(dst, 0, sizeof(dst));
		strncpy(dst, "0123456789", 10);
		strncat(dst, "abc", 3);
		dump("strn", dst, strlen(dst));
	}
	return 0;
}