/* P3 最小“假 agent”模块：只用 uya_wasm_syscall 入口做 gettid + write，
 * 验证 宿主 shim -> c6os.lx_syscall_wasm -> c6 wasm_syscall 的往返与
 * load -> start -> syscall -> exit 生命周期。不是 uya-agent.wasm 本体。 */

typedef long long i64;

__attribute__((import_module("env"), import_name("uya_wasm_syscall")))
extern i64 uya_wasm_syscall(i64 nr, i64 a1, i64 a2, i64 a3,
                            i64 a4, i64 a5, i64 a6);

static const char k_msg[] = "fake-agent: hi\n";

__attribute__((export_name("agent_step")))
int agent_step(void) {
    i64 tid = uya_wasm_syscall(186, 0, 0, 0, 0, 0, 0);
    if (tid <= 0) {
        return -1;
    }
    i64 n = uya_wasm_syscall(1, 1, (i64)(unsigned long)(const void *)k_msg,
                             (i64)(sizeof(k_msg) - 1), 0, 0, 0);
    if (n != (i64)(sizeof(k_msg) - 1)) {
        return -2;
    }
    return 0;  /* 0 = 本模块已经跑完，宿主可标记完成 */
}
