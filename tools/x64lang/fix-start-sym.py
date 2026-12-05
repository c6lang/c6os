#!/usr/bin/env python3
"""Restore a zero-sized entry function symbol so x64lang can lift the ELF.

The lift's entry rule needs a sized STT_FUNC at the ELF entry (normally
`_start`).  Zig/lld sometimes emits `_start` with st_size 0 although the next
function symbol in the same section bounds it exactly; this restores the true
size from that next symbol (22 bytes for the musl crt1 used by the page guest).

usage:
  fix-start-sym.py <elf> [<out>]

Without <out> the file is fixed in place (the original behavior); with <out>
the fixed copy is written there and <elf> is left untouched.  Prints one line
describing what it did; exits 3 when the ELF has no symbol table at all
(x64lang cannot lift a fully stripped ELF, see x64-docker-guest.mjs).
"""
import struct
import sys


def main(argv):
    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        sys.stderr.write(__doc__)
        return 2
    src = argv[1]
    dst = argv[2] if len(argv) > 2 else src
    with open(src, "rb") as fh:
        data = bytearray(fh.read())
    if len(data) < 64 or data[:4] != b"\x7fELF":
        sys.stderr.write("%s: not an ELF file\n" % src)
        return 3

    e = struct.unpack_from("<16sHHIQQQIHHHHHH", data, 0)
    entry, shoff, shentsize, shnum = e[4], e[6], e[11], e[12]
    secs = [struct.unpack_from("<IIQQQQIIQQ", data, shoff + i * shentsize) for i in range(shnum)]
    # SHT_SYMTAB first (the normal case); SHT_DYNSYM is the fallback for an ELF
    # whose only symbol table is the dynamic one (static-PIE / stripped-but-
    # exported builds).  x64lang itself accepts either table.
    symtab = next((s for s in secs if s[1] == 2), None)
    if symtab is None:
        symtab = next((s for s in secs if s[1] == 11), None)
    if symtab is None:
        sys.stderr.write(
            "%s: ELF has neither .symtab nor .dynsym (stripped): x64lang needs "
            "function symbols to find code; use an unstripped static binary\n" % src
        )
        return 3

    strtab = secs[symtab[6]]

    def name(off):
        end = data.index(b"\0", strtab[4] + off)
        return data[strtab[4] + off:end].decode(errors="replace")

    entries = []
    for i in range(symtab[5] // 24):
        off = symtab[4] + i * 24
        st_name, st_info, st_other, st_shndx, st_value, st_size = struct.unpack_from("<IBBHQQ", data, off)
        entries.append((name(st_name), st_info & 0xF, st_shndx, st_value, st_size, off))

    # Prefer the function that actually sits at e_entry; fall back to `_start`.
    start = next((t for t in entries if t[1] == 2 and t[3] == entry and t[4] > 0), None)
    if start is not None:
        print("%s: entry function %s at 0x%x already sized %d" % (src, start[0], entry, start[4]))
        if dst != src:
            with open(dst, "wb") as fh:
                fh.write(data)
        return 0
    start = next((t for t in entries if t[0] == "_start"), None)
    if start is None:
        print("%s: no symbol at entry 0x%x and no _start; nothing to fix" % (src, entry))
        if dst != src:
            with open(dst, "wb") as fh:
                fh.write(data)
        return 0
    if start[4] != 0:
        print("%s: _start already sized %d" % (src, start[4]))
        if dst != src:
            with open(dst, "wb") as fh:
                fh.write(data)
        return 0

    nxt = min(
        (t for t in entries if t[1] == 2 and t[2] == start[2] and t[3] > start[3]),
        key=lambda t: t[3],
    )
    struct.pack_into("<Q", data, start[5] + 16, nxt[3] - start[3])
    print("%s: _start 0x%x size <- %d (next %s)" % (src, start[3], nxt[3] - start[3], nxt[0]))
    with open(dst, "wb") as fh:
        fh.write(data)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
