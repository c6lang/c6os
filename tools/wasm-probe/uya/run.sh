#!/usr/bin/env bash
# One-command reproducer: Uya @syscall -> C99 -> clang wasm32 -> node.
# All artifacts go under build/wasm-probe/uya/; no other tree is touched.
# Contract: always exit 0; on any failure write the verbatim failure text to
# build/wasm-probe/uya/FAILURE.txt (to be transcribed into FINDINGS.md).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
UYA="${UYA:-/home/winger/uya/uya/bin/uya}"
UYA_ROOT="${UYA_ROOT:-/home/winger/uya/uya/lib/}"
CLANG="${CC:-clang}"
NODE="${NODE:-node}"
SRC="$HERE/probe.uya"
BUILD="$ROOT/build/wasm-probe/uya"
LOG="$BUILD/run.log"
FAILFILE="$BUILD/FAILURE.txt"
mkdir -p "$BUILD" "$BUILD/fakeinc/sys"

# Local header stubs replace missing WASI/glibc headers (generated C includes
# stdio.h/errno.h/math.h and, under UYA_TARGET_WINDOWS, windows headers).
cat > "$BUILD/fakeinc/stdio.h" <<'EOF'
#ifndef UYA_WASM_STDIO_H
#define UYA_WASM_STDIO_H
typedef struct { int _x; } FILE;
extern FILE *stdin, *stdout, *stderr;
int printf(const char *, ...);
int fprintf(FILE *, const char *, ...);
int snprintf(char *, unsigned long, const char *, ...);
int sprintf(char *, const char *, ...);
int puts(const char *);
int fputs(const char *, FILE *);
int fputc(int, FILE *);
#endif
EOF
cat > "$BUILD/fakeinc/errno.h" <<'EOF'
#ifndef UYA_WASM_ERRNO_H
#define UYA_WASM_ERRNO_H
extern int errno;
#define ENOENT 2
#define EINTR 4
#define EIO 5
#define EACCES 13
#define EEXIST 17
#define ENOTDIR 20
#define EISDIR 21
#define EINVAL 22
#define ENOSPC 28
#define EPIPE 32
#define EAGAIN 11
#define EINPROGRESS 36
#define ENOSYS 38
#define ERANGE 34
#endif
EOF
cat > "$BUILD/fakeinc/math.h" <<'EOF'
#ifndef UYA_WASM_MATH_H
#define UYA_WASM_MATH_H
#define NAN (0.0/0.0)
#define INFINITY (1.0/0.0)
double sqrt(double), floor(double), ceil(double), fabs(double), pow(double,double), fmod(double,double);
double sin(double), cos(double), tan(double), log(double), exp(double);
#endif
EOF
cat > "$BUILD/fakeinc/sys/stat.h" <<'EOF'
#ifndef UYA_WASM_SYS_STAT_H
#define UYA_WASM_SYS_STAT_H
#define S_IFMT 0170000
#define S_IFDIR 0040000
#define S_IFREG 0100000
#define S_IRWXU 0700
#define S_IRUSR 0400
#define S_IWUSR 0200
#define S_IXUSR 0100
#define S_IRWXG 0070
#define S_IRGRP 0040
#define S_IWGRP 0020
#define S_IXGRP 0010
#define S_IRWXO 0007
#define S_IROTH 0004
#define S_IWOTH 0002
#define S_IXOTH 0001
struct stat { unsigned long st_size; };
#endif
EOF
cat > "$BUILD/fakeinc/sys/types.h" <<'EOF'
#ifndef UYA_WASM_SYS_TYPES_H
#define UYA_WASM_SYS_TYPES_H
typedef long off_t;
typedef unsigned long size_t;
#endif
EOF
for h in io.h direct.h fcntl.h process.h winsock2.h ws2tcpip.h windows.h; do
    guard="UYA_WASM_$(echo "$h" | tr 'a-z.' 'A-Z_')"
    printf '#ifndef %s\n#define %s\n#endif\n' "$guard" "$guard" > "$BUILD/fakeinc/$h"
done

fail() {
    echo "FAIL: $*" | tee -a "$LOG"
    echo "FAIL: $*" > "$FAILFILE"
    exit 0
}
rm -f "$FAILFILE"
: > "$LOG"
run() { echo "+ $*" | tee -a "$LOG"; "$@" >>"$LOG" 2>&1; }

[ -x "$UYA" ] || fail "uya compiler not found: $UYA"
command -v "$CLANG" >/dev/null 2>&1 || fail "clang not found: $CLANG"
command -v "$NODE" >/dev/null 2>&1 || fail "node not found: $NODE"

# 1. Uya -> C99 (TARGET_OS=unknown avoids target-specific runtime syscalls).
run env TARGET_OS=unknown TARGET_ARCH=unknown UYA_ROOT="$UYA_ROOT" \
    "$UYA" build --no-split-c --c99 "$SRC" -o "$BUILD/probe.c" \
    || fail "Uya C99 codegen failed (see $LOG)"
grep -q 'uya_syscall3' "$BUILD/probe.c" || fail "generated C lacks uya_syscall3"

# 2. Patch generated C for wasm (local stubs + drop Windows host bridge).
run python3 "$HERE/preprocess.py" "$BUILD/probe.c" "$BUILD/probe.wasm.c" \
    || fail "preprocess failed"

# 3. clang wasm32 compile (nostdlib, no WASI sysroot needed).
run "$CLANG" --target=wasm32-unknown-unknown -std=c99 -O0 -fno-builtin -w \
    -nostdlib -I"$BUILD/fakeinc" -include "$HERE/shim.c" \
    -c "$BUILD/probe.wasm.c" -o "$BUILD/probe.o" \
    || fail "clang wasm32 compile failed (see $LOG)"

# 4. Link: --no-entry, export main (clang renames it __main_argc_argv) + memory.
run "$CLANG" --target=wasm32-unknown-unknown -nostdlib \
    -Wl,--no-entry -Wl,--export=__main_argc_argv -Wl,--export-memory \
    -Wl,--import-undefined "$BUILD/probe.o" -o "$BUILD/probe.wasm" \
    || fail "wasm link failed (see $LOG)"

python3 - "$BUILD/probe.wasm" <<'PY' || fail "bad wasm magic"
import sys
b = open(sys.argv[1], 'rb').read(4)
sys.exit(0 if b == b'\x00asm' else 1)
PY

# 5. Run in node; harness prints syscall trace and the sentinel.
set +e
"$NODE" "$HERE/harness.mjs" "$BUILD/probe.wasm" 2>&1 | tee -a "$LOG"
rc=${PIPESTATUS[0]}
set -e
if [ "$rc" -ne 0 ] || ! grep -q '^wasm-uya-syscall-ok$' "$LOG"; then
    fail "node harness did not print wasm-uya-syscall-ok (rc=$rc)"
fi
echo "OK: wasm-uya-syscall-ok (artifacts in $BUILD)"
