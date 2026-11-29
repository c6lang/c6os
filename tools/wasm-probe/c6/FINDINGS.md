# P0 可行性尖兵：c6 → LLVM IR → wasm32 → node 实测结论

复现：`bash tools/wasm-probe/c6/run.sh`（最后一行应为 `wasm-c6-ok`）。
所有产物只写入 `build/wasm-probe/c6/`。

## 结论：**可行（需三处绕行）**

最小闭环已实测跑通：`min.c6`（`main` 返回 42）→ `c6 --emit-llvm` → `clang --target=wasm32-unknown-unknown` →
`min.wasm` → node `WebAssembly.instantiate` → `main(0,0)` 返回 **42**。

wasm 头部与导出（node 读回）：

```
magic=0061736d
exports=memory,main
main_return=42
```

`od -An -tx1 -N8`：`00 61 73 6d 01 00 00 00`。

### 绕行 1：c6c 硬编码的 x86-64 模块级汇编必须剔除

`c6 -B <dir> -nostdlib --emit-llvm` 生成的 IR 仍带 **124 行** `module asm`，内容是 x86-64 跳板
（`mov %rdx, %r9`、`syscall`、`lock xadd`、`rep movsb` …）。直接交给 wasm32 clang：

```
<inline asm>:4:6: error: Unexpected token in operand: %
        mov %rdx, %r9
...
error: cannot compile inline asm
```

`grep -v '^module asm '` 后即可编译。这是 c6c LLVM 后端把宿主原生跳板无条件写进模块导致的，
不是前端语法问题。

### 绕行 2：裸 wasm 缺 libc，链接要放开未定义符号并由 JS 提供 import

`llvm.memset` 在 wasm32 上被降级成 `env.memset` 调用。使用：

```
-nostdlib -Wl,--no-entry -Wl,--export=main -Wl,--allow-undefined
```

node 侧提供 `env.memset`（以及 C 外部函数对应的 import）即可，无需 WASI。

### 绕行 3：c6 IR 的指针是 64 位，wasm32 目标是 32 位

见约束③。当前 `c6` 默认 triple 不是 wasm，所以 IR 里 `ptr` 语义按 64 位建模；
clang 再按 32 位解释，导致函数指针静态初始化器直接被拒。

---

## 约束① 带函数指针的静态初始化器：**被 wasm 目标拒绝（与预期一致）**

源码 `fp_init.c6`：

```c
static int seven(void) { return 7; }
int (*fp)(void) = seven;
int main(void) { return fp(); }
```

c6 生成的 IR 把函数地址写成了 64 位常量表达式：

```
@__c6l_D = internal global <{ [32 x i8], i64, [0 x i8] }>
  <{ [32 x i8] c"...", i64 ptrtoint (ptr @c6_seven to i64), [0 x i8] c"" }>, align 16
```

clang 19 wasm32 报错原文（剔除 module asm 后，否则先报汇编错）：

```
warning: overriding the module target triple with wasm32-unknown-unknown [-Woverride-module]
fatal error: error in backend: Unsupported expression in static initializer: ptrtoint (ptr @c6_seven to i64)
clang: error: clang frontend command failed with exit code 70 (use -v to see invocation)
```

结论：wasm32 没有函数的绝对地址，`ptrtoint(ptr -> i64)` 不是合法的静态初始化器常量表达式。
必须把这类槽位改成「初值 0 + 启动期填值」。

## 约束② 构造器 `@__llvm_init` / `llvm.global_ctors`：**不会在实例化时执行；在首次调用导出函数时执行**

用 `ctor.c6`（`__attribute__((constructor))` 里调 `log_i32(101)`，`main` 里调 `log_i32(202)`）实测两种形态：

1. **本机 `/home/winger/.local/bin/c6` 默认 `--emit-llvm`**：IR 里
   `define internal void @__llvm_init` 与 `@llvm.global_ctors` 都是 **0 个**。
   c6 前端改为在 `main` 包装函数里直接显式调用构造器：

   ```
   define i32 @main(i32 %argc, ptr %argv) {
     %c0 = bitcast ptr @c6_setup to ptr
     %cr0 = call i64 %c0()
   ```

   node 实测：`calls_after_instantiate=[]`，`calls_after_main=[101,202]`，`main_return=0`。
   即构造器在 `main` 被调用时、函数体之前执行，**实例化时不执行**。

2. **支持 `--target=wasm32-unknown-unknown` 的 c6c**（本机 `/home/winger/c6/tcc/c6`，仅作旁证，
   `run.sh` 不依赖它）：IR 里出现

   ```
   define internal void @__llvm_init() { ... }
   @llvm.global_ctors = appending global [1 x { i32, ptr, ptr }]
     [{ i32, ptr, ptr } { i32 65535, ptr @setup, ptr null }]
   ```

   `wasm-ld` 生成 `__wasm_call_ctors`，并把它插进导出包装函数：

   ```
   00000fa0 <main.command_export>:
        fa2: 10 02        call   2        ; __wasm_call_ctors
        fa8: 10 05        call   5        ; main
   ```

   node 实测同样是 `calls_after_instantiate=[]` → `calls_after_main=[101,202]`。

结论：裸 wasm 没有 CRT start section 在实例化时跑构造器；`llvm.global_ctors` 只被
`wasm-ld` 挂到导出函数包装器上，**首次调用导出函数时才执行**。若只导出别的函数而从不调用
`main`，构造器根本不会跑。依赖构造器的初始化不可靠，应改成显式 init 函数。

## 约束③ 指针是 32 位（i32）；c6os 的 64 位 VA 常量不可用

* `ptrsize.c6`（`return sizeof(void*)`）经本机 c6 默认 IR 编译后在 node 返回 **8**；
  IR 里可见 `store i64 8, ptr %s0`。而 wasm32 目标上指针是 i32。
* 直接证据就是约束①的报错：`ptrtoint (ptr @c6_seven to i64)` 在 wasm32 上非法——
  指针只能 `ptrtoint ... to i32`。
* 旁证（同上那台支持 wasm target 的 c6c）：`sizeof(void*)` 的 wasm 目标 IR 是
  `store i32 4, ...`，编译后 node 返回 **4**。
* c6os 现存常量如 `include/c6os/config.h` 的 `C6OS_LINUX_STACK_TOP 0x7fffffffe000ull`、
  `include/c6os/linux_proc.h` 的 `LX_FD_NONE 0xffffffffffffffffull` 都超过 32 位，
  在 wasm32 上要么被截断、要么无法作为地址使用。

结论：这些 64 位 VA 常量不能直接搬到 wasm32；必须按目标参数化/重映射到 32 位线性内存偏移。

---

## 需要的补丁方向（下一步）

1. **给 c6c 增加 wasm32 目标选择**：`/home/winger/.local/bin/c6` 拒绝
   `--target=wasm32-unknown-unknown`（报「只支持 x86-64 默认与 aarch64」）。
   本机另一份较新的 c6c 源码（`tcc/llvm-gen.c`）已实现 `l_arch_wasm()`、`@__llvm_init`
   与 `@llvm.global_ctors` 处理；把该能力同步到所用 c6c 即可免去绕行 1/3。
2. **剔除宿主 asm 跳板**：wasm 目标下不要输出 `module asm`（或按 target CONDITION 化），
   否则必须像本探针一样 `grep -v` 后处理。
3. **静态初始化器走 `@__llvm_init`**：wasm 下把函数指针/绝对地址槽位保持 zeroinitializer，
   由 `@__llvm_init`（挂在 `llvm.global_ctors`）在启动期填值；并注意该 ctor 只在首次调用
   导出函数时运行，最好同时导出一个显式 `__c6_wasm_init()` 供 JS 调用。
4. **提供 wasm 运行时**：需要 `libtcc1-wasm32.a`（本机 `--print-targets` 显示缺失），
   或在 JS 侧提供 `env.memset` / `env.c6_*` 等 import（本探针采用后者）。
5. **VA 常量参数化**：把 64 位 VA 收敛成配置宏，wasm32 下换成 32 位线性内存偏移；
   禁止把 `u64` 直接 `inttoptr`。
