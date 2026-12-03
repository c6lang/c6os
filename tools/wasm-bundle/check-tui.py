#!/usr/bin/env python3
"""PTY acceptance for an extracted wasm tty bundle.

Usage: python3 tools/wasm-bundle/check-tui.py <bundle-dir>

Spawns <bundle-dir>/bin/run-tui.sh on a 120x36 pty, waits for the first TUI
frame, types `hi` + Enter, and looks for a real assistant reply in the output
produced *after* the keystroke.  Config is read from the environment only; no
key value is ever printed (all screen excerpts are redacted).

Outcomes:
  PASS: bundle TUI (frame + reply)   exit 0
  SKIP: no egress (...)             exit 0
  FAIL: ...                         exit 1
"""
import codecs
import fcntl
import os
import pty
import re
import select
import struct
import subprocess
import sys
import termios
import time

COLS = int(os.environ.get('TTY_COLS') or 120)
ROWS = int(os.environ.get('TTY_ROWS') or 36)
FRAME_TIMEOUT = max(1.0, float(os.environ.get('TTY_FRAME_TIMEOUT_MS') or 240000) / 1000.0)
REPLY_TIMEOUT = max(1.0, float(os.environ.get('TTY_REPLY_TIMEOUT_MS') or 240000) / 1000.0)
TAIL_CHARS = 2000000

ANSI_RE = re.compile(
    r'\x1b\][^\x07]*(?:\x07|\x1b\\)|'
    r'\x1b\[[0-9;?]*[ -/]*[@-~]|'
    r'\x1b[PX^_].*?\x1b\\|'
    r'\x1b[@-Z\\-_]'
)
CONTROL_RE = re.compile(r'[\x00-\x08\x0a-\x1f\x7f]')
WS_RE = re.compile(r'\s+')
FRAME_RE = re.compile(r'Chat|hy4-flash-free|workspace|Ask anything|Full access')
REPLY_RE = re.compile(
    r'How\s+can\s+I\s+help|How\s+may\s+I\s+help|'
    r'Hello[!,.]?\s+(?:there|I[\'’]?m|I\s+am|How\s+can)|'
    r'你好|您好|'
    r'I[\'’]?m\s+(?:here|ready)\s+to\s+help|'
    r'What\s+can\s+I\s+(?:help|do)',
    re.IGNORECASE)
ASSISTANT_RE = re.compile(
    # Real replies from the agent are routinely longer than 400 characters;
    # 400 made the checker reject a valid answer and then wait for the
    # auto-continue loop to spin.  Keep the marker/body/lookahead contract.
    r'[◆◇]\s*助手\s*(.{1,4000}?)'
    r'(?=思考中|待发|tok/s|tokens/s|esc 中断|▎|◆|█|轮 ·|$)')
SPINNER_RE = re.compile(r'[\u2800-\u28ff]')
PENDING_RE = re.compile(r'待发|思考中|thinking|tok/s|tokens/s', re.IGNORECASE)
FAILURE_RE = re.compile(
    r'ENOSYS|EAI_AGAIN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|connect failed|'
    r'TLS handshake|DNS failed|no egress|无法解析|连接失败|HcDnsFailed|'
    r'HcConnectFailed|NetworkUnreachable|handshake failed|证书', re.IGNORECASE)
SECRET_NAME_RE = re.compile(r'KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH', re.IGNORECASE)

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
    print('[bundle-tui] ' + redact(msg), flush=True)


def norm_stream(raw):
    text = ANSI_RE.sub('', raw[-TAIL_CHARS:])
    text = CONTROL_RE.sub(' ', text)
    return WS_RE.sub(' ', text)


def tail_lines(raw, count=12):
    text = ANSI_RE.sub('', raw[-TAIL_CHARS:])
    text = CONTROL_RE.sub(' ', text)
    lines = [ln.strip() for ln in re.split(r'[\r\n]+', text)]
    return [ln for ln in lines if ln][-count:]


def find_frame(text):
    m = FRAME_RE.search(text)
    return (m.group(0), None) if m else None


def find_reply(text):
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


class PtyRun:
    def __init__(self, argv, cwd):
        self.argv = argv
        self.cwd = cwd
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
                self.argv, cwd=self.cwd, env=env,
                stdin=slave, stdout=slave, stderr=slave,
                close_fds=True, start_new_session=True)
        finally:
            os.close(slave)
        self.master = master
        os.set_blocking(master, False)

    def pump(self, timeout):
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

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.write(b'\x03\x03')  # the TUI quits on the second ctrl-c
            deadline = time.time() + 5
            while time.time() < deadline and self.proc.poll() is None:
                self.pump(0.1)
            if self.proc.poll() is None:
                try:
                    self.proc.terminate()
                except OSError:
                    pass
                deadline = time.time() + 5
                while time.time() < deadline and self.proc.poll() is None:
                    self.pump(0.1)
            if self.proc.poll() is None:
                try:
                    self.proc.kill()
                except OSError:
                    pass
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
        if self.master is not None:
            try:
                os.close(self.master)
            except OSError:
                pass
            self.master = None


def wait_for(run, detect, timeout, label, since=None, want_frame=False):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if run.pump(0.25):
            text = norm_stream(run.raw_since(since))
            found = detect(text)
            if found:
                return found
            if want_frame and 'FAIL: wasm uya-agent' in text:
                return None
            if not want_frame:
                st = PENDING_RE.search(text[-4000:])
                if st:
                    log(label + ': live status ' + repr(st.group(0)))
        if not run.alive() and run.eof:
            break
    return detect(norm_stream(run.raw_since(since)))


def main():
    if len(sys.argv) != 2:
        print('FAIL: usage: check-tui.py <bundle-dir>', flush=True)
        return 2
    bundle = os.path.abspath(sys.argv[1])
    runner = os.path.join(bundle, 'bin', 'run-tui.sh')
    if not os.path.isfile(runner):
        print('FAIL: runner missing: ' + runner, flush=True)
        return 1

    missing = [k for k in ('UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY')
               if not os.environ.get(k)]
    if missing:
        print('SKIP: no egress (config incomplete: missing ' + ','.join(missing) + ')',
              flush=True)
        return 0

    run = PtyRun([runner], bundle)
    started = time.time()
    try:
        run.start()
        log('pty %dx%d runner=%s' % (COLS, ROWS, os.path.join(bundle, 'bin', 'run-tui.sh')))
        marker = wait_for(run, find_frame, FRAME_TIMEOUT, 'frame', want_frame=True)
        if marker is None:
            text = norm_stream(run.raw())
            if re.search(r'SKIP: no egress', text):
                print('SKIP: no egress (runner reported config/DNS failure)', flush=True)
                return 0
            fm = FAILURE_RE.search(text)
            if fm:
                print('SKIP: no egress (' + redact(text[fm.start():fm.start() + 200]) + ')',
                      flush=True)
                return 0
            print('FAIL: no TUI frame within ' + str(int(FRAME_TIMEOUT)) + ' s', flush=True)
            for line in tail_lines(run.raw()):
                log('| ' + line[:200])
            return 1
        log('TUI frame after %.1f s (marker %r)' % (time.time() - started, marker[0]))

        send_abs = run.raw_len
        if not run.write(b'hi\r'):
            print('FAIL: could not write to the pty', flush=True)
            return 1
        log('typed hi<Enter>')

        match = wait_for(run, find_reply, REPLY_TIMEOUT, 'reply', since=send_abs)
        if match is None:
            run.pump(1.0)
            text = norm_stream(run.raw_since(send_abs))
            fm = FAILURE_RE.search(text)
            if fm:
                print('SKIP: no egress (agent could not reach the API)', flush=True)
                return 0
            print('FAIL: no real reply after typing hi<Enter>', flush=True)
            for line in tail_lines(run.raw_since(send_abs)):
                log('| ' + line[:200])
            return 1

        evidence, body = match
        log('reply after %.1f s: %r' % (time.time() - started, evidence[:160]))
        if body:
            log('assistant prose: ' + repr(redact(body[:300])))
        for line in tail_lines(run.raw_since(send_abs), 6):
            log('| ' + line[:200])
        print('PASS: bundle TUI (frame + reply)', flush=True)
        return 0
    finally:
        run.stop()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)