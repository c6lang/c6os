# wasm-alpine-pages browser spike (feasibility)

Proves that the core `runWasm()` of `tools/wasm-linux/linux-host.mjs` can be
bundled by esbuild into a browser **Worker** bundle and run the existing
`build/wasm-linux/hello.wasm` against an in-memory VFS under headless Chromium,
producing real guest stdout. TTY/input are out of scope for this spike.

Nothing outside this directory is modified; the only build output is
`build/wasm-alpine-pages/spike/`. The browser dependencies are installed under
`/tmp/alpine-spike-deps` (never in the repository).

## Run

```sh
node tools/wasm-alpine-pages/spike/build-spike.mjs
node tools/wasm-alpine-pages/spike/check-spike.mjs
```

`build-spike.mjs` installs the `/tmp` deps on demand, bundles
`entry-worker.mjs` -> `build/wasm-alpine-pages/spike/spike-worker.bundle.js`
and writes `spike-build.json` (bundle/hello.wasm sizes + sha256).
`check-spike.mjs` serves `spike.html`, the bundle and `hello.wasm` from
127.0.0.1, drives `/usr/bin/chromium --headless=new` over CDP, and waits for the
Worker to report `SPIKE-OK`. It ends with `PASS: wasm-linux hello in browser`,
or prints the page console / Worker error and exits 1.

Environment overrides: `CHROMIUM=/path/to/chromium`, `SPIKE_TIMEOUT_MS=60000`,
`SPIKE_DEPS_DIR=/tmp/alpine-spike-deps`.

## How the Node host is adapted (without touching it)

| Node API | Browser replacement |
| --- | --- |
| `node:fs` | `fs-shim.mjs`: memfs volume + real fds 0/1/2 (stdin EOF, stdout/stderr captured, no fabricated bytes) |
| `node:path` | `path-browserify` |
| `node:crypto` | `crypto-shim.mjs`: `randomBytes` via Web Crypto |
| `node:child_process` | `child-process-shim.mjs`: honest `status:127` error (hostExec is disabled) |
| `node:url` | `url-shim.mjs`: `pathToFileURL` + `URL` |
| `node:buffer` / `node:events` / `node:stream` | `node-buffer-shim.mjs`, `events-shim.mjs`, `stream-shim.mjs`: transitive memfs builtins |
| free `process` | `process-shim.mjs` via esbuild `--inject` |
| free `Buffer` | `buffer` npm polyfill via esbuild `--inject` |

The Worker fetches `/hello.wasm`, writes it to `/root/hello.wasm` in memfs, and
calls `runWasm('/root/hello.wasm', { root: '/root', cwd: '/', ... })`. Guest
`write(1, ...)` bytes are captured by the fs shim exactly as the host emitted
them; the page only displays what the Worker received.
