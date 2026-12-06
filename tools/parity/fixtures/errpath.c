/* errpath: the failure paths -- bad argv and a missing file.
 *
 * Both legs are non-zero exits with text on stderr, which is what makes them
 * useful: the harness must see the same bytes split across the same channels
 * and the same exit status, not just "something failed".
 *
 * build: gcc -static -O1
 */
#include <errno.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv)
{
	FILE *f;

	if (argc < 2) {
		fprintf(stderr, "usage: errpath <file>\n");
		fprintf(stderr, "  exits 2 on a bad argument list\n");
		return 2;
	}
	f = fopen(argv[1], "rb");
	if (!f) {
		fprintf(stderr, "errpath: cannot open '%s': %s\n", argv[1], strerror(errno));
		return 3;
	}
	printf("opened %s\n", argv[1]);
	fclose(f);
	return 0;
}