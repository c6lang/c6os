> **已归档（2026-12-07）**：本文件描述的是x64lang 网络与体积优化的 40 行执行计划，现行文档是 [docs/x64lang-build-speed.md](../x64lang-build-speed.md)。

# x64lang 网络与体积优化执行计划

## 目标

让静态 x86_64 `uya-agent` 经 x64lang DBT 提升后的 wasm 版本具备真实 TCP 客户端网络能力（至少 `socket/connect/sendto/recvfrom/getsockopt`），能在本地 mock HTTP 与真实 LLM API 路径上工作；同时把已验证的 `-Oz` 体积收益落到默认 wasm 构建，并继续验证状态本地化/SSA 结构优化的收益。

## 分解

1. **体积基线（sub-168）**：`scripts/build-wasm.sh` wasm 链接默认改为 `-Oz`（保留 `X64_WASM_OPT` 覆盖），跑 `PASS: x64lang M4` 528 ok/1 skip，重建 `uya-agent` 并核验 `--help`/`--version` 字节一致。
2. **状态本地化（sub-167）**：在隔离树 `/tmp/x64lang-state` 做每函数 `%st.local = alloca %x64.state` + 调用点 spill/reload + 返回 copy，量化 wasm/`.ll` 体积与 gate；不直接改真实树。
3. **x64lang legacy 网络（sub-169）**：在隔离树 `/tmp/x64lang-net` 用 `X64_ENABLE_NET` 编译门新增 `__x64_host_net_*` 与 x86_64 socket 号；Node 宿主复用 `tools/wasm-host/imports.mjs` 的同步网络 worker；本地 TCP echo fixture + 真实 agent 对 mock OpenAI HTTP 服务验证。
4. **c6os 规范入口网络（sub-170）**：`abi/wasm-linux/wasm_linux_abi.c6` 增加 41/42/44/45/55 到 legacy `wasm_syscall` 的映射（44→46 sendto、45→47 recvfrom），明确拒绝 46/47/48/49/50/51/52/53/54；扩展 `check-linux-syscall.mjs` 的 socket 映射/负例测试。

## 验收标准

- 默认构建无新增未解析 import；`flock /tmp/x64lang-verify.lock ./tests/run.sh` 保持 `PASS: x64lang M4`，`528 ok, 1 skip`。
- `X64_ENABLE_NET=1` 构建的 guest：本地 TCP echo 退出码 0 且回显字节完全一致；真实 `uya-agent --probe` 对本地 mock HTTP 服务产生请求且无 `socket`/`ENOSYS` 失败。
- c6os：41/42/44/45/55 返回 legacy socket 真实结果而非 `-ENOSYS`；46/47/48/49/50/51/52/53/54 仍 `-ENOSYS`；`make check-wasm-linux-abi` 与 `check-probe.mjs` 通过。
- `-Oz` 产物约 35.5 MB、gzip 约 8.0 MB，help/version 与 native 字节一致（现有 sub-166 证据）。
- 任何未实现 syscall 明确返回 `-ENOSYS`，不得假成功、不得静默跳过、不得加解释器回退。

## 当前进展

- `-Oz` 默认已落地并验证：`/tmp/uya-agent-oz-final.wasm` 35,496,086 B（gzip 8,042,637 B），`--help` stderr 12,611 B / `--version` 16 B 与 native 均逐字节一致；x64lang gate `528 ok, 1 skip`，提交 `386298e`。
- c6os-linux-abi 规范入口 socket 映射已提交 `5da8533`：41/42/44/45/55 走 legacy socket 实现，44→legacy 46、45→legacy 47，其余 socket 号保持 `-ENOSYS`。
- c6os 真实 Node TCP 宿主已提交 `6240341`：`C6_WASM_NET=1` 下 local echo 通过（`pingpong` 字节精确），gate 关闭仍 `-ENOSYS`。
- 状态本地化实验（sub-167）：pass 已生成（7,846/7,885 个函数转换、1,747,334 个 GEP 重写、74,931 次 full spill），但 IR 从 393 MB 膨胀到 458,892,855 B；clang wasm build 6034 s / 19 GB RSS 仍未完成，当前判定**不可合入**，已停止重试。
- x64lang legacy 网络已合入真实树并提交 `d99c577`：默认 gate `528 ok, 1 skip`，`net_echo` 与 `agent_probe`（本地 mock OpenAI，HTTP 200）均通过。
- 真实外部 HTTPS 诊断（sub-173）已确认：wasm guest 经 `x64lang` 的 socket + `makeImports` 网络宿主和 CONNECT 代理完成 TLS ClientHello/证书/Finished 全握手，向 `https://opencode.ai/...` 发出 POST 并收到 HTTP 400 `MissingSessionID`（服务端要求会话头，native 同样返回 400）；说明 DBT 网络/TLS 路径可工作，剩余是服务端 API 会话头/配置层，不是 socket 或提升错误。另观测到 one-shot 长回复请求会返回 `error: out of memory (request)`，属 x64 guest 堆/请求缓冲限制，待单独诊断。
- Alpine Docker bundle（sub-174）已构建并独立验证：镜像 `x64lang-uya-agent-net:test`，ID `sha256:9bf0751cbb6f1728d07dec6d9a50a0f0f1efaed2d9eeff14b3c483a1b8c796f6`，`docker image inspect` size 37,217,127 B（`docker images` 150 MB 口径）；容器内 `--version` 16 B sha256 `649e...`、`--help` stderr 12,611 B sha256 `6d75...`、mock OpenAI probe HTTP 200、`imports: 17 / net imports: 8`，`PASS: smoke`。bundle 目录为 `/tmp/x64agent-net-docker`（Dockerfile、app/uya-agent.wasm 35,497,167 B、host mjs、run-agent.sh、smoke.sh），未改动旧 `tools/wasm-bundle`。
- 真实外部 `--probe` 走代理到 `https://opencode.ai/zen/go/v1/chat/completions`：TLS 握手（ClientHello → Certificate → ServerKeyExchange → Finished）全部完成，HTTP 400 `MissingSessionID`；native 同样 400，所以不是 DBT/网络问题。one-shot `reply OK only` 返回 `error: out of memory (request)`，属 guest 堆/请求缓冲限制，后续单独诊断。
- 待完成：仅文档/交付说明收尾。

## 风险

- x64 runtime 现有宿主适配器只提供 10 个 `__x64_host_*` import；网络 import 必须用 `X64_ENABLE_NET` 隔离，否则默认测试宿主无法实例化。
- Node 网络 worker 是同步 RPC；必须保持 `Atomics.wait` 模型，不能在 wasm 主线程直接使用异步 socket。
- 真实 agent 还可能依赖 `openat/fstat/poll/ioctl` 等非网络 syscall；sub-169 需报告首个缺失号，不伪造成功。
- c6os canonical 44/45 与 legacy 44/45 号义不同，必须显式映射，不能落入 `lx_forward_nr` 的同号转发。
- 状态本地化 pass 可能改变 IR 合法性；必须 `opt -passes=verify` 并要求 gate/字节对齐同时成立才可合入。
