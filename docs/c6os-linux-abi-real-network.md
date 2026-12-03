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

## Risks / watchpoints

- Real cert is not the public CA set; native uses TOFU, so the guest may need a
  TOFU store or `--tls-verify=tofu` in argv. A verification failure must not be
  hidden.
- The canonical runtime has an empty environment (`envc=0`); use argv flags
  (`--no-dsh-config`, `--no-save`, API flags) instead of relying on `HOME`.
- The real endpoint may be slow or rate-limited; one retry is allowed, but
  evidence must come from a real response body/model.
- Never let the API key appear in the trace, logs, shell history, or report.