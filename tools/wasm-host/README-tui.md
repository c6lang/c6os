# wasm uya-agent TUI runner (T1)

`tools/wasm-host/run-agent.mjs` runs the real 17 MB `uya-agent.wasm` on
`c6os.wasm` in Node.  Two modes:

```sh
# headless one-shot probe (unchanged): `uya-agent hi`
node tools/wasm-host/run-agent.mjs

# interactive TUI in a real terminal: `uya-agent --tui`
node tools/wasm-host/run-agent.mjs --tui
```

Arguments: `--tui` / `-t` select the TUI; the first two positional arguments
stay `[c6os.wasm] [agent.wasm]`; everything after `--` is appended to the agent
argv.

## Terminal plumbing

The agent was produced by the Windows funnel, so it does not read stdin through
Linux `read(0)`; it uses the `uya_win_*` host imports.  In TUI mode they are
implemented as follows:

| import | behaviour |
| --- | --- |
| `uya_win_prepare` | `process.stdin.setRawMode(true)`; returns 1 only when stdin+stdout are ttys, 0 otherwise. |
| `uya_win_restore` | flushes console output, stops the input worker, restores cooked mode. |
| `uya_win_is_console` | 1 when stdin+stdout are ttys (the guest probes this *before* prepare). |
| `uya_win_read` | copies keyboard bytes from a SharedArrayBuffer ring into agent memory; >0 bytes, 0 EOF, -1 timeout. Waits with `Atomics.wait`, so `timeout_ms` is real. |
| `uya_win_size` | writes `int32 cols @0`, `int32 rows @4` from `process.stdout.columns/rows` (default 80x24), bounds-checked. |
| `uya_win_timer_period` | 16 ms. |
| `uya_win_clip_*` | 0 (no clipboard). |

`tools/wasm-host/tty-input.mjs` is the only reader of fd 0: a worker thread
does `fs.readSync(0)` into the ring and wakes the main thread with
`Atomics.notify`.  The main thread is inside the synchronous wasm guest, so it
cannot read the terminal itself.

Console writes (fd 1/2) are batched and written straight to
`process.stdout`/`process.stderr` with ANSI intact; every console import
flushes first, so a rendered frame appears before the guest blocks for keys.

The agent mutes TLS handshake noise around each request by duplicating fd 2 and
opening its Windows null device; the syscall bridge aliases `NUL` to
`/dev/null`, so `[HS] ...` logs are discarded instead of being painted over the
TUI frame.

Not a tty (pipes, CI without a pty)?  `--tui` fails explicitly instead of
silently falling back to the non-interactive path.

`--tui` uses `UYA_AGENT_TUI=1` and does *not* force `NO_COLOR`; the headless
mode keeps its old defaults (`UYA_AGENT_TUI=0`, `NO_COLOR=1`).

## Acceptance

```sh
set -a; . ~/opencode-suppurt.conf; set +a
python3 tools/wasm-host/check-tui-tty.py
```

The script spawns the runner in a 120x36 pty, waits for the first TUI frame,
types `hi` + Enter, and prints `TTY-OK` when real model prose shows up.  The
primary signal is structural: a `◆ 助手 <prose>` assistant bubble in the output
produced *after* the keystroke, so any wording is accepted; a short list of
greeting phrases (`How can I help`, `你好`, ...) is the fallback.  The input
placeholder (`... hello.uya ... Hello, uya!`) is deliberately excluded, so a
pre-send frame can never produce a false pass.  If the request cannot reach the
API it prints `SKIP: no egress (...)` and exits 0; anything else is a failure
(exit 1).  It reads the API config from the environment only and redacts key
values from everything it prints.

`TTY_FRAME_TIMEOUT_MS` / `TTY_REPLY_TIMEOUT_MS` override the 240 s budgets.