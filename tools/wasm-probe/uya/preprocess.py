#!/usr/bin/env python3
"""Prepare Uya-generated C99 for a standalone wasm32 build.

Transformations (all outputs stay inside build/wasm-probe/uya/):
  1. Replace host system headers with tiny local stubs (no WASI sysroot here).
  2. Remove the generated Windows host bridge (#if defined(_WIN32) ||
     defined(UYA_TARGET_WINDOWS) ... #endif), which conflicts with shim.c's
     wasm-import funnel. The generated uya_syscall0..6 wrappers are KEPT:
     shim.c defines UYA_TARGET_WINDOWS, so they forward to uya_windows_syscall
     implemented by shim.c as a wasm import.
"""
import sys
from pathlib import Path

src = Path(sys.argv[1])
dst = Path(sys.argv[2])
text = src.read_text()

# 1. Local stubs win via -Ibuild/wasm-probe/uya/fakeinc.
for hdr in ('stdio.h', 'errno.h', 'math.h', 'sys/stat.h', 'sys/types.h',
            'io.h', 'direct.h', 'fcntl.h', 'process.h', 'winsock2.h',
            'ws2tcpip.h', 'windows.h'):
    text = text.replace(f'#include <{hdr}>', f'#include "{hdr}"')

# 2. Drop the Windows host bridge block: from the guard whose body starts with
#    `#define timeval uya_win_native_timeval` to its matching #endif before the
#    `// 字符串常量` marker.
start = text.find('#if defined(_WIN32) || defined(UYA_TARGET_WINDOWS)\n#define timeval uya_win_native_timeval')
end = text.find('// 字符串常量', start)
if start < 0 or end < 0:
    print('preprocess: Windows bridge block not found', file=sys.stderr)
    sys.exit(1)
end_endif = text.rfind('#endif', start, end)
if end_endif < 0:
    print('preprocess: bridge #endif not found', file=sys.stderr)
    sys.exit(1)
text = text[:start] + '/* Windows host bridge elided: wasm import shim instead */\n' + text[end_endif + len('#endif'):]

dst.write_text(text)
print(f'preprocess: {src} -> {dst} ({len(text)} bytes)')
