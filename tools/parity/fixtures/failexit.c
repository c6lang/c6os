/* failexit: a non-zero exit that is not an error path.
 *
 * The program prints on both streams and returns 42, so the harness has to
 * compare stdout, stderr and the exit status at once (and must not treat a
 * non-zero status as a failure by itself).
 *
 * build: gcc -static -O1
 */
#include <stdio.h>
#include <stdlib.h>

int main(void)
{
	printf("stdout line\n");
	fflush(stdout);
	fprintf(stderr, "stderr line\n");
	printf("after the flush\n");
	return 42;
}