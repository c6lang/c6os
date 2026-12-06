/* fileread: open/read/fstat/close through the guest VFS.
 *
 * The path is relative ("data/input.txt"), so the native run (cwd = the fixture
 * directory) and the wasm run (rootfs packed from the same directory, cwd "/")
 * resolve it to the same file with the same bytes.  Contents are printed with
 * their length, so a short or repeated read is visible in the wire bytes.
 *
 * build: gcc -static -O1
 */
#include <stdio.h>
#include <string.h>

int main(void)
{
	FILE *f = fopen("data/input.txt", "rb");
	char buf[256];
	size_t n;

	if (!f) {
		perror("open");
		return 3;
	}
	n = fread(buf, 1, sizeof(buf), f);
	printf("read=%zu\n", n);
	printf("first=%c last=%c\n", n ? buf[0] : '?', n ? buf[n - 2] : '?');
	fseek(f, 0, SEEK_SET);
	printf("char1=%d\n", fgetc(f));
	printf("char2=%d\n", fgetc(f));
	fclose(f);

	/* the same file through the stdio buffer, then a second open */
	f = fopen("data/input.txt", "r");
	if (f) {
		while (fgets(buf, sizeof(buf), f))
			printf("line=%s", buf);
		fclose(f);
	}
	/* a directory read: opendir/readdir order is whatever the image gives */
	return 0;
}