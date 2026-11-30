#!/usr/bin/env python3
"""T1 acceptance: the real uya-agent.wasm TUI in a real PTY.

The caller sources the API config (e.g. `set -a; . ~/opencode-suppurt.conf;
set +a`); this script only reads it from the environment and never prints any
key value (all screen excerpts go through `redact()`).

What it does:
  1. pty.openpty(), window 120x36, spawn
     `node tools/wasm-host/run-agent.mjs --tui` with the pty as stdin/stdout/stderr.
  2. Wait for the first TUI frame (a `Chat` / `hy4-flash-free` / `workspace`
     marker in the ANSI-stripped stream).
  3. Type `hi` + Enter, then look only at the output produced *after* the
     keystroke for real model prose (How can I help / 你好, ...).  The input
     placeholder itself contains the words `hello.uya` / `Hello, uya!`, so a
     bare "Hello" must not count.
  4. Clean up the child + pty.

Outcomes:
  TTY-OK                       reply rendered -> exit 0
  SKIP: no egress (...)        request never reached the model -> exit 0
  anything else                real failure -> exit 1

Env:
  NODE                 node binary (default: node)
  TTY_FRAME_TIMEOUT_MS first-frame budget (default 240000)
  TTY_REPLY_TIMEOUT_MS reply budget after typing hi (default 240000)
  TTY_COLS / TTY_ROWS  pty window (default 120x36)
"""
import codecs
import fcntl
import os
import pty
import re
import select
import subprocess
import sys
import termios
import time
import struct

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))
RUNNER = os.path.join(REPO_ROOT, 'tools', 'wasm-host', 'run-agent.mjs')
NODE = os.environ.get('NODE') or 'node'
COLS = int(os.environ.get('TTY_COLS') or 120)
ROWS = int(os.environ.get('TTY_ROWS') or 36)
FRAME_TIMEOUT = max(1.0, float(os.environ.get('TTY_FRAME_TIMEOUT_MS') or 240000) / 1000.0)
REPLY_TIMEOUT = max(1.0, float(os.environ.get('TTY_REPLY_TIMEOUT_MS') or 240000) / 1000.0)
TAIL_CHARS = 2000000

ANSI_RE = re.compile(
    r'\x1b\][^\x07]*(?:\x07|\x1b\\)|'      # OSC ... BEL / ST
    r'\x1b\[[0-9;?]*[ -/]*[@-~]|'           # CSI
    r'\x1b[PX^_].*?\x1b\\|'                 # DCS/SOS/PM/APC ... ST
    r'\x1b[@-Z\\-_]'                        # two-byte escapes
)
CONTROL_RE = re.compile(r'[\x00-\x08\x0a-\x1f\x7f]')
WS_RE = re.compile(r'\s+')
FRAME_RE = re.compile(r'Chat|hy4-flash-free|workspace|Ask anything|Full access')
# Reply markers that never occur in the TUI chrome.  The input placeholder is
#   Ask anything... "把 hello.uya 的问候语改成 Hello, uya!"
# so bare "Hello" is deliberately not accepted; "Hello! How can I help" is.
REPLY_RE = re.compile(
    r'How\s+can\s+I\s+help|How\s+may\s+I\s+help|'
    r'Hello[!,.]?\s+(?:there|I[\'’]?m|I\s+am|How\s+can)|'
    r'你好|您好|'
    r'I[\'’]?m\s+(?:here|ready)\s+to\s+help|'
    r'What\s+can\s+I\s+(?:help|do)',
    re.IGNORECASE)
# The strongest signal is structural: the TUI paints the assistant turn as a
# `◆ 助手 <prose>` bubble.  Chrome and the input placeholder never follow that
# marker, so any prose here is a genuine model reply (whatever its wording).
ASSISTANT_RE = re.compile(
    r'[◆◇]\s*助手\s*(.{1,400}?)'
    r'(?=思考中|待发|tok/s|tokens/s|esc 中断|▎|◆|█|轮 ·|$)')
SPINNER_RE = re.compile(r'[\u2800-\u28ff]')
PENDING_RE = re.compile(r'待发|思考中|thinking|tok/s|tokens/s', re.IGNORECASE)
FAILURE_RE = re.compile(
    r'ENOSYS|EAI_AGAIN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|connect failed|'
    r'TLS handshake|DNS failed|no egress|无法解析|连接失败|HcDnsFailed|'
    r'HcConnectFailed|NetworkUnreachable|handshake failed|证书', re.IGNORECASE)
SECRET_NAME_RE = re.compile(r'KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH', re.IGNORECASE)


def find_frame(text):
    m = FRAME_RE.search(text)
    return (m.group(0), None) if m else None


def find_reply(text):
    """Return (evidence, prose) for a real assistant reply, or None.

    Prefers the assistant bubble (independent of the model's phrasing) and
    falls back to the known greeting phrases.  Scans a bounded suffix only:
    the reply arrives early, while the TUI keeps repainting afterwards.
    """
    text = text[-300000:]
    best = None
    for m in ASSISTANT_RE.finditer(text):
        body = m.group(1).strip()
        plain = re.sub(r'\W+', '', SPINNER_RE.sub('', body))
        if len(plain) < 4:
            continue
        if best is None or len(body) > len(best[1]):
            best = (m.group(0), body)
    if best is not None:
        return best
    m = REPLY_RE.search(text)
    return (m.group(0), None) if m else None

SECRETS = []
for _name, _value in os.environ.items():
    if SECRET_NAME_RE.search(_name) and _value and len(_value) >= 8:
        SECRETS.append(_value)


def redact(text):
    s = str(text)
    for sec in SECRETS:
        s = s.replace(sec, '<redacted>')
    s = re.sub(r'\bsk-[A-Za-z0-9._-]{8,}', '<redacted-key>', s)
    s = re.sub(r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b',
               '<redacted-session>', s, flags=re.IGNORECASE)
    return s


def log(msg):
    print('[tty] ' + redact(msg), flush=True)


def skip(msg):
    print('SKIP: no egress (' + redact(msg) + ')', flush=True)


def norm_stream(raw):
    """ANSI-stripped, whitespace-collapsed view of the last TAIL_CHARS chars."""
    text = ANSI_RE.sub('', raw[-TAIL_CHARS:])
    text = CONTROL_RE.sub(' ', text)
    return WS_RE.sub(' ', text)


def tail_lines(raw, count=14):
    text = ANSI_RE.sub('', raw[-TAIL_CHARS:])
    text = CONTROL_RE.sub(' ', text)
    lines = [ln.strip() for ln in re.split(r'[\r\n]+', text)]
    return [ln for ln in lines if ln][-count:]


class PtyRun:
    def __init__(self):
        self.proc = None
        self.master = None
        self.raw_parts = []
        self.raw_len = 0
        self.base_offset = 0
        self.decoder = codecs.getincrementaldecoder('utf-8')('replace')
        self.eof = False

    def start(self):
        master, slave = pty.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0))
            env = os.environ.copy()
            env.setdefault('TERM', 'xterm-256color')
            self.proc = subprocess.Popen(
                [NODE, RUNNER, '--tui'],
                cwd=REPO_ROOT, env=env,
                stdin=slave, stdout=slave, stderr=slave,
                close_fds=True, start_new_session=True)
        finally:
            os.close(slave)
        self.master = master
        os.set_blocking(master, False)

    def pump(self, timeout):
        """Read whatever is available within `timeout` seconds. True if bytes came."""
        if self.eof or self.master is None:
            return False
        try:
            ready, _, _ = select.select([self.master], [], [], timeout)
        except InterruptedError:
            return False
        if not ready:
            return False
        try:
            data = os.read(self.master, 65536)
        except OSError:
            self.eof = True
            return False
        if not data:
            self.eof = True
            return False
        text = self.decoder.decode(data)
        if text:
            self.raw_parts.append(text)
            self.raw_len += len(text)
            if self.raw_len > TAIL_CHARS * 2:
                joined = ''.join(self.raw_parts)
                dropped = len(joined) - TAIL_CHARS
                self.base_offset += dropped
                self.raw_parts = [joined[dropped:]]
                self.raw_len = len(self.raw_parts[0])
        return True

    def raw(self):
        return ''.join(self.raw_parts)

    def raw_since(self, abs_off):
        """Raw stream from an absolute character offset (None = everything)."""
        if abs_off is None:
            return self.raw()
        local = max(0, abs_off - self.base_offset)
        return self.raw()[local:]

    def write(self, data):
        try:
            os.write(self.master, data)
            return True
        except OSError:
            return False

    def drain(self, seconds):
        deadline = time.time() + seconds
        while time.time() < deadline:
            if not self.pump(min(0.2, max(0.0, deadline - time.time()))):
                if self.eof:
                    break

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.write(b'\x03\x03')  # ctrl-c twice: the TUI quits on the second
            deadline = time.time() + 5
            while time.time() < deadline and self.proc.poll() is None:
                self.pump(0.1)
            if self.proc.poll() is None:
                try: self.proc.terminate()
                except OSError: pass
                deadline = time.time() + 5
                while time.time() < deadline and self.proc.poll() is None:
                    self.pump(0.1)
            if self.proc.poll() is None:
                try: self.proc.kill()
                except OSError: pass
                try: self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired: pass
        if self.master is not None:
            try: os.close(self.master)
            except OSError: pass
            self.master = None


def wait_for(run, detect, timeout, label, since=None, want_frame=False):
    """Pump the pty until `detect` returns evidence for the (post-`since`) stream."""
    deadline = time.time() + timeout
    last_status = ''
    while time.time() < deadline:
        if run.pump(0.25):
            text = norm_stream(run.raw_since(since))
            found = detect(text)
            if found:
                return found
            if not want_frame:
                st = PENDING_RE.search(text[-4000:])
                if st and st.group(0) != last_status:
                    last_status = st.group(0)
                    log(label + ': live status ' + repr(last_status))
            else:
                # A runner-level hard failure is more useful than the timeout.
                if 'FAIL: wasm uya-agent' in text:
                    return None
        if not run.alive() and run.eof:
            break
    return detect(norm_stream(run.raw_since(since)))


def main():
    missing = [k for k in ('UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY')
               if not os.environ.get(k)]
    if missing:
        skip('config incomplete: missing ' + ','.join(missing))
        return 0

    if not os.path.exists(RUNNER):
        print('FAIL: runner missing: ' + RUNNER, flush=True)
        return 1

    run = PtyRun()
    started = time.time()
    try:
        run.start()
        log('node pid=' + str(run.proc.pid) + ' pty ' + str(COLS) + 'x' + str(ROWS) +
            ' runner=' + os.path.relpath(RUNNER, REPO_ROOT))

        marker = wait_for(run, find_frame, FRAME_TIMEOUT, 'frame', want_frame=True)
        if marker is None:
            raw = run.raw()
            text = norm_stream(raw)
            if re.search(r'SKIP: no egress', text):
                skip('runner reported config/DNS failure')
                return 0
            fm = FAILURE_RE.search(text)
            if fm:
                skip(text[fm.start():fm.start() + 200])
                return 0
            print('FAIL: no TUI frame within ' + str(int(FRAME_TIMEOUT)) + ' s', flush=True)
            for line in tail_lines(raw):
                log('| ' + line[:200])
            return 1
        log('TUI frame captured after %.1f s (marker %r)' %
            (time.time() - started, marker[0]))

        # Everything read from here on is evidence for the *new* request; a
        # pre-send frame can contain replayed chrome and the placeholder.
        send_abs = run.raw_len
        if not run.write(b'hi\r'):
            print('FAIL: could not write to the pty', flush=True)
            return 1
        log('typed hi<Enter>; waiting for the model reply')

        match = wait_for(run, find_reply, REPLY_TIMEOUT, 'reply', since=send_abs)
        if match is None:
            # Give the TUI a brief moment to paint a failure message.
            run.drain(1.0)
            text = norm_stream(run.raw_since(send_abs))
            fm = FAILURE_RE.search(text)
            if fm:
                log('screen shows a network failure: ' + text[fm.start():fm.start() + 200])
                skip('agent could not reach the API')
                return 0
            all_text = norm_stream(run.raw_since(send_abs))
            pending = PENDING_RE.search(all_text[-6000:])
            state = ('stuck in ' + repr(pending.group(0))) if pending else \
                'no reply marker after ' + str(int(REPLY_TIMEOUT)) + ' s'
            print('FAIL: no real reply after typing hi<Enter> (%s)' % state, flush=True)
            log('screen after send (ANSI-stripped, last 1600 chars): ' + repr(text[-1600:]))
            return 1

        text = norm_stream(run.raw_since(send_abs))
        evidence, body = match
        elapsed = time.time() - started
        log('reply evidence after %.1f s: %r' % (elapsed, evidence[:160]))
        if body:
            log('assistant prose: ' + repr(redact(body[:300])))
        else:
            i = text.lower().find(evidence.lower())
            log('reply context: ' + repr(redact(text[max(0, i - 80):i + 200])))
        for line in tail_lines(run.raw_since(send_abs), 6):
            log('| ' + line[:200])
        print('TTY-OK', flush=True)
        return 0
    finally:
        run.stop()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)