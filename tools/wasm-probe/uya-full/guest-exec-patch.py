#!/usr/bin/env python3
"""PROTOTYPE-ONLY post-processing of the generated full-agent C99 single TU.

The real uya-agent implements its `bash` tool in `sh_run_foreground()` with
`pipe2()` + `fork()` + `execve("/bin/bash", ...)`.  c6os has no process model
yet, so this patcher rewrites *only the body* of that one function to call an
explicit host bridge:

    env.uya_guest_exec(cmd, cwd, out, outcap, err, errcap)

The host side (tools/wasm-host/run-agent.mjs -> guest-exec-run.mjs) runs the
guest `/bin/sh -c cmd` in a separate node process.  This is deliberately NOT a
fork/exec implementation, it is not part of the default agent artifact, and it
must not be used to claim V4 clone/build support.

The function body is located by braces (comments, string and character
literals are skipped), never by a regex truncation, and the original signature
and every call site are kept byte-identical.

Usage:
    python3 guest-exec-patch.py [INPUT_C] [OUTPUT_C]

Defaults:
    INPUT_C  <repo>/build/wasm-probe/uya-full/agent.wasm.c
    OUTPUT_C <repo>/build/wasm-probe/uya-full/agent.guest-exec.c
"""

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
BUILD = REPO / "build" / "wasm-probe" / "uya-full"

DEF_PREFIX = "static __attribute__((used)) int32_t sh_run_foreground("

IMPORT_DECL = '''/* PROTOTYPE-ONLY host bridge added by guest-exec-patch.py.
 *
 * The generated agent normally does pipe2 + fork + execve("/bin/bash") for
 * its bash tool.  c6os has no process model yet, so the patched build calls
 * this host import instead: the host runs the guest /bin/sh in a separate
 * node process rooted at UYA_GUEST_EXEC_ROOT.  This is NOT a fork/clone
 * implementation and is not part of the default agent artifact. */
__attribute__((import_module("env"), import_name("uya_guest_exec")))
extern int32_t uya_guest_exec(const char *cmd, const char *cwd,
                              char *out, int32_t outcap,
                              char *err, int32_t errcap);

'''

NEW_BODY = '''\
    /* PROTOTYPE-ONLY replacement body (guest-exec-patch.py).
     *
     * Original body: pipe2() + fork() + execve("/bin/bash").  Keep the
     * signature and all call sites, but append the host bridge's stdout and
     * stderr to the caller's buffers and return the guest exit code.  On a
     * negative host rc (bridge unavailable / spawn failed) return -1, which
     * is the same failure path the unpatched function used. */
    static uint8_t ge_out[65536];
    static uint8_t ge_err[16384];
    (void)cfg;
    (void)timeout_ms;
    ge_out[0] = 0;
    ge_err[0] = 0;
    const int32_t ge_rc = uya_guest_exec((const char *)cmd_z,
                                         (const char *)workdir_z,
                                         (char *)ge_out,
                                         (int32_t)(sizeof(ge_out)),
                                         (char *)ge_err,
                                         (int32_t)(sizeof(ge_err)));
    size_t ge_n = 0;
    while ((ge_n < sizeof(ge_out)) && (ge_out[ge_n] != 0)) {
        ge_n = ge_n + 1;
    }
    if (ge_n > 0) {
        (void)foundation_bufx_buf_append(out_s, (const uint8_t *)ge_out, ge_n);
    }
    ge_n = 0;
    while ((ge_n < sizeof(ge_err)) && (ge_err[ge_n] != 0)) {
        ge_n = ge_n + 1;
    }
    if (ge_n > 0) {
        (void)foundation_bufx_buf_append(err_s, (const uint8_t *)ge_err, ge_n);
    }
    timed_out[0] = false;
    killed_by[0] = 0;
    aborted[0] = false;
    stopped_by[0] = 0;
    if (ge_rc < 0) {
        return -1;
    }
    return ge_rc;
'''


def find_matching_brace(text, open_idx):
    """Return the index of the '}' matching text[open_idx] == '{'.

    Skips // comments, /* */ comments, "strings" and 'chars' (with escapes).
    Raises on unterminated input instead of silently truncating.
    """
    depth = 0
    i = open_idx
    n = len(text)
    state = "code"
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if state == "code":
            if ch == "/" and nxt == "/":
                state = "line"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                state = "block"
                i += 2
                continue
            if ch == '"':
                state = "string"
                i += 1
                continue
            if ch == "'":
                state = "char"
                i += 1
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return i
            i += 1
        elif state == "line":
            if ch == "\n":
                state = "code"
            i += 1
        elif state == "block":
            if ch == "*" and nxt == "/":
                state = "code"
                i += 2
                continue
            i += 1
        else:  # string or char literal
            if ch == "\\":
                i += 2
                continue
            if (state == "string" and ch == '"') or (state == "char" and ch == "'"):
                state = "code"
            i += 1
    raise SystemExit(
        "guest-exec-patch: unterminated %s literal/comment while matching the "
        "sh_run_foreground body" % state
    )


def locate_definition(text):
    """Find the one definition (not the prototype) of sh_run_foreground."""
    matches = []
    start = 0
    while True:
        at = text.find(DEF_PREFIX, start)
        if at < 0:
            break
        # The definition is the occurrence whose line ends with ") {".
        line_end = text.find("\n", at)
        if line_end < 0:
            line_end = len(text)
        line = text[at:line_end].rstrip()
        if line.endswith(") {") and ";" not in line[-4:]:
            matches.append(at)
        start = at + 1
    if len(matches) != 1:
        raise SystemExit(
            "guest-exec-patch: expected exactly one sh_run_foreground "
            "definition, found %d" % len(matches)
        )
    at = matches[0]
    open_idx = text.index("{", at)
    return at, open_idx


def main(argv):
    if len(argv) > 3:
        raise SystemExit("usage: guest-exec-patch.py [INPUT_C] [OUTPUT_C]")
    src = Path(argv[1]) if len(argv) > 1 else BUILD / "agent.wasm.c"
    dst = Path(argv[2]) if len(argv) > 2 else BUILD / "agent.guest-exec.c"
    if not src.is_file():
        raise SystemExit("guest-exec-patch: input C not found: %s" % src)

    text = src.read_text(encoding="utf-8", errors="surrogateescape")
    if 'import_name("uya_guest_exec")' in text:
        raise SystemExit(
            "guest-exec-patch: %s is already patched (it declares "
            "uya_guest_exec); pass the pristine agent.wasm.c" % src
        )

    def_at, open_idx = locate_definition(text)
    close_idx = find_matching_brace(text, open_idx)
    if close_idx <= open_idx:
        raise SystemExit("guest-exec-patch: bad brace span")

    # Insert the import declaration at the start of the definition's line.
    line_start = text.rfind("\n", 0, def_at) + 1
    patched = (
        text[:line_start]
        + IMPORT_DECL
        + text[line_start:open_idx + 1]
        + NEW_BODY
        + text[close_idx:]
    )

    # The replacement must be present exactly once and the original fork
    # machinery inside this function must be gone.
    body = text[open_idx + 1:close_idx]
    if "sys_fork()" not in body or "sys_execve(" not in body:
        raise SystemExit(
            "guest-exec-patch: found sh_run_foreground but its body no longer "
            "matches the expected pipe2/fork/execve shape; refusing to patch"
        )

    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(patched, encoding="utf-8", errors="surrogateescape")
    print(
        "guest-exec-patch: %s -> %s (function body lines %d..%d replaced, "
        "%d -> %d bytes)"
        % (
            src,
            dst,
            text.count("\n", 0, open_idx) + 1,
            text.count("\n", 0, close_idx) + 1,
            len(text.encode("utf-8", errors="surrogateescape")),
            len(patched.encode("utf-8", errors="surrogateescape")),
        )
    )


if __name__ == "__main__":
    main(sys.argv)
