# wasm-linux-abi：x64lang 形状 guest 的最小端到端验收（M3 第一刀）

## 用途

证明 `build/wasm-core/c6os.wasm` **现有**的
`lx_syscall_wasm(i64 nr, i64 a1..i64 a6) -> i64` 导出能接住 x64lang 提升
出来的 guest 形状：

- guest 只导入一条函数 `linux.syscall(nr:i64, a1..a6:i64) -> i64`；
- 号是 x86_64 Linux 号、返回值 `-errno`、结构按 x64 布局；
- 指针参数是 guest 自己线性内存里的 32 位偏移（x64lang 的 `x64_addr()` 之后）。

c6os 只能解引用自己线性内存里的指针，所以宿主桥在 JS 闭包里按号做跨内存拷贝：

```text
guest 线性内存 --copy--> c6os scratch 0x180000 --lx_syscall_wasm--> c6os
guest 线性内存 <--copy-- c6os scratch           <--lx_syscall_wasm-- c6os
```

合成 guest（`synthetic-guest.c`）成功路径只往 fd 1 写一行固定文本，然后
`exit_group(0)`；任何检查失败都会先往 fd 1 写诊断再以非 0 退出，不静默。

## 命令

前置（默认 c6c 0.6.7 没有 wasm32 target，必须用 c6.bak）：

```sh
make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak
```

运行：

```sh
node tools/wasm-linux-abi/run-x64lang-guest.mjs
```

最后一行固定是 `PASS: wasm-linux-abi x64lang-shaped guest`；失败打印
`FAIL: ...` 并 exit 1。guest 由 runner 用 clang 每次重编，产物只落在
`build/wasm-linux-abi/synthetic-guest.wasm`。

环境变量：`WASM_LINUX_ABI_C6OS`（内核 wasm 路径）、
`WASM_LINUX_ABI_BUILD_DIR`（产物目录）、`WASM_LINUX_ABI_CLANG`（编译器）。

## 已经接住的东西

- `write(1)` 的 buf：guest → 内核 scratch → `c6_wasm_write`，stdout 字节精确匹配；
- `clock_gettime(228)` 的 16 字节 timespec 出参：内核写 scratch，桥拷回 guest；
- `getcwd(79)` 的 buf 出参（同上）；
- `getpid(39)`：无指针参数，纯转发（独立内核没有 task，返回 1）；
- `exit_group(231)`：桥记录退出码后抛 `GuestExit`，不进入内核；
- 桥边界用例：`nr=0x100000000n -> -22n`、`nr=9999n -> -38n`、
  坏 guest 指针（`0xfffffff0` + 64）`-> -14n`。

## 已知缺口（属于现有内核导出/ABI，不是本 harness 的）

1. **exit 不展开栈**：独立模式没有 task，`exit/exit_group` 只能由宿主桥本地
   终结；内核 `wasm_syscall` 的 exit 分支依赖调度器上下文。
2. **getcwd 无 NUL**：c6os 直接透传宿主返回长度，桥只拷回长度内的字节。
   浏览器宿主的 `fsGetcwd` 写 `cwd\0` 但返回长度不含 NUL，本 harness 照抄
   该 ABI；需要 NUL 的 guest 必须自己补。
3. **brk 是内核堆**：`lx_syscall_wasm(12, ...)` 返回 `WASM_BRK_BASE..LIMIT` 的
   内核线性内存偏移，不是 guest 堆。x64lang guest 的 brk 应由宿主在 guest
   memory 里实现。
4. **mmap/mprotect/munmap** 未收录 → `-ENOSYS`；futex/clone/execve/信号同理。
5. **socket 指针参数未跨内存拷贝**：本 harness 的 `c6_wasm_socket_open` 返回
   `-ENOSYS`，内核在解引用前就回 `-EBADF`，所以 socket 号只原样转发。接真实
   网络前需要按号补 connect/sendto/recvfrom/getsockopt 的拷贝表。
6. **还没有 `linux_syscall` 独立入口**：现在复用 legacy `lx_syscall_wasm`；
   `nr` 高 32 位校验和 x64 号表白名单都在宿主桥里，不在内核里。

legacy `env.uya_wasm_syscall`（uya-agent）路径与内核构建完全没动。

## 下一刀

x64lang 侧加 `-DX64_LINUX_ABI=1` 变体，c6os 侧新增
`linux_syscall(i64 nr, i64 a1..a6) -> i64` 导出和 `make check-wasm-linux-abi`
门禁（契约见 `docs/x64lang-c6os-integration.md`、`docs/c6os-linux-abi.md`）。
本目录的合成 guest 就是那个门禁的 guest 夹具。
