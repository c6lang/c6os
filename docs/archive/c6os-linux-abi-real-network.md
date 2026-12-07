> **已归档（2026-12-07）**：本文件描述的是2026-12-03 的一次性真网络验收记录，现行文档是 [docs/c6os-linux-abi.md](../c6os-linux-abi.md)。

# c6os-linux-abi: real-network acceptance

Status: active, 2026-12-03. This is a new acceptance phase after the local-mock
coverage record (`docs/c6os-linux-abi-agent-coverage.md`).

## Goal

Prove that the canonical one-import wasm uya-agent (`linux.syscall` only) talks
to the **real** OpenAI-compatible HTTPS endpoint with the real credential,
through the c6os host network bridge — not a local mock and not a fake 200.

## Non-negotiables

- Never print, commit or copy the API key into a tracked file. Temporary argv
  headers live only in `/tmp`, mode 0600; artifacts are not committed.
- A failure is reported as a failure. No fabricated success, no fallback to a
  local mock, no silent `-ENOSYS`.
- The guest must remain the canonical one-import build; the kernel must be the
  current real-tree `build/wasm-core/c6os.wasm`.
- Real endpoint: `UYA_AGENT_BASE_URL` / `UYA_AGENT_MODEL` /
  `UYA_AGENT_API` / `UYA_AGENT_API_KEY` from the existing non-secret env
  (credential file `/home/winger/opencode.conf`).

## Decomposition

1. Build temp argv headers and two canonical wasm artifacts (`--probe`,
   `--chat "reply with exactly: pong"`) from the same pre-lifted IR.
2. Verify both artifacts have exactly one import `linux.syscall`.
3. Run canonical `--probe` with `C6_WASM_NET=1` and no mock: require HTTP 200,
   real leaf fingerprint, no `-ENOSYS` on the reached path.
4. Run canonical `--chat`: require exit 0 and a real completion, distinct from
   the mock body.
5. If TLS/cert/config/syscall gaps appear, fix only the real gap and re-run
   steps 3–4. Record the exact trace and do not commit secrets.
6. Update the coverage doc with the real-network result; commit only docs if
   code did not change.

## Result: real network passed

Artifacts (temporary `/tmp`, one import `linux.syscall`, not committed):

| artifact | bytes | sha256 |
| --- | ---: | --- |
| `/tmp/monitor-real-probe.wasm` | 35,497,048 | `4a0dbe792ff489bf30ae0c037eabcb9bbdd5904ae657c4534c7eb6f68e7e80d3` |
| `/tmp/monitor-real-chat.wasm` | 35,497,089 | `37e345eb244253a073b4c244ff506ce209c0473f634cba1444c1ecb329759d4c` |

Both were built from `/tmp/uya-agent-xsave.ll` with a 0600 argv header
containing the real base URL, model and credential. The header and artifacts
are outside the repository and are not committed.

Canonical probe, current real-tree kernel, `C6_WASM_NET=1`, no mock:

- `probe: POST https://160.202.238.28:7866/v1/chat/completions`
- `probe: HTTP status = 200`
- leaf sha256 `1e7c7edf606d6ebc3a1a91dd1a99c3c62b7d0602fd64ab23c07c986320f48c67`
- body model `deepseek-v4.1-flash-1017`, assistant `pong 🏓`
- guest exit 0, `net_calls=24`, one line forwarded
  `socket=1 connect=1 setsockopt=2 ...`; no `-ENOSYS`.

Canonical chat (same endpoint, real completion):

- stdout 37 B: `[task] reply with exactly: pong` then `pong`
- guest exit 0, `net_calls=25`, `kernel_calls=230`
- forwarded `socket=1 connect=1 setsockopt=2 ...`
- no `-ENOSYS` on the path; the only negative returns are non-fatal
  config-open probes (`open = -2`) and one speculative read (`-EFAULT`).

The native reference independently reached the same endpoint with HTTP 200,
the same leaf and a real `deepseek-v4.1-flash` completion.

## Risks / watchpoints

- Real cert is not the public CA set; native uses TOFU, so the guest may need a
  TOFU store or `--tls-verify=tofu` in argv. A verification failure must not be
  hidden.
- The canonical runtime has an empty environment (`envc=0`); use argv flags
  (`--no-dsh-config`, `--no-save`, API flags) instead of relying on `HOME`.
- The real endpoint may be slow or rate-limited; one retry is allowed, but
  evidence must come from a real response body/model.
- Never let the API key appear in the trace, logs, shell history, or report.