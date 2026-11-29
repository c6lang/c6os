/* Minimal wasm32 guest: one HTTP round trip through env.uya_wasm_syscall.
 *
 * Built with bare clang --target=wasm32-unknown-unknown -nostdlib; no libc.
 * cfg values come from the host through env.uya_wasm_cfg (never printed).
 */
typedef long long i64;

__attribute__((import_module("env"), import_name("uya_wasm_syscall")))
extern i64 uya_wasm_syscall(i64 nr, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5, i64 a6);

__attribute__((import_module("env"), import_name("uya_wasm_cfg")))
extern int uya_wasm_cfg(int key, char *buf, int cap);

#define SYS_WRITE 1
#define SYS_POLL 7
#define SYS_SOCKET 41
#define SYS_CONNECT 42
#define SYS_SEND 44
#define SYS_RECV 45
#define SYS_GETSOCKOPT 55
#define SYS_SETTLS 0x5554
#define SYS_DNS 0x5555
#define POLLIN 1
#define POLLOUT 4

static int len(const char *s) { int n = 0; while (s[n]) n++; return n; }
static int cp(char *d, const char *s) { int n = len(s); for (int i = 0; i < n; i++) d[i] = s[i]; return n; }
static int num(char *d, int v) {
    char tmp[16]; int n = 0;
    if (v == 0) { d[0] = '0'; return 1; }
    while (v > 0) { tmp[n++] = '0' + (v % 10); v /= 10; }
    for (int i = 0; i < n; i++) d[i] = tmp[n - 1 - i];
    return n;
}
static void puts_fd(int fd, const char *s) { uya_wasm_syscall(SYS_WRITE, fd, (i64)(long)s, len(s), 0, 0, 0); }
static unsigned short htons(unsigned short v) { return (unsigned short)((v << 8) | (v >> 8)); }

int main(void) {
    char host[256], port[16], path[512], session[256], token[512], model[128], ip[128];
    host[0] = port[0] = path[0] = session[0] = token[0] = model[0] = ip[0] = 0;
    uya_wasm_cfg(1, host, sizeof(host));
    uya_wasm_cfg(2, port, sizeof(port));
    uya_wasm_cfg(3, path, sizeof(path));
    uya_wasm_cfg(4, session, sizeof(session));
    uya_wasm_cfg(5, token, sizeof(token));
    uya_wasm_cfg(6, model, sizeof(model));
    uya_wasm_cfg(8, ip, sizeof(ip));
    int tls = uya_wasm_cfg(7, 0, 0);

    int dn = len(host);
    int dl = uya_wasm_syscall(SYS_DNS, (i64)(long)host, dn, (i64)(long)ip, sizeof(ip), 4, 0);
    if (dl > 0) {
        puts_fd(1, "dns: ");
        uya_wasm_syscall(SYS_WRITE, 1, (i64)(long)ip, dl, 0, 0, 0);
        puts_fd(1, " (raw UDP 53)\n");
    }

    int p = 0, pi = 0;
    while (port[pi]) { p = p * 10 + (port[pi] - '0'); pi++; }
    unsigned char sa[16];
    for (int i = 0; i < 16; i++) sa[i] = 0;
    sa[0] = 2; sa[1] = 0;
    sa[2] = (unsigned char)((p >> 8) & 0xff); /* network byte order */
    sa[3] = (unsigned char)(p & 0xff);
    int dotted = 0, sh = 0;
    for (int i = 0; ip[i]; i++) {
        if (ip[i] == '.') { sa[4 + dotted++] = (unsigned char)sh; sh = 0; }
        else sh = sh * 10 + (ip[i] - '0');
    }
    sa[4 + dotted] = (unsigned char)sh;

    i64 fd = uya_wasm_syscall(SYS_SOCKET, 2, 1, 0, 0, 0, 0);
    if (fd < 0) { puts_fd(2, "socket failed\n"); return 1; }
    if (tls) uya_wasm_syscall(SYS_SETTLS, fd, (i64)(long)host, dn, 0, 0, 0);
    i64 rc = uya_wasm_syscall(SYS_CONNECT, fd, (i64)(long)sa, 16, 0, 0, 0);
    if (rc < 0) { puts_fd(2, "connect failed\n"); return 2; }

    struct { int fd; short events; short revents; } pfd;
    pfd.fd = (int)fd; pfd.events = POLLOUT; pfd.revents = 0;
    int ready = (int)uya_wasm_syscall(SYS_POLL, (i64)(long)&pfd, 1, 5000, 0, 0, 0);
    int sockerr = 0;
    uya_wasm_syscall(SYS_GETSOCKOPT, fd, 1, 4, (i64)(long)&sockerr, (i64)(long)(void*)0, 0);
    char line[256];
    int n = cp(line, "poll: n="); line[n++] = '0' + ready;
    n += cp(line + n, " revents="); n += num(line + n, pfd.revents);
    n += cp(line + n, " so_error="); n += num(line + n, sockerr); line[n++] = '\n';
    uya_wasm_syscall(SYS_WRITE, 1, (i64)(long)line, n, 0, 0, 0);

    char body[512];
    int bl = cp(body, "{\"model\":\"");
    if (!model[0]) bl += cp(body + bl, "hy4-flash-free");
    else bl += cp(body + bl, model);
    bl += cp(body + bl, "\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"stream\":false}");

    char req[2048];
    int q = cp(req, "POST ");
    q += cp(req + q, path);
    q += cp(req + q, " HTTP/1.1\r\nHost: ");
    q += cp(req + q, host);
    q += cp(req + q, "\r\n");
    if (token[0]) {
        q += cp(req + q, "Authorization: Bearer ");
        q += cp(req + q, token);
        q += cp(req + q, "\r\n");
    }
    if (session[0]) {
        q += cp(req + q, "x-opencode-session: ");
        q += cp(req + q, session);
        q += cp(req + q, "\r\n");
    }
    q += cp(req + q, "Content-Type: application/json\r\nContent-Length: ");
    q += num(req + q, bl);
    q += cp(req + q, "\r\nConnection: close\r\nUser-Agent: uya-wasm-host/1.0\r\n\r\n");
    for (int i = 0; i < bl; i++) req[q++] = body[i];
    i64 sent = uya_wasm_syscall(SYS_SEND, fd, (i64)(long)req, q, 0, 0, 0);
    if (sent != q) { puts_fd(2, "send failed\n"); return 3; }

    char buf[4096];
    int total = 0;
    for (int round = 0; round < 128 && total < 65536; round++) {
        pfd.events = POLLIN; pfd.revents = 0;
        int nready = (int)uya_wasm_syscall(SYS_POLL, (i64)(long)&pfd, 1, 5000, 0, 0, 0);
        if (nready <= 0 || !(pfd.revents & POLLIN)) break;
        i64 got = uya_wasm_syscall(SYS_RECV, fd, (i64)(long)buf, sizeof(buf), 0, 0, 0);
        if (got == -11) continue;        // EAGAIN — poll again
        if (got == 0) break;            // EOF
        uya_wasm_syscall(SYS_WRITE, 1, (i64)(long)buf, got, 0, 0, 0);
        total += (int)got;
    }
    uya_wasm_syscall(3 /* close */, fd, 0, 0, 0, 0, 0);
    puts_fd(1, "\n[bytes=");
    n = num(line, total); uya_wasm_syscall(SYS_WRITE, 1, (i64)(long)line, n, 0, 0, 0);
    puts_fd(1, "]\n");
    return total > 0 ? 0 : 4;
}
