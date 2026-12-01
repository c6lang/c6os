/* hello.c - the wasm payload installed by the local wasm32 apk repository.
 *
 * Compiled by tools/wasm-apk/mkrepo.mjs with the same musl wasm32-linux
 * sysroot as apk-tools.  The installed file is a real wasm module, not an ELF
 * binary, and runs under tools/wasm-linux/linux-host.mjs.
 */
#include <unistd.h>

int main(void)
{
	static const char msg[] = "hello from wasm apk\n";
	ssize_t n = write(1, msg, sizeof msg - 1);

	return n == (ssize_t)(sizeof msg - 1) ? 0 : 1;
}
