# stdovr — c6 标准库覆盖层（临时）

这是给 ctu（c6 → C99 交叉编译）用的临时覆盖层，只替换两个含切片语法的 std 模块：

- `std/core/rand.c6`     ← `net/rand.c6` 的补丁副本
- `std/encoding/sha1.c6` ← `net/sha1.c6` 的补丁副本

相对 `$(C6_ROOT)/std/...` 的原件，只把切片参数 `T[:]` 改成「指针 + 长度」
（`int[:] a` → `int *a, int n`、`char[:] out` → `char *out, int outlen`），
其余逐行相同。

Makefile 的 TLS 规则通过 `-Istdovr`（放在 `-I$(C6_ROOT)` 之前）让
`#include "std/core/rand.c6"` / `"std/encoding/sha1.c6"` 先命中这里，
从而 TU 源和 import 展开都不再拖进切片运行时。

**等 c6c 的 ctu 后端支持切片语法后，删除整个 `stdovr/` 目录，
并把 Makefile 里 TLS_SRC 的两项恢复成 `$(C6_ROOT)/std/...` 原件。**
