# P2 实测结论：c6os wasm 内核最小骨架

复现：`make check-wasm-core`（最后一行 `PASS: wasm core`）。
产物只写入 `build/wasm-core/`。宿主引擎是 node（`tools/wasm-run/run-wasm-core.js`），
没有引入 wasm 解释器/JIT。

## 结论：PASS

`kernel/tick.c6`（真实内核 tick 模块）+ `port/wasm` 宿主端口/协作调度 +
`abi/wasm-linux` 最小 syscall + `tests/wasm` 任务被编成 wasm32，node 实例化后
完成「写一行 → 3 次宿主 tick → clock/nanosleep/brk/read → exit(0)」闭环。

实测输出摘录：

```
magic=0061736d
exports=memory,c6os_yield_count,c6os_init,c6os_tick,c6os_run,c6os_tick_count
imports=env.c6_wasm_exit,env.c6_wasm_now,env.memset,env.c6_wasm_write,env.c6_wasm_read
c6os_init=ok
ticks_after_host_ticks=3
host_write="c6os wasm core: hello\n"
host_write="c6os wasm core: ticks="
host_write="3"
host_write="\n"
host_write="c6os wasm core: clock=ok\n"
host_write="c6os wasm core: sleep=2\n"
host_write="c6os wasm core: tick_after_sleep="
host_write="5"
host_write="\n"
host_write="c6os wasm core: echo="
host_write="from-host\n"
host_write="c6os wasm core: brk=ok\n"
host_write="c6os wasm core: badfd=ok\n"
c6os_run_return=0
final_ticks=5 yields=0 now_calls=1
tick_after_sleep=5
PASS: wasm core
```

`od -An -tx1 -N8 build/wasm-core/c6os.wasm` 对应 `00 61 73 6d 01 00 00 00`。

## 工具链

- 编译器：`/home/winger/c6/tcc/c6 --target=wasm32-unknown-unknown -nostdlib
  -Iinclude -Iabi/wasm-linux -Iport/wasm --emit-llvm`。
  实测生成的 IR **没有** `module asm`（0 行），三元组是
  `wasm32-unknown-unknown`，指针 i32；无需 `grep -v '^module asm '` 后处理。
  验证命令行：`grep -c '^module asm ' build/wasm-core/kernel/tick.ll`（输出 0）。
- 链接：`clang --target=wasm32-unknown-unknown -nostdlib -Wl,--no-entry
  -Wl,--allow-undefined -Wl,--initial-memory=2097152 -Wl,--export=...`。
- JS 提供 `env.c6_wasm_write(ptr,len)`、`env.c6_wasm_read(ptr,len)`、
  `env.c6_wasm_now() -> i64(BigInt)`、`env.c6_wasm_exit(code)`、`env.memset`、
  `env.memmove`、`env.__c6_th_join_all`。
- 若较新 c6c 不稳定，回退路径（未在本次验收中使用）：
  `/home/winger/.local/bin/c6 -B /home/winger/.local/bin -nostdlib ... --emit-llvm`
  后执行 `grep -v '^module asm ' x.ll > x.clean.ll` 再交给 clang；
  该 c6 把 C 外部符号前缀成 `c6_*`，JS import 名要跟着改（见 P0 FINDINGS）。

## P0 三处坑的落实情况

1. `ptrtoint` 静态初始化器：本项目没有函数指针的静态初始化槽；
   函数指针只在运行期赋值，规避了 wasm32 的拒绝。
2. 构造器：未用 `__attribute__((constructor))`；JS 显式调用导出 `c6os_init()`。
3. 32 位指针：`abi/wasm-linux/wasm_abi.h` 用 `WASM_MEM_LIMIT 0x200000`、
   `WASM_BRK_BASE 0x100000`、`WASM_STACK_TOP 0x1F0000` 等 32 位常量；
   没有使用 `C6OS_LINUX_STACK_TOP 0x7fffffffe000ull` 等 64 位 VA。
   `WasmTimespec` 仍用两个 i64（wasm32 支持 i64），共 16 字节。

## 关键取舍：不直接链接 kernel/task.c6

实验过把真实 `kernel/task.c6` + `tick/timeout/timer` 一起编进 wasm：
c6 生成 IR 时把结构体中的指针字段按 8 字节（i64）存储，但 `t->ctx == 0`
判空只读低 4 字节；实测 `g_tasks[0].ctx=1`（线性内存已写入非零句柄）仍返回
`-3`，且该行为随源码中无关赋值变化（同一份 kernel/task.c6 有时返回 0、
有时返回 -3）。这属于 c6 wasm32 IR 的 64 位指针模型问题，不是调度算法问题。

因此 P2 的协作调度由 `port/wasm/c6os_wasm.c6` 实现（纯 c6，无栈切换），
保留真实 `kernel/tick.c6` 的时间语义。任务函数跑一段就 return/yield；
`nanosleep` 在协作模型下以推进虚拟 tick 实现（无法在 syscall 中途挂起任务栈），
测试任务在 sleep 后继续跑完并 exit(0)。P3 若要恢复完整 kernel/task.c6，
需先让 c6c 在 wasm 目标下按 i32 布局指针字段。

## 面向 P3/P4 的接口

- 宿主导入：`c6_wasm_write/read/now/exit`；P4 增加 `c6_wasm_socket_*` 时
  沿用 `env` 模块与线性内存取参约定。
- 导出：`c6os_init/c6os_tick/c6os_run/c6os_tick_count/c6os_yield_count`。
- syscall 入口：`i64 wasm_syscall(i64 nr, i64 a0..a5)`，返回 `-errno`；
  当前实现 write/read/exit/clock_gettime/nanosleep/brk/getpid/close，
  socket 系列留给 P4。
- 任务入口：`wasm_task_create(name, entry, arg, prio, stack)`；
  `c6os_app_init()` 是 JS 调 init 后的应用 hook（P3 替换成动态装载逻辑）。

---

# P3 实测结论：c6os.wasm 作为 uya-agent.wasm 的 Linux ABI 后端

复现：`make check-wasm-load`（最后一行 `PASS: wasm dynamic load`）。产物写入
`build/wasm-load/`：同一套内核/syscall 源换成 `tests/wasm/wasm_load_main.c6`
的 app hook，`tests/wasm/fake_agent.c` 由 clang 直编 wasm32 作为最小假 agent。
没有 wasm 解释器/JIT，动态装载通过宿主 `WebAssembly.Module/Instance` 导入完成。

## 结论：PASS

1. **统一入口导出**：`lx_syscall_wasm(nr,a0..a5)->i64` 转调 `wasm_syscall`，
   参数全是 i64（Linux long 宽度），返回 `-errno`。`tools/wasm-host/imports.mjs`
   的 `makeImports({c6os})` 转发约定（nr + 6 个 i64）与此一致。
2. **hi 路径 syscall 分发**（号沿用 x86_64，`-errno`：EBADF=9/EFAULT=14/
   ENOMEM=12/EINVAL=22/ENOSYS=38/EAGAIN=11）：
   gettid=186（返回当前任务槽号，非任务上下文返回 1）、read=0、write=1、
   openat=257、close=3、clock_gettime=228、gettimeofday=96、nanosleep=35、
   socket=41、connect=42、send=44、recv=45、sendto=46、recvfrom=47、poll=7、
   getsockopt=55、fstat=5、lseek=8、getcwd=79，以及原有 brk=12/exit=60/
   getpid=39。fd 表区分 stdio/文件/socket，`close` 按类别委托。
3. **宿主委托导入**：`c6_wasm_socket_open/connect/send/recv/sendto/recvfrom/
   close/poll_get/getsockopt`、`c6_wasm_fs_open/read/write/close/fstat/lseek/
   getcwd`、`c6_wasm_module_load/start/step/exit`。P2 harness 增加确定性
   `-ENOSYS` 桩，`make check-wasm-core` 继续 PASS。
4. **动态装载/进程登记**：`c6os_module_load/start/exit/count/state` 导出。
   宿主 instantiate 返回 host id，c6 侧只存 u32 id 到模块表，不存指针字段
   （规避 c6 wasm32 IR 的 64 位指针布局问题）；`start` 经 `wasm_task_create`
   登记到 P2 任务槽，`step` 在调度循环里调用模块导出，模块完成/`exit` 回收。

实测输出摘录（`make check-wasm-load`）：

```
exports=memory,c6os_module_load,c6os_module_start,c6os_module_exit,c6os_module_count,c6os_module_state,c6os_yield_count,c6os_init,c6os_tick,c6os_run,c6os_tick_count,lx_syscall_wasm
imports=env.c6_wasm_now,env.c6_wasm_write,env.c6_wasm_module_step,env.c6_wasm_module_load,env.c6_wasm_module_exit,env.c6_wasm_module_start,env.c6_wasm_fs_write,env.c6_wasm_socket_send,env.c6_wasm_read,env.c6_wasm_fs_read,env.c6_wasm_fs_open,env.c6_wasm_fs_close,env.c6_wasm_socket_close,env.c6_wasm_socket_open,env.c6_wasm_socket_connect,env.c6_wasm_socket_sendto,env.c6_wasm_socket_recvfrom,env.c6_wasm_poll_get,env.c6_wasm_getsockopt,env.c6_wasm_fs_fstat,env.c6_wasm_fs_lseek,env.c6_wasm_fs_getcwd
agent_imports=env.uya_wasm_syscall
c6os_init=ok
host_module_load name=fake-agent bytes=628
host_module_id=1 agent_exports=memory,agent_step
module_load_id=1
module_state_loaded=1
host_module_start id=1 argc=1 argv=["hi"]
module_start_rc=0
module_state_running=2
agent_syscall nr=186 a1..a3=0,0,0 ret=1
host_write="fake-agent: hi\n"
agent_syscall nr=1 a1..a3=1,1024,15 ret=15
host_module_step id=1 rc=0
c6os_run_return=0
module_state_done=3
agent_syscalls=186,1
host_module_exit id=1 name=fake-agent code=0
module_exit_rc=0
module_count_after_exit=0
host_modules_after_exit=0
PASS: wasm dynamic load
```

假 agent 只调 nr=186/gettid（ret=1）和 nr=1/write（15 字节 `fake-agent: hi\n`），
其线性内存中的写缓冲由 JS shim 拷入 c6 scratch（0x180000）后再调用
`lx_syscall_wasm`；生命周期状态 1=loaded → 2=running → 3=done → 回收。

## 取舍 / P4/P5 对接点

- `poll` 只做一次非阻塞快照（`c6_wasm_poll_get` 返回事件位），不能在 syscall
  中间挂起任务；P4 若有需要可把该导入升级为宿主侧带超时等待。
- `recv` 在非阻塞宿主导入无数据时返回 `-EAGAIN`，事件循环不得假定永远就绪。
- `WasmStat` 是 Linux x86-64 144 字节布局；若 P5 的 uya-agent C99→wasm32
  产物按 musl 的 `struct stat` 布局读，需在宿主 `fs_fstat` 填充侧做字段映射。
- 本 harness 的 socket/fs 导入仍是 `-ENOSYS` 桩；P4 接真实宿主网络/文件。
- `tools/wasm-host/imports.mjs` 当前把 agent 指针直接传给 `lx_syscall_wasm`，
  P5 需按本 harness 的 `agentSyscall()` 示例补跨 linear memory 拷贝（尤其是
  I/O 缓冲与 timespec/pollfd/stat 结构）。
- fork/execve/waitpid、readlink、newfstatat、epoll、futex 未实现（P1b §4 的 P2
  档，hi 请求 headless 路径不阻塞）；模块 `start` 的语义是宿主新实例而非 COW。
