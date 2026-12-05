; wasm_mem.ll — 内核线性内存的 pages/grow 原语（手写 LLVM IR，非 c6 生成）。
;
; 为什么存在这个文件：
;   c6 0.6.x 没有实现 clang 的 __builtin_wasm_memory_size/grow。在 c6 源码里
;   写这两个名字只会得到一条 "implicit declaration" 警告，然后链接成两个新的
;   宿主导入（--allow-undefined），每个 node/browser harness 都得跟着补，
;   否则 instantiate 直接抛 "function import requires a callable"。
;   内核需要按需扩大自己的线性内存（进程槽位表），所以这里直接把 wasm 的
;   memory.size / memory.grow 两条指令写成 IR，链接期提供符号，**不新增任何
;   宿主导入**，导出面也不变：
;
;     i32 c6_wasm_mem_pages(void);       // 当前页数（1 页 = 64 KiB）
;     i32 c6_wasm_mem_grow(i32 pages);   // 返回旧的页数；失败 -1
;
;   调用方见 abi/wasm-linux/wasm_syscall.c6 的 wasm_arena_alloc()。
;   只被 build/wasm-load 与 build/wasm-core 的宿主链接链消费（见 Makefile 的
;   WASM_LLS/WASM_LOAD_LLS）；guest 内自链接（WASM_GUEST=1）把同一份 IR 交给
;   wasm-ll-link 即可，语义一样。

target triple = "wasm32-unknown-unknown"

declare i32 @llvm.wasm.memory.size.i32(i32 immarg)
declare i32 @llvm.wasm.memory.grow.i32(i32 immarg, i32)

define i32 @c6_wasm_mem_pages() {
  %pages = call i32 @llvm.wasm.memory.size.i32(i32 0)
  ret i32 %pages
}

define i32 @c6_wasm_mem_grow(i32 %pages) {
  %old = call i32 @llvm.wasm.memory.grow.i32(i32 0, i32 %pages)
  ret i32 %old
}