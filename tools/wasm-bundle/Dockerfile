# Node host + wasm payloads for the c6os wasm tty bundle.
#
# Build from the repository root (the build/ directory may be a symlink in a
# worktree checkout; use tools/wasm-bundle/docker-build.sh in that case):
#   docker build -f tools/wasm-bundle/Dockerfile -t c6os-wasm-tty .
#
# Run with the API configuration injected at runtime; the image itself contains
# no keys:
#   docker run --rm -it --env-file ~/opencode-suppurt.conf c6os-wasm-tty
FROM alpine:3.22

# nodejs provides the WASI host, worker_threads and SharedArrayBuffer support.
RUN apk add --no-cache nodejs

ENV TERM=xterm-256color
WORKDIR /opt/c6os
COPY build/wasm-tty /opt/c6os
ENTRYPOINT ["./bin/run-tui.sh"]