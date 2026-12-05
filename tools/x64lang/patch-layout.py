#!/usr/bin/env python3
"""patch-layout3.py — grow the lifted guest's anonymous-mmap window to 256 MiB.

Same edit as /tmp/oom-fix/patch-layout.py and /tmp/final-build/patch-layout2.py
(mmap window base 0x05000000 span 16 MiB -> base 0x10000000 span 256 MiB, data
bytes = span - 4096 so the top page stays the guard; the rt window 0x06000000
stays below the new window), but every edit is a *literal* string replace with
an exact-occurrence check.  patch-layout2.py's win_base/win_span rows go
through re.search() with an unescaped "[i64 ...]" and match a single
character, so it aborts here.

usage: patch-layout3.py <in.ll> <out.ll>
"""
import sys

NEW_BASE = 0x10000000          # 256 MiB aligned
NEW_SPAN = 0x10000000          # 256 MiB
NEW_DATA = NEW_SPAN - 4096     # top page stays the guard
OLD_BASE = 0x05000000
OLD_SPAN = 0x01000000
OLD_DATA = OLD_SPAN - 4096

REPLACEMENTS = [
    ("@x64_mmap_base = global i64 %d, align 8" % OLD_BASE,
     "@x64_mmap_base = global i64 %d, align 8" % NEW_BASE),
    ("@x64_mmap_size = global i64 %d, align 8" % OLD_SPAN,
     "@x64_mmap_size = global i64 %d, align 8" % NEW_SPAN),
    ("@x64_mmu_win_base = global [5 x i64] [i64 16777216, i64 140737471643648, "
     "i64 67108864, i64 %d, i64 100663296]" % OLD_BASE,
     "@x64_mmu_win_base = global [5 x i64] [i64 16777216, i64 140737471643648, "
     "i64 67108864, i64 %d, i64 100663296]" % NEW_BASE),
    ("@x64_mmu_win_span = global [5 x i64] [i64 524288, i64 16777216, "
     "i64 8388608, i64 %d, i64 131072]" % OLD_SPAN,
     "@x64_mmu_win_span = global [5 x i64] [i64 524288, i64 16777216, "
     "i64 8388608, i64 %d, i64 131072]" % NEW_SPAN),
    # row 3 of @x64_mmu_win_data: only its data-size element changes, so match
    # the three invariant neighbours plus the old value.
    ("i64 8392704, i64 4194304, i64 %d, i64 65536]" % OLD_DATA,
     "i64 8392704, i64 4194304, i64 %d, i64 65536]" % NEW_DATA),
]


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    src, dst = sys.argv[1], sys.argv[2]
    text = open(src, "r").read()
    for old, new in REPLACEMENTS:
        n = text.count(old)
        if n != 1:
            sys.exit("patch-layout3: %r appears %d times (want 1)" % (old[:70], n))
        text = text.replace(old, new, 1)
    open(dst, "w").write(text)
    print("patch-layout3: %s -> %s (mmap window base 0x%x span 0x%x data 0x%x)"
          % (src, dst, NEW_BASE, NEW_SPAN, NEW_DATA))


if __name__ == "__main__":
    main()
