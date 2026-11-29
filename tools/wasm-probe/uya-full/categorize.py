#!/usr/bin/env python3
"""Categorise *verbatim* compiler/linker errors from the uya-full probe.

Usage: categorize.py <findings.md> <log> [<log> ...]

Writes a markdown table into the FINDINGS.md section delimited by
<!-- ERRORS-BEGIN --> / <!-- ERRORS-END --> and a plain-text copy to
build/wasm-probe/uya-full/ERRORS_BY_CATEGORY.txt.  Never fails the caller.
"""
import re
import sys
from collections import OrderedDict
from pathlib import Path

BEGIN = '<!-- ERRORS-BEGIN -->'
END = '<!-- ERRORS-END -->'

CATEGORIES = [
    '头文件/typedef', 'extern libc 符号', 'syscall helper',
    '@asm / SIMD', 'renderer/TUI', '其他',
]
ASM_RE = re.compile(r'\basm\b|emmintrin|xmmintrin|smmintrin|arm_neon|register name')
TUI_RE = re.compile(r'uya_win_|\bterm_|\btui_|renderer|screen_|glyph')
SYSCALL_RE = re.compile(r'@syscall|uya_syscall|uya_windows_syscall|uya_wasm_syscall')
HEADER_NEEDLES = [
    'file not found', 'unknown type name', 'typedef', 'redefinition',
    'conflicting types', 'unknown builtin', 'expected type name',
    'field has incomplete type', 'unexpected token', 'use of undeclared identifier',
    "expected ';'", 'incompatible type', 'int-conversion',
]
LIBC_NEEDLES = [
    'implicit declaration', 'undeclared identifier', 'undefined symbol',
    'undefined reference', 'getsockopt', 'sigaction', 'setsid',
    '_NSGetExecutablePath',
]


def classify(line):
    low = line.lower()
    # The syscall backend's #error wins over everything else.
    if SYSCALL_RE.search(line) or '#error "@syscall' in line:
        return 'syscall helper'
    if ASM_RE.search(low):
        return '@asm / SIMD'
    if TUI_RE.search(low):
        return 'renderer/TUI'
    for needle in LIBC_NEEDLES:
        if needle in low:
            return 'extern libc 符号'
    for needle in HEADER_NEEDLES:
        if needle in low:
            return '头文件/typedef'
    return '其他'


def collect(logs):
    found = []
    for path in logs:
        try:
            text = Path(path).read_text(errors='replace')
        except OSError:
            continue
        for line in text.splitlines():
            if 'error:' in line.lower() or '#error' in line:
                found.append(line.rstrip())
    return found


def main(argv):
    if len(argv) < 3:
        print('usage: categorize.py <findings.md> <log> [log...]', file=sys.stderr)
        return 2
    findings = Path(argv[1])
    lines = collect(argv[2:])
    grouped = OrderedDict((c, []) for c in CATEGORIES)
    for line in lines:
        grouped[classify(line)].append(line)

    out = ['| 类别 | 数量 | 报错原文（前 5 条） |', '|---|---:|---|']
    for cat, items in grouped.items():
        if not items:
            out.append(f'| {cat} | 0 | — |')
            continue
        sample = '<br>'.join('`' + s.replace('|', '\\|')[:240] + '`' for s in items[:5])
        out.append(f'| {cat} | {len(items)} | {sample} |')
    out.append('')
    out.append(f'合计 `error:` 行：{len(lines)}。完整原文见 '
               '`build/wasm-probe/uya-full/ERRORS_BY_CATEGORY.txt`。')
    section = '\n'.join(out)

    plain = []
    for cat, items in grouped.items():
        plain.append(f'===== {cat}: {len(items)} =====')
        plain.extend(items)
    Path('build/wasm-probe/uya-full/ERRORS_BY_CATEGORY.txt').write_text('\n'.join(plain) + '\n')

    if findings.exists():
        text = findings.read_text()
        if BEGIN in text and END in text:
            a = text.index(BEGIN) + len(BEGIN)
            b = text.index(END)
            text = text[:a] + '\n' + section + '\n' + text[b:]
            findings.write_text(text)
    print(section)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
