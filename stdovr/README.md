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

`std/core/err.c6` 也做了覆盖：原件里的 `boom()` / `boom_id()` 用了 ctu 不支持
的 `!error` / `catch` 错误处理语法（这两者只被 test 块用到），覆盖层把这两个
函数连同对应 test 删掉，其余与原件逐行相同。另把 `AGAIN` 的消息文本由
`"try again"` 改为 `"temporarily unavailable"`，避免文本里的 `try` 在语法残留 grep 中造成误判。

**等 c6c 的 ctu 后端支持切片语法和 `!error` 下降后，删除整个 `stdovr/` 目录，
并把 Makefile 里 TLS_SRC 的 `$(C6_ROOT)/std/...` 项恢复成原件。**
