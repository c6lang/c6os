#!/usr/bin/env python3
"""Post-process the Uya-generated single-TU C99 into a wasm32-friendly TU.

Only the *generated C* is modified; /home/winger/uya and /home/winger/uya-agent
are never touched.  Transformations:

  1. system #include <...> -> local fakeinc "..." (no WASI sysroot needed);
  2. elide the generated Win32/CRT host bridge (replaced by shim.c's wasm
     import funnel, so there is exactly one uya_windows_syscall);
  3. apply the Windows single-TU fixes (_rotr64 rename, init-order swap);
  4. replace the six unconditional x86-64 inline-asm functions (setjmp /
     longjmp / signal restorer / pthread trampoline) with wasm-safe stubs.
     The @syscall helpers' own asm lives in inactive #if branches and needs
     no patch; the six above are unconditional and would not assemble on
     wasm32 ("unknown register name 'rax' in asm").
  5. leave everything else byte-identical so compiler errors stay real.
"""
import re
import sys
from pathlib import Path

STUB_HEADERS = [
    'stdio.h', 'errno.h', 'math.h', 'string.h', 'stdlib.h', 'time.h',
    'sys/stat.h', 'sys/types.h', 'sys/time.h', 'unistd.h', 'signal.h',
    'setjmp.h', 'dirent.h', 'sys/socket.h', 'poll.h', 'sys/uio.h',
    'sys/mman.h', 'fcntl.h', 'pthread.h', 'netinet/in.h', 'arpa/inet.h',
    'netdb.h', 'sys/ioctl.h', 'termios.h', 'sys/select.h', 'io.h',
    'direct.h', 'process.h', 'winsock2.h', 'ws2tcpip.h', 'windows.h',
]

IFACE_RE = re.compile(
    r'^__attribute__\(\(used\)\) struct uya_interface_\w+ (\w+) = '
    r'\(struct uya_interface_\w+\)\{.*\.data = \(void\*\)&\((\w+)\) \};$'
)
DEF_RE = re.compile(r'^__attribute__\(\(used\)\) struct (\w+) (\w+) = ')
IF_RE = re.compile(r'^\s*#\s*(if|ifdef|ifndef|endif)\b')

# wasm-safe replacements for unconditional x86-64 asm bodies.
ASM_STUBS = {
    '_pthread_call_start':
        'static __attribute__((used,noinline)) void * _pthread_call_start('
        'void * start_fn, void * start_arg) {\n'
        '    (void)start_fn; (void)start_arg;\n'
        '    return (void *)0;\n'
        '}',
    'libc_setjmp':
        '__attribute__((used)) int32_t libc_setjmp(struct jmp_buf * env) {\n'
        '    (void)env; return 0;\n'
        '}',
    'libc_longjmp':
        '__attribute__((used)) void libc_longjmp(struct jmp_buf * env, '
        'int32_t val) {\n'
        '    (void)env; (void)val;\n'
        '}',
    'libc_sigsetjmp':
        '__attribute__((used)) int32_t libc_sigsetjmp(struct sigjmp_buf * env, '
        'int32_t savemask) {\n'
        '    (void)env; (void)savemask; return 0;\n'
        '}',
    'libc_siglongjmp':
        '__attribute__((used)) void libc_siglongjmp(struct sigjmp_buf * env, '
        'int32_t val) {\n'
        '    (void)env; (void)val;\n'
        '}',
    '_signal_restorer':
        'static __attribute__((used)) void _signal_restorer(void) {}',
}


def elide_windows_bridge(text):
    """Remove the `#if defined(_WIN32) || defined(UYA_TARGET_WINDOWS)` block
    whose body starts with `#define timeval uya_win_native_timeval`, using
    nesting-aware #if/#endif matching."""
    start = text.find(
        '#if defined(_WIN32) || defined(UYA_TARGET_WINDOWS)\n'
        '#define timeval uya_win_native_timeval'
    )
    if start < 0:
        return text, 0
    lines = text[start:].split('\n')
    depth = 0
    end_char = -1
    pos = start
    for line in lines:
        m = IF_RE.match(line)
        if m and m.group(1) == 'endif':
            depth -= 1
            if depth == 0:
                end_char = pos + len(line)
                break
        elif m:
            depth += 1
        pos += len(line) + 1
    if end_char < 0:
        raise RuntimeError('unbalanced #if in Windows host bridge')
    return (text[:start]
            + '/* [uya-full] Win32 host bridge elided; wasm import shim instead */\n'
            + text[end_char:]), 1


def fix_init_order(text):
    lines = text.split('\n')
    def_line = {}
    for i, line in enumerate(lines):
        m = DEF_RE.match(line)
        if m:
            def_line[m.group(2)] = i
    swaps = []
    for i, line in enumerate(lines):
        m = IFACE_RE.match(line)
        if not m:
            continue
        target = m.group(2)
        if target in def_line and def_line[target] > i:
            swaps.append((i, def_line[target]))
    for iface_i, def_i in sorted(swaps, reverse=True):
        decl = lines[def_i]
        del lines[def_i]
        lines.insert(iface_i, decl)
    return '\n'.join(lines), len(swaps)


def replace_fn(text, name, replacement):
    """Replace a whole C function definition (brace-matched) by name."""
    lines = text.split('\n')
    pat = re.compile(r'\b' + re.escape(name) + r'\s*\(')
    for i, line in enumerate(lines):
        if not pat.search(line) or '{' not in line:
            continue
        depth = line.count('{') - line.count('}')
        if depth <= 0:
            continue
        j = i
        while depth > 0:
            j += 1
            if j >= len(lines):
                raise RuntimeError(f'unbalanced braces in {name}')
            depth += lines[j].count('{') - lines[j].count('}')
        lines[i:j + 1] = replacement.split('\n')
        return '\n'.join(lines), 1
    return text, 0


def main(argv):
    if len(argv) != 3:
        print('usage: preprocess.py <generated.c> <out.c>', file=sys.stderr)
        return 2
    src, dst = Path(argv[1]), Path(argv[2])
    text = src.read_text(errors='replace')

    n_inc = 0
    for hdr in STUB_HEADERS:
        needle = f'#include <{hdr}>'
        n_inc += text.count(needle)
        text = text.replace(needle, f'#include "{hdr}"')

    text, n_bridge = elide_windows_bridge(text)
    text, n_swap = fix_init_order(text)
    n_rotr = text.count('_rotr64')
    text = re.sub(r'\b_rotr64\b', 'uya_agent_rotr64', text)
    # wasm32 backend has no frame-address introspection.  This value is only
    # attached to an mmap region as a debug "allocation site" tag.
    n_retaddr = text.count('__builtin_return_address(')
    text = re.sub(r'__builtin_return_address\([^)]*\)', '((void *)0)', text)
    n_asm = 0
    for name, stub in ASM_STUBS.items():
        text, hit = replace_fn(text, name, stub)
        n_asm += hit

    dst.write_text(text)
    print(f'preprocess: {src.name} -> {dst.name} '
          f'({len(text)} bytes; includes={n_inc}, bridge={n_bridge}, '
          f'init-swaps={n_swap}, _rotr64={n_rotr}, retaddr={n_retaddr}, '
          f'asm-stubs={n_asm})')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
