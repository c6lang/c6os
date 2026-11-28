/* linux/afunix.c —— M25：AF_UNIX socket（Linux ABI → 内核本地对象）
 *
 * 架构：与 AF_INET 的 SAL 路径并列，不侵入 SAL。AF_UNIX socket 走主 fd 表
 * （LX_FD_UNIX，node=对象 id），dup/close/fork/CLOEXEC 全部自动正确。
 *
 * 对象模型（内核堆动态表，不占 .bss）：
 *   - path：bind 的文件系统路径（Linux AF_UNIX 名字空间，不落真实 VFS）
 *   - peer：connect 到的对端 id
 *   - 定长环形队列（每槽 4KB，8 槽）：SOCK_DGRAM 一条消息一槽；
 *     SOCK_STREAM 也按消息成槽（简化：保留边界），足够 shell/dbus/syslog
 *     这类小消息场景。
 * 阻塞语义：空队列 recv 走 lx_proc_block()，send/recv 唤醒对端。
 *
 * 不做：SCM_RIGHTS ancillary、抽象名字空间('\0')、OOB、真正字节流的
 * 任意切分 —— 记为后续。C6OS_NET=0 时本文件仍编（AF_UNIX 不依赖网络）。
 */
#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_proc.h"
#include "los/los_fs.h"

#define UNIX_PATH_MAX 108u
#define UNIX_QDEPTH   8u
#define UNIX_MSG_MAX  4096u
#define UNIX_MAX      64u

/* 每条消息可附带一个 SCM_RIGHTS fd：存 LxFile 的值副本（含 kind/node/pos/
 * flags），接收方 install 到自己 fd 表；管道类 fd 需要 pipe_ref_ 增引用，
 * 但那是 proc.c 私有函数，这里通过 lx_unix_fd_pass_ 钩子完成。 */
#define UNIX_PASS_MAX 4u

typedef struct {
    u8  data[UNIX_MSG_MAX];
    u32 len;
    u32 off;                          /* STREAM：已经读走的字节数（部分读保留） */
    u32 used;
    u32 nfd;                          /* 附带的 fd 个数 */
    u32 sender_pid;                   /* 发送方 pid（SO_PASSCRED → SCM_CREDENTIALS） */
    LxFile fds[UNIX_PASS_MAX];        /* fd 状态副本 */
} UnixMsg;

#define UNIX_BACKLOG 8u

typedef struct {
    char path[UNIX_PATH_MAX];
    u32  bound;
    u32  abstract;                   /* sun_path[0]=='\0'：抽象名字空间 */
    u32  len;                        /* 绑定名字长度（抽象名可含 NUL，不能靠 strlen） */
    u32  type;                       /* LX_SOCK_DGRAM / LX_SOCK_STREAM */
    u32  listening;                  /* STREAM：已 listen */
    u64  peer;                       /* 对端对象 id，~0=未连接 */
    UnixMsg q[UNIX_QDEPTH];
    u32  head;
    u32  tail;
    u32  count;
    u32  used;
    u32  refs;                       /* 持有对象的 fd 数（dup2/fork/exec 各算一份） */
    u32  owner_pid;                  /* 创建该 socket 的进程 pid（SO_PEERCRED 用） */
    u32  passcred;                   /* SO_PASSCRED：recvmsg 附带 SCM_CREDENTIALS */    u32  shut_rd;                    /* shutdown(SHUT_RD/SHUT_RDWR)：本端读关闭 */
    u32  shut_wr;                    /* shutdown(SHUT_WR/SHUT_RDWR)：本端写关闭 */
    u64  pending[UNIX_BACKLOG];      /* STREAM listen：待 accept 的对端 id */
    u32  phead;
    u32  ptail;
    u32  pcount;
    u64  listener;                   /* STREAM：accept 用的监听对端 */
} UnixSock;

static UnixSock *g_unix;
static u32 g_unix_cap;

/* ---- 小工具（内核 libc 无 strlen/strncmp）---- */
static u32 lx_str_len_(const char *s, u32 cap)
{
    u32 n = 0u;

    while (n < cap && s[n] != '\0') { n++; }
    return n;
}

static int lx_str_eq_(const char *a, const char *b, u32 n)
{
    u32 i;

    for (i = 0u; i < n; i++) {
        if (a[i] != b[i]) { return 0; }
    }
    return 1;
}

static UnixSock *unix_at_(u64 id)
{
    if (g_unix == (UnixSock *)0 || id >= g_unix_cap || g_unix[id].used == 0u) {
        return (UnixSock *)0;
    }
    return &g_unix[id];
}

static int unix_grow_(void)
{
    u32 ncap = (g_unix_cap == 0u) ? 8u : g_unix_cap * 2u;
    UnixSock *ne;

    if (ncap > UNIX_MAX) { return -1; }
    ne = (UnixSock *)port_kcalloc((u64)ncap, (u64)sizeof(UnixSock));
    if (ne == (UnixSock *)0) { return -1; }
    if (g_unix != (UnixSock *)0) {
        u32 i;

        for (i = 0u; i < g_unix_cap; i++) { ne[i] = g_unix[i]; }
        port_kfree((void *)g_unix);
    }
    g_unix = ne;
    g_unix_cap = ncap;
    return 0;
}

/* 新建一个 AF_UNIX 对象，只返回对象 id（不分配 fd）。refs 从 0 起，
 * unix_fd_of_obj_ 安装 fd 时才 ++，最后一份 fd 关闭后对象才释放。 */
static u64 unix_obj_new_(u64 type, u64 peer)
{
    u32 i;

    for (i = 0u; i < g_unix_cap; i++) {
        if (g_unix[i].used == 0u) { break; }
    }
    if (i >= g_unix_cap) {
        if (unix_grow_() != 0) { return (u64)0 - LX_ENOMEM; }
        for (i = 0u; i < g_unix_cap; i++) {
            if (g_unix[i].used == 0u) { break; }
        }
    }
    if (i >= g_unix_cap) { return (u64)0 - LX_ENOMEM; }
    {
        UnixSock *s = &g_unix[i];
        LxProc *cp = lx_cur_proc();

        s->used = 1u;
        s->bound = 0u;
        s->abstract = 0u;
        s->len = 0u;
        s->type = (u32)type;
        s->listening = 0u;
        s->peer = peer;
        s->owner_pid = (cp != (LxProc *)0) ? cp->pid : 0u;
        s->head = 0u; s->tail = 0u; s->count = 0u;
        s->refs = 0u;
        s->shut_rd = 0u;
        s->shut_wr = 0u;
        s->phead = 0u; s->ptail = 0u; s->pcount = 0u;
        s->listener = ~0ull;
        for (u32 k = 0u; k < UNIX_PATH_MAX; k++) { s->path[k] = '\0'; }
    }
    return (u64)i;
}

/* 最后一份引用消失：断开对端（对端读得到 EOF、写得到 ECONNREFUSED）
 * 并唤醒可能阻塞在 recv/accept 上的进程——busybox 的 SSL helper 退出时
 * 靠这一步让父进程的读取结束。 */
static void unix_release_(UnixSock *s)
{
    u64 id = (u64)(s - g_unix);

    if (s->peer != ~0ull) {
        UnixSock *t = unix_at_(s->peer);

        if (t != (UnixSock *)0 && t->peer == id) { t->peer = ~0ull; }
    }
    s->used = 0u;
    lx_unix_wake();
}

static void unix_drop_(u64 id)
{
    UnixSock *s = unix_at_(id);

    if (s == (UnixSock *)0) { return; }
    if (s->refs > 0u) { s->refs--; }
    if (s->refs == 0u) { unix_release_(s); }
}

void lx_unix_ref(u64 id)
{
    UnixSock *s = unix_at_(id);

    if (s != (UnixSock *)0) { s->refs++; }
}

void lx_unix_drop(u64 id)
{
    unix_drop_(id);
}

static UnixSock *unix_by_path_(const char *path, u32 len, u32 abstract)
{
    u32 i;

    if (g_unix == (UnixSock *)0) { return (UnixSock *)0; }
    for (i = 0u; i < g_unix_cap; i++) {
        UnixSock *s = &g_unix[i];
        u32 slen = (s->abstract != 0u) ? s->len : lx_str_len_(s->path, UNIX_PATH_MAX);

        if (s->used != 0u && s->bound != 0u && s->abstract == abstract &&
            slen == len && lx_str_eq_(s->path, path, len)) {
            return s;
        }
    }
    return (UnixSock *)0;
}

/* 由 fd 取对象（必须 LX_FD_UNIX） */
static UnixSock *unix_fd_(u64 fd)
{
    LxProc *p = lx_cur_proc();
    LxFile *f;

    if (p == (LxProc *)0) { return (UnixSock *)0; }
    f = lx_fdtab_get(p->fd, fd);
    if (f == (LxFile *)0 || f->kind != LX_FD_UNIX) { return (UnixSock *)0; }
    return unix_at_(f->node);
}

/* 读 sockaddr_un：family(u16)@0 + path@2，最多 106 字节。
 * 普通路径：以 NUL 结尾，长度靠 strlen。
 * 抽象名字空间：sun_path[0]=='\0'，名字是后面 ulen-2 个字节（可含 NUL、
 * 不以 NUL 结尾），长度由 addrlen 给出 —— 这是 dbus/systemd 用的形式。
 * out_abs 输出是否抽象；抽象时 path[0] 存名字首字节，长度用 outlen。 */
static int unix_addr_(u64 uaddr, u64 ulen, char *path, u32 *outlen, u32 *out_abs)
{
    u8 *p;
    u32 len;

    *out_abs = 0u;
    if (lx_user_ok(uaddr, 2ull, C6OS_PROT_R) == 0) { return -1; }
    p = (u8 *)uaddr;
    if (((u16)p[0] | ((u16)p[1] << 8)) != 1u) { return -1; }  /* AF_UNIX=1 */
    if (ulen > 110ull) { ulen = 110ull; }
    if (ulen <= 2ull) { return -1; }
    if (p[2] == 0u) {                       /* 抽象名字空间 */
        len = (u32)ulen - 2u;
        if (len == 0u || len > UNIX_PATH_MAX - 2u) { return -1; }
        if (lx_user_ok(uaddr + 2ull, len, C6OS_PROT_R) == 0) { return -1; }
        for (*outlen = 0u; *outlen < len; (*outlen)++) {
            path[*outlen] = (char)p[2u + *outlen];
        }
        *out_abs = 1u;
        return 0;
    }
    len = lx_str_len_((const char *)(p + 2u), UNIX_PATH_MAX - 2u);
    if (len == 0u || len > UNIX_PATH_MAX - 2u) { return -1; }
    for (*outlen = 0u; *outlen < len; (*outlen)++) {
        path[*outlen] = (char)p[2u + *outlen];
    }
    path[*outlen] = '\0';
    return 0;
}

u64 lx_unix_socket(u64 type)
{
    LxProc *p = lx_cur_proc();
    u64 base = type & ~(u64)(0x80000ull | 0x800ull);
    u64 fd;
    u64 id;

    if (p == (LxProc *)0 || (base != 1u && base != 2u)) {
        return (u64)0 - LX_EINVAL;   /* 仅 STREAM(1)/DGRAM(2) */
    }
    id = unix_obj_new_(base, ~0ull);
    if ((i64)id < 0) { return id; }
    fd = lx_fdtab_alloc(p->fd);
    if (fd == LX_FD_NONE) {
        unix_drop_(id);
        return (u64)0 - LX_EMFILE;
    }
    {
        LxFile *f = &p->fd->ent[fd];

        g_unix[id].refs = 1u;
        f->node = id;
        f->pos = 0ull;
        f->is_dir = 0u;
        f->kind = LX_FD_UNIX;
        f->flags = (type & 0x80000ull) ? LX_FD_CLOEXEC : 0u;
        f->oflags = (type & 0x800ull) ? LX_O_NONBLOCK : 0u;
    }
    return fd;
}

u64 lx_unix_bind(u64 fd, u64 uaddr, u64 ulen)
{
    UnixSock *s = unix_fd_(fd);
    char path[UNIX_PATH_MAX];
    u32 len = 0u;
    u32 abstract = 0u;
    u32 i;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (unix_addr_(uaddr, ulen, path, &len, &abstract) != 0) {
        return (u64)0 - LX_EINVAL;
    }
    if (unix_by_path_(path, len, abstract) != (UnixSock *)0) {
        return (u64)0 - LX_EADDRINUSE;
    }
    for (i = 0u; i < len; i++) { s->path[i] = path[i]; }
    s->path[len] = '\0';
    s->len = len;
    s->abstract = abstract;
    s->bound = 1u;
    /* 路径名 socket 必须在文件系统里可见：Chromium 的 ProcessSingleton 在
     * bind 之后会 stat 这个路径（检查"是 socket 且 mode 是 0700"，见
     * chrome/browser/process_singleton_posix.cc；不满足就直跳
     * int3;ud2 蹦床，也就是 G5 里 browser 的 0x65d7bf6 崩溃）。以前这里
     * 只在内存表里记名字（"不落真实 VFS"），stat 直接失败。这里先把节点
     * 建出来，mode 由随后的 chmod 收窄。 */
#if C6OS_VFS
    if (abstract == 0u && path[0] == '/') {
        INT32 nfd = LOS_FsOpen((const CHAR *)path,
                               (UINT32)(LOS_O_CREAT | LOS_O_RDWR));

        port_puts("[unix] bind ");
        port_puts(path);
        if (nfd >= 0) {
            port_puts(" node-ok\n");
            (void)LOS_FsClose(nfd);
        } else {
            port_puts(" node-fail\n");
        }
    }
#else
    /* 没有 VFS 的 personality（G0 等）：没有文件系统可"落节点"，只保留
     * 内存里的路径表（unix_by_path_ 仍然能按名字找到它）。 */
    (void)path;
#endif
    return 0ull;
}

u64 lx_unix_listen(u64 fd, u64 backlog)
{
    UnixSock *s = unix_fd_(fd);

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (s->type != 1u || s->bound == 0u) { return (u64)0 - LX_EINVAL; }
    (void)backlog;
    s->listening = 1u;
    return 0ull;
}

/* connect 时用它造"服务端接受端"，accept 时再把该 id 挂到新 fd。 */
static u64 unix_new_obj_(const UnixSock *tmpl, u64 peer)
{
    u64 id = unix_obj_new_(tmpl->type, peer);

    if ((i64)id >= 0) {
        UnixSock *s = &g_unix[id];

        s->bound = tmpl->bound;
        s->abstract = tmpl->abstract;
        s->len = tmpl->len;
        for (u32 k = 0u; k < UNIX_PATH_MAX; k++) { s->path[k] = tmpl->path[k]; }
    }
    return id;
}

/* 把对象 id 挂到当前进程的一个新 fd 上，并记一份 fd 引用。 */
static u64 unix_fd_of_obj_(u64 id, u64 want_flags)
{
    LxProc *p = lx_cur_proc();
    u64 fd;
    LxFile *f;

    if (p == (LxProc *)0 || unix_at_(id) == (UnixSock *)0) {
        return (u64)0 - LX_EBADF;
    }
    fd = lx_fdtab_alloc(p->fd);
    if (fd == LX_FD_NONE) { return (u64)0 - LX_EMFILE; }
    f = &p->fd->ent[fd];
    f->node = id;
    f->pos = 0ull;
    f->is_dir = 0u;
    f->kind = LX_FD_UNIX;
    f->flags = (want_flags & 0x80000ull) ? LX_FD_CLOEXEC : 0u;
    f->oflags = (want_flags & 0x800ull) ? LX_O_NONBLOCK : 0u;
    lx_unix_ref(id);
    return fd;
}

/* socketpair(AF_UNIX, type, 0, sv)：两个互相直连的对象，两端各挂一个 fd。
 * busybox wget 的 SSL helper 靠这对 socket 在 fork/exec 后把 HTTPS 连接
 * 交给 openssl s_client；dup2 + close 原 fd 的路径依赖上面的 fd 引用计数。 */
u64 lx_unix_socketpair(u64 type, u64 uvec)
{
    LxProc *p = lx_cur_proc();
    u64 base = type & ~(u64)(0x80000ull | 0x800ull);
    u64 a, b, fa, fb;

    /* SOCK_SEQPACKET(5)：Chromium 的 UnixDomainSocket 用它。内核没有
     * 消息边界实现，按 SOCK_STREAM 处理（IPC 自己带长度前缀，消息不会混）。 */
    if (p == (LxProc *)0 || (base != 1u && base != 2u && base != 5u)) {
        return (u64)0 - LX_EINVAL;
    }
    if (lx_user_ok(uvec, 8ull, C6OS_PROT_W) == 0) {
        return (u64)0 - LX_EFAULT;
    }
    a = unix_obj_new_(base, ~0ull);
    if ((i64)a < 0) { return a; }
    b = unix_obj_new_(base, ~0ull);
    if ((i64)b < 0) { unix_drop_(a); return b; }
    fa = unix_fd_of_obj_(a, type);
    if ((i64)fa < 0) { unix_drop_(b); unix_drop_(a); return fa; }
    fb = unix_fd_of_obj_(b, type);
    if ((i64)fb < 0) {
        lx_unix_close(fa);
        unix_drop_(b);
        return fb;
    }
    g_unix[a].peer = b;
    g_unix[b].peer = a;
    *(u32 *)uvec = (u32)fa;
    *(u32 *)(uvec + 4ull) = (u32)fb;
    return 0ull;
}

/* connect 对 STREAM 监听 socket：造一个服务端接受端对象，把它的 id
 * 挂到监听者的 pending 队列；客户端 peer 指向它。 */
static u64 unix_connect_stream_(UnixSock *s, UnixSock *t)
{
    if (t->listening == 0u) { return (u64)0 - LX_ECONNREFUSED; }
    if (t->pcount >= UNIX_BACKLOG) { return (u64)0 - LX_EAGAIN; }
    {
        u64 me = (u64)(s - g_unix);
        u64 server_end = unix_new_obj_(t, me);

        if ((i64)server_end < 0) { return server_end; }
        /* 服务端接受端继承监听 socket 的属主，这样客户端 getsockopt
         * (SO_PEERCRED) 看到的是服务端进程的 pid。 */
        g_unix[server_end].owner_pid = t->owner_pid;
        /* backlog 本身持一份引用：accept 之前不能靠"fd 才引用"，
         * 否则连接被对端提前关掉时这个对象会被回收，listener 的 pending
         * 队列里留下悬空 id（G5 里 accept 看不到连接就是这个链）。 */
        g_unix[server_end].refs = 1u;
        s->peer = server_end;
        s->listener = (u64)(t - g_unix);
        t->pending[t->ptail] = server_end;
        t->ptail = (t->ptail + 1u) % UNIX_BACKLOG;
        t->pcount++;
        lx_unix_wake();                    /* 唤醒阻塞在 accept() 的服务端 */
    }
    return 0ull;
}

u64 lx_unix_accept(u64 fd, u64 uaddr, u64 uaddrlen)
{
    UnixSock *s = unix_fd_(fd);
    u64 sid;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (s->type != 1u || s->listening == 0u) { return (u64)0 - LX_EINVAL; }
    sid = (u64)(s - g_unix);
    while (s->pcount == 0u) {
        LxFile *f = lx_fdtab_get(lx_cur_proc()->fd, fd);

        if (f != (LxFile *)0 && (f->oflags & LX_O_NONBLOCK) != 0u) {
            return (u64)0 - LX_EAGAIN;
        }
        lx_proc_set_wait(LX_WAIT_PIPE);
        lx_proc_block();
        /* 阻塞期间 g_unix 可能被 unix_obj_new_ 扩容搬家，旧指针会悬空
         * （c6wl 的 accept() 就是这样永远看不到新连接：读的是被释放的旧表）。
         * 每轮都按 id 重新解析。 */
        s = unix_at_(sid);
        if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    }
    {
        u64 server_end = s->pending[s->phead];
        UnixSock *se = unix_at_(server_end);
        u64 cfd;

        s->phead = (s->phead + 1u) % UNIX_BACKLOG;
        s->pcount--;
        cfd = unix_fd_of_obj_(server_end, 0ull);
        /* unix_fd_of_obj_ 已经给 fd 加了一份引用，这里放掉 backlog 的那份 */
        unix_drop_(server_end);
        if ((i64)cfd < 0) { return cfd; }
        /* 接受端与客户端对象互相绑定（都用对象 id） */
        if (se != (UnixSock *)0) {
            UnixSock *ce = unix_at_(se->peer);

            if (ce != (UnixSock *)0) { ce->peer = server_end; }
        }
        (void)uaddr;
        (void)uaddrlen;
        return cfd;
    }
}

u64 lx_unix_connect(u64 fd, u64 uaddr, u64 ulen)
{
    UnixSock *s = unix_fd_(fd);
    UnixSock *t;
    char path[UNIX_PATH_MAX];
    u32 len = 0u;
    u32 abstract = 0u;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (unix_addr_(uaddr, ulen, path, &len, &abstract) != 0) {
        return (u64)0 - LX_EINVAL;
    }
    t = unix_by_path_(path, len, abstract);
    if (t == (UnixSock *)0) { return (u64)0 - LX_ECONNREFUSED; }
    if (s->type != t->type) { return (u64)0 - LX_EINVAL; }
    if (s->type == 1u) {
        return unix_connect_stream_(s, t);
    }
    s->peer = (u64)(t - g_unix);
    t->peer = (u64)(s - g_unix);
    return 0ull;
}

/* 把一条消息入队；可附带最多 UNIX_PASS_MAX 个 fd 状态副本。 */
static int unix_enq_(UnixSock *s, const u8 *buf, u32 len,
                     const LxFile *pass, u32 nfd)
{
    UnixMsg *m;
    u32 i;

    if (s->count >= UNIX_QDEPTH) { return -LX_EAGAIN; }
    if (len > UNIX_MSG_MAX) { len = UNIX_MSG_MAX; }
    m = &s->q[s->tail];
    for (i = 0u; i < len; i++) { m->data[i] = buf[i]; }
    m->len = len;
    m->off = 0u;
    m->used = 1u;
    m->nfd = (nfd > UNIX_PASS_MAX) ? UNIX_PASS_MAX : nfd;
    m->sender_pid = (lx_cur_proc() != (LxProc *)0) ? lx_cur_proc()->pid : 0u;
    for (i = 0u; i < m->nfd; i++) { m->fds[i] = pass[i]; }
    s->tail = (s->tail + 1u) % UNIX_QDEPTH;
    s->count++;
    {
        static u32 g_uw_n;

        if (g_uw_n < 24u) {
            const char *hexd = "0123456789abcdef";
            u64 vals[3];
            u32 vi;
            int sh;

            g_uw_n++;
            vals[0] = (u64)(s - g_unix);
            vals[1] = (u64)len;
            vals[2] = (lx_cur_proc() != (LxProc *)0) ? (u64)lx_cur_proc()->pid : 0ull;
            port_puts("[uxw]");
            for (vi = 0u; vi < 3u; vi++) {
                port_puts((vi == 0u) ? " obj=" : (vi == 1u) ? " len=" : " pid=");
                for (sh = 36; sh >= 0; sh -= 4) {
                    port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
                }
            }
            port_puts("\n");
        }
    }
    lx_unix_wake();                        /* 唤醒阻塞在 recvmsg/recvfrom 的对端 */
    return 0;
}

u64 lx_unix_sendto(u64 fd, u64 ubuf, u64 len, u64 uaddr, u64 ulen)
{
    UnixSock *s = unix_fd_(fd);
    UnixSock *t;
    LxFile *f;
    u8 *kbuf;
    int rc;
    int nb;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (s->shut_wr != 0u) { return (u64)0 - LX_EPIPE; }
    if (len == 0ull || len > UNIX_MSG_MAX) { return (u64)0 - LX_EINVAL; }
    if (lx_user_ok(ubuf, len, C6OS_PROT_R) == 0) { return (u64)0 - LX_EFAULT; }
    t = s->peer != ~0ull ? unix_at_(s->peer) : (UnixSock *)0;
    if (t == (UnixSock *)0) { return (u64)0 - LX_ECONNREFUSED; }
    kbuf = (u8 *)port_kcalloc(1ull, len);
    if (kbuf == (u8 *)0) { return (u64)0 - LX_ENOMEM; }
    for (u64 i = 0ull; i < len; i++) { kbuf[i] = *(const u8 *)(ubuf + i); }
    /* 阻塞 socket 的 send 在队列满时必须等，不能报 EAGAIN：busybox
     * ssl_client 把写 stdout（socketpair）的 EAGAIN 当致命错误直接退出，
     * wget 就永远收不到完整的 HTTPS 响应。 */
    f = lx_fdtab_get(lx_cur_proc()->fd, fd);
    nb = (f != (LxFile *)0 && (f->oflags & LX_O_NONBLOCK) != 0u) ? 1 : 0;
    {
        u64 pid2 = (t != (UnixSock *)0) ? (u64)(t - g_unix) : ~0ull;

        for (;;) {
            if (t == (UnixSock *)0) {
                port_kfree((void *)kbuf);
                return (u64)0 - LX_EPIPE;
            }
            rc = unix_enq_(t, kbuf, (u32)len, (const LxFile *)0, 0u);
            if (rc == 0) {
                break;
            }
            if (nb != 0 || t->shut_rd != 0u) {
                port_kfree((void *)kbuf);
                return (u64)0 - ((nb != 0) ? LX_EAGAIN : LX_EPIPE);
            }
            lx_proc_set_wait(LX_WAIT_PIPE);
            lx_proc_block();
            t = (pid2 != ~0ull) ? unix_at_(pid2) : (UnixSock *)0;
        }
    }
    port_kfree((void *)kbuf);
    return len;
}

/* STREAM 字节流取数：跨消息合并，部分读用 m->off 保留剩余。
 * 遇到带 SCM_RIGHTS 的消息：收下其字节与 fd 后停下（cmsg 要与数据对齐）。
 * pass/nfd 输出待安装的 fd；recvfrom 无 cmsg 时忽略即可（旧行为）。 */
static u32 unix_stream_take_(UnixSock *s, u8 *dst, u32 cap,
                             LxFile *pass, u32 *nfd)
{
    u32 total = 0u;

    *nfd = 0u;
    while (total < cap && s->count > 0u) {
        UnixMsg *m = &s->q[s->head];
        u32 avail = m->len - m->off;
        u32 n = (avail < cap - total) ? avail : cap - total;

        for (u32 i = 0u; i < n; i++) { dst[total + i] = m->data[m->off + i]; }
        m->off += n;
        total += n;
        if (m->off >= m->len) {
            if (m->nfd != 0u) {
                for (u32 k = 0u; k < m->nfd; k++) { pass[k] = m->fds[k]; }
                *nfd = m->nfd;
            }
            s->head = (s->head + 1u) % UNIX_QDEPTH;
            s->count--;
            if (m->nfd != 0u) { break; }   /* cmsg 与数据对齐 */
        } else {
            break;                         /* 部分读：剩余留在槽里 */
        }
    }
    if (total != 0u) {
        static u32 g_ur_n;

        if (g_ur_n < 24u) {
            const char *hexd = "0123456789abcdef";
            u64 vals[3];
            u32 vi;
            int sh;

            g_ur_n++;
            vals[0] = (u64)(s - g_unix);
            vals[1] = (u64)total;
            vals[2] = (lx_cur_proc() != (LxProc *)0) ? (u64)lx_cur_proc()->pid : 0ull;
            port_puts("[uxr]");
            for (vi = 0u; vi < 3u; vi++) {
                port_puts((vi == 0u) ? " obj=" : (vi == 1u) ? " len=" : " pid=");
                for (sh = 36; sh >= 0; sh -= 4) {
                    port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
                }
            }
            port_puts("\n");
        }
        lx_unix_wake();                /* 腾出槽位：唤醒等写空间的阻塞 send */
    }
    return total;
}

u64 lx_unix_recvfrom(u64 fd, u64 ubuf, u64 len, u64 uaddr, u64 uaddrlen)
{
    UnixSock *s = unix_fd_(fd);
    UnixMsg *m;
    u32 n;
    u64 sid3;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (s->shut_rd != 0u) { return 0ull; }
    if (lx_user_ok(ubuf, len, C6OS_PROT_W) == 0) { return (u64)0 - LX_EFAULT; }
    sid3 = (u64)(s - g_unix);
    while (s->count == 0u) {
        LxFile *f = lx_fdtab_get(lx_cur_proc()->fd, fd);
        UnixSock *t = (s->peer != ~0ull) ? unix_at_(s->peer) : (UnixSock *)0;

        /* 对端最后一份 fd 关闭后队列空了就是 EOF（busybox SSL helper
         * 退出时父进程就靠这个结束读取），不能继续阻塞等永远不会来的数据。
         * 对端 shutdown(SHUT_WR) 同样是 EOF：busybox wget 写完请求就半关闭
         * socketpair，ssl_client 读到 EOF 才能转去等网络响应。EOF 要先于
         * 非阻塞判断，否则 O_NONBLOCK 下会永远 EAGAIN。 */
        if (t == (UnixSock *)0 || t->shut_wr != 0u) {
            return 0ull;
        }
        if (f != (LxFile *)0 && (f->oflags & LX_O_NONBLOCK) != 0u) {
            return (u64)0 - LX_EAGAIN;
        }
        lx_proc_set_wait(LX_WAIT_PIPE);
        lx_proc_block();
        s = unix_at_(sid3);
        if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
        t = (s->peer != ~0ull) ? unix_at_(s->peer) : (UnixSock *)0;
    }
    if (s->type == 1u) {                   /* STREAM：字节流，跨消息合并 */
        LxFile pass[UNIX_PASS_MAX];
        u32 nfd = 0u;

        n = unix_stream_take_(s, (u8 *)ubuf, (u32)len, pass, &nfd);
        (void)nfd;                         /* recvfrom 不带 cmsg，fd 丢弃 */
        return (u64)n;
    }
    /* DGRAM：一条消息一读，短读丢弃剩余（保持数据报语义） */
    m = &s->q[s->head];
    n = (m->len < len) ? m->len : (u32)len;
    for (u32 i = 0u; i < n; i++) { *(u8 *)(ubuf + i) = m->data[i]; }
    s->head = (s->head + 1u) % UNIX_QDEPTH;
    s->count--;
    lx_unix_wake();                        /* 腾出槽位：唤醒等写空间的阻塞 send */
    return (u64)n;
}

/* SCM_RIGHTS over AF_UNIX：sendmsg 解析 cmsg 中的 fd 数组，随消息入队；
 * recvmsg 把 LxFile 副本安装到接收方 fd 表。x86-64 cmsghdr 16B：
 * cmsg_len@0 cmsg_level@8 cmsg_type@12，数据从 +16 起。 */
#define UNIX_CMSG_DATA 16u

u64 lx_unix_sendmsg(u64 fd, u64 umsg, u64 flags)
{
    UnixSock *s = unix_fd_(fd);
    UnixSock *t;
    u64 iov, niov, ctl, ctllen, total = 0ull;
    u8 *buf;
    LxFile pass[UNIX_PASS_MAX];
    u32 nfd = 0u;
    u32 i;
    u64 tid2 = ~0ull;
    int rc;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (s->shut_wr != 0u) { return (u64)0 - LX_EPIPE; }
    (void)flags;
    if (lx_user_ok(umsg, 56ull, C6OS_PROT_R) == 0) { return (u64)0 - LX_EFAULT; }
    iov = *(const u64 *)(umsg + 16ull);
    niov = *(const u64 *)(umsg + 24ull);
    if (niov > 64ull || (niov != 0ull && lx_user_ok(iov, niov * 16ull, C6OS_PROT_R) == 0)) {
        return (u64)0 - LX_EINVAL;
    }
    for (i = 0u; i < (u32)niov; i++) {
        total += *(const u64 *)(iov + (u64)i * 16ull + 8ull);
        if (total > UNIX_MSG_MAX) { return (u64)0 - LX_EINVAL; }
    }
    /* 解析 control：SOL_SOCKET/SCM_RIGHTS → fd 数组 */
    ctl = *(const u64 *)(umsg + 32ull);
    ctllen = *(const u64 *)(umsg + 40ull);
    if (ctllen != 0ull) {
        if (ctl == 0ull || lx_user_ok(ctl, ctllen, C6OS_PROT_R) == 0) {
            return (u64)0 - LX_EFAULT;
        }
        {
            u64 c = ctl;
            u64 end = ctl + ctllen;

            while (c + UNIX_CMSG_DATA <= end) {
                u64 clen = *(const u64 *)c;
                u32 lev = *(const u32 *)(c + 8ull);
                u32 typ = *(const u32 *)(c + 12ull);

                if (clen < UNIX_CMSG_DATA || c + clen > end) { break; }
                if (lev == 1u && typ == 1u && clen > UNIX_CMSG_DATA) {
                    u32 nf = (u32)((clen - UNIX_CMSG_DATA) / 4ull);

                    if (nf > UNIX_PASS_MAX) { nf = UNIX_PASS_MAX; }
                    for (i = 0u; i < nf; i++) {
                        u32 fdesc = *(const u32 *)(c + UNIX_CMSG_DATA + (u64)i * 4ull);
                        LxFile *f = lx_fdtab_get(lx_cur_proc()->fd, fdesc);

                        if (f != (LxFile *)0) { pass[nfd++] = *f; }
                    }
                }
                c += clen;
            }
        }
    }
    t = s->peer != ~0ull ? unix_at_(s->peer) : (UnixSock *)0;
    tid2 = (t != (UnixSock *)0) ? (u64)(t - g_unix) : ~0ull;
    if (t == (UnixSock *)0) { return (u64)0 - LX_ECONNREFUSED; }
    buf = (u8 *)port_kcalloc(1ull, total ? total : 1ull);
    if (buf == (u8 *)0) { return (u64)0 - LX_ENOMEM; }
    {
        u64 pos = 0ull;

        for (i = 0u; i < (u32)niov; i++) {
            u64 base = *(const u64 *)(iov + (u64)i * 16ull);
            u64 len = *(const u64 *)(iov + (u64)i * 16ull + 8ull);
            u64 k;

            if (len == 0ull) { continue; }
            if (lx_user_ok(base, len, C6OS_PROT_R) == 0) {
                port_kfree((void *)buf);
                return (u64)0 - LX_EFAULT;
            }
            for (k = 0ull; k < len; k++) { buf[pos + k] = *(const u8 *)(base + k); }
            pos += len;
        }
    }
    rc = unix_enq_(t, buf, (u32)total, pass, nfd);
    if (rc != 0) {
        LxFile *f = lx_fdtab_get(lx_cur_proc()->fd, fd);
        int nb = (f != (LxFile *)0 && (f->oflags & LX_O_NONBLOCK) != 0u) ? 1 : 0;

        while (rc != 0) {
            if (nb != 0 || t == (UnixSock *)0 || t->shut_rd != 0u) {
                port_kfree((void *)buf);
                return (u64)0 - ((nb != 0) ? LX_EAGAIN : LX_EPIPE);
            }
            lx_proc_set_wait(LX_WAIT_PIPE);
            lx_proc_block();
            t = (tid2 != ~0ull) ? unix_at_(tid2) : (UnixSock *)0;
            if (t == (UnixSock *)0) {
                port_kfree((void *)buf);
                return (u64)0 - LX_EPIPE;
            }
            rc = unix_enq_(t, buf, (u32)total, pass, nfd);
        }
    }
    port_kfree((void *)buf);
    return total;
}

u64 lx_unix_recvmsg(u64 fd, u64 umsg, u64 flags)
{
    UnixSock *s = unix_fd_(fd);
    u64 sid5;
    u64 iov, niov, ctl, ctllen, total = 0ull;
    u8 *buf;
    u32 i;
    int n;
    int nb;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (s->shut_rd != 0u) { return 0ull; }
    /* MSG_DONTWAIT(0x40)：libwayland/Chrome 的事件线程用它做"非阻塞读"，
     * 以前这里整个忽略 flags，于是 MSG_DONTWAIT 的调用也会在内核里睡住 ——
     * Chrome 的 Wayland 事件线程就卡在 recvmsg 里，主线程等它派发 global
     * 事件，两边互等（G5 里"收到 registry 回包却一个 bind 都不发"）。 */
    nb = ((flags & 0x40ull) != 0ull) ? 1 : 0;
    if (lx_user_ok(umsg, 56ull, C6OS_PROT_R) == 0) { return (u64)0 - LX_EFAULT; }
    iov = *(const u64 *)(umsg + 16ull);
    niov = *(const u64 *)(umsg + 24ull);
    if (niov > 64ull || (niov != 0ull && lx_user_ok(iov, niov * 16ull, C6OS_PROT_R) == 0)) {
        return (u64)0 - LX_EINVAL;
    }
    for (i = 0u; i < (u32)niov; i++) {
        total += *(const u64 *)(iov + (u64)i * 16ull + 8ull);
    }
    /* Wayland/CDP 常把 8KB 缓冲交给 recvmsg，而每个 Unix 消息槽只有 4KB；
     * Linux 语义是短读而不是 EINVAL。 */
    if (total > UNIX_MSG_MAX) { total = UNIX_MSG_MAX; }
    sid5 = (u64)(s - g_unix);
    while (s->count == 0u) {
        LxFile *f = lx_fdtab_get(lx_cur_proc()->fd, fd);
        UnixSock *t = (s->peer != ~0ull) ? unix_at_(s->peer) : (UnixSock *)0;

        /* 对端关闭（含 shutdown(SHUT_WR)）→ EOF，必须先于非阻塞判断。 */
        if (t == (UnixSock *)0 || t->shut_wr != 0u) {
            return 0ull;
        }
        if (nb != 0 || (f != (LxFile *)0 && (f->oflags & LX_O_NONBLOCK) != 0u)) {
            return (u64)0 - LX_EAGAIN;
        }
        lx_proc_set_wait(LX_WAIT_PIPE);
        lx_proc_block();
        s = unix_at_(sid5);
        if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    }
    buf = (u8 *)port_kcalloc(1ull, total ? total : 1ull);
    if (buf == (u8 *)0) { return (u64)0 - LX_ENOMEM; }
    {
        u64 pos = 0ull;
        u64 got;
        LxFile pass[UNIX_PASS_MAX];
        u32 pass_nfd = 0u;
        /* 必须在消费消息前取：DGRAM/STREAM 都会把 head 推进，事后再读
         * 就是下一条消息（或空槽）的发送方，凭据会变成 pid=0。 */
        u32 msg_pid = (s->count != 0u) ? s->q[s->head].sender_pid : 0u;

        if (s->type == 1u) {
            /* STREAM：字节流，跨消息合并；带 fd 的消息收下后停，cmsg 对齐 */
            got = (u64)unix_stream_take_(s, buf, (u32)total, pass, &pass_nfd);
        } else {
            UnixMsg *m = &s->q[s->head];

            got = (m->len < total) ? m->len : total;
            for (i = 0u; i < (u32)got; i++) { buf[i] = m->data[i]; }
            for (i = 0u; i < m->nfd; i++) { pass[i] = m->fds[i]; }
            pass_nfd = m->nfd;
            s->head = (s->head + 1u) % UNIX_QDEPTH;
            s->count--;
            lx_unix_wake();            /* 腾出槽位：唤醒等写空间的阻塞 send */
        }
        for (i = 0u; i < (u32)niov && pos < got; i++) {
            u64 base = *(const u64 *)(iov + (u64)i * 16ull);
            u64 len = *(const u64 *)(iov + (u64)i * 16ull + 8ull);
            u64 k = (len < got - pos) ? len : got - pos;
            u64 j;

            if (lx_user_ok(base, k, C6OS_PROT_W) == 0) {
                static u32 g_uxe_n;

                if (g_uxe_n < 8u) {
                    const char *hexd = "0123456789abcdef";
                    u64 v = base;
                    int sh;

                    g_uxe_n++;
                    port_puts("[uxe] base=");
                    for (sh = 36; sh >= 0; sh -= 4) {
                        port_putc((int)hexd[(v >> (u32)sh) & 15ull]);
                    }
                    port_puts(" k=");
                    v = k;
                    for (sh = 36; sh >= 0; sh -= 4) {
                        port_putc((int)hexd[(v >> (u32)sh) & 15ull]);
                    }
                    port_puts("\n");
                }
                port_kfree((void *)buf);
                return (u64)0 - LX_EFAULT;
            }
            for (j = 0u; j < k; j++) { *(u8 *)(base + j) = buf[pos + j]; }
            pos += k;
        }
        n = (int)got;
        /* SCM_RIGHTS：安装附带的 fd 到接收方表。
         * Linux 语义：msg_controllen 是**输出**长度。没有 cmsg 时必须清零，
         * 否则调用方会把输入容量当有效长度，去解析未初始化的控制缓冲
         * （Chrome 的 socket.cc 就因此读到 0xAAAAAAAA 的假 cmsghdr）。 */
        ctl = *(const u64 *)(umsg + 32ull);
        ctllen = *(const u64 *)(umsg + 40ull);
        *(u64 *)(umsg + 40ull) = 0ull;
        {
            u64 off = 0ull;

            if (pass_nfd != 0u && ctl != 0ull && ctllen != 0ull) {
                u64 maxfds;
                u32 nwrite;
                u32 k;
                u8 c[UNIX_CMSG_DATA];

                if (lx_user_ok(ctl, ctllen, C6OS_PROT_W) == 0) {
                    port_kfree((void *)buf);
                    return (u64)0 - LX_EFAULT;
                }
                maxfds = (ctllen >= UNIX_CMSG_DATA) ?
                         ((ctllen - UNIX_CMSG_DATA) / 4ull) : 0ull;
                nwrite = (pass_nfd < maxfds) ? pass_nfd : (u32)maxfds;
                if (nwrite != 0u) {
                    for (k = 0u; k < UNIX_CMSG_DATA; k++) { c[k] = 0u; }
                    *(u64 *)c = (u64)(UNIX_CMSG_DATA + nwrite * 4ull);
                    *(u32 *)(c + 8ull) = 1u;    /* SOL_SOCKET */
                    *(u32 *)(c + 12ull) = 1u;   /* SCM_RIGHTS */
                    for (k = 0u; k < UNIX_CMSG_DATA; k++) { *(u8 *)(ctl + k) = c[k]; }
                    for (k = 0u; k < nwrite; k++) {
                        u64 nfd = lx_unix_fd_install(&pass[k]);

                        /* 安装失败（fd 表满等）：Linux 在 cmsg 里放 -1 并置
                         * MSG_CTRUNC。pass[] 只是发送方 fd 状态的快照，sendmsg
                         * 时没有额外增引用，因此失败无需再回收。 */
                        *(u32 *)(ctl + UNIX_CMSG_DATA + (u64)k * 4ull) =
                            ((i64)nfd >= 0) ? (u32)nfd : 0xffffffffu;
                    }
                    /* 下一条 cmsg 必须 8 字节对齐 */
                    off = (UNIX_CMSG_DATA + (u64)nwrite * 4ull + 7ull) & ~7ull;
                    *(u64 *)(umsg + 40ull) = UNIX_CMSG_DATA + (u64)nwrite * 4ull;
                }
                if (nwrite < pass_nfd) {
                    *(u32 *)(umsg + 48ull) |= 8u;   /* MSG_CTRUNC */
                }
            }
            /* SO_PASSCRED：Linux 在开启后每次 recvmsg 都附带发送方凭据。
             * Chromium 的 mojo 通道靠它校验对端身份，缺了会打
             * "socket.cc: missing credentials" 并让 IPC 建链失败。 */
            if (s->passcred != 0u) {
                if (ctl == 0ull || ctllen < off + UNIX_CMSG_DATA + 12ull) {
                    *(u32 *)(umsg + 48ull) |= 8u;   /* MSG_CTRUNC */
                } else {
                    u8 *c2 = (u8 *)(ctl + off);

                    *(u64 *)c2 = (u64)(UNIX_CMSG_DATA + 12ull);
                    *(u32 *)(c2 + 8ull) = 1u;    /* SOL_SOCKET */
                    *(u32 *)(c2 + 12ull) = 2u;   /* SCM_CREDENTIALS */
                    *(u32 *)(c2 + 16ull) = msg_pid;
                    *(u32 *)(c2 + 20ull) = 0u;   /* uid：C6 只有 root */
                    *(u32 *)(c2 + 24ull) = 0u;   /* gid */
                    *(u64 *)(umsg + 40ull) = off + UNIX_CMSG_DATA + 12ull;
                }
            }
        }
    }
    port_kfree((void *)buf);
    {
        static u32 g_uxg_n;

        if (g_uxg_n < 12u) {
            const char *hexd = "0123456789abcdef";
            u64 vals[3];
            u32 vi;
            int sh;

            g_uxg_n++;
            vals[0] = (u64)(u32)n;
            vals[1] = (n > 0) ? (u64)(*(const u32 *)&buf[0]) : 0ull;
            vals[2] = (lx_cur_proc() != (LxProc *)0) ? (u64)lx_cur_proc()->pid : 0ull;
            port_puts("[uxg]");
            for (vi = 0u; vi < 3u; vi++) {
                port_puts((vi == 0u) ? " n=" : (vi == 1u) ? " oid=" : " pid=");
                for (sh = 28; sh >= 0; sh -= 4) {
                    port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
                }
            }
            port_puts("\n");
        }
    }
    return (u64)n;
}

/* shutdown(fd, how)：半关闭，不动 fd 本身。busybox wget 在 HTTPS 下写完
 * 请求就 shutdown(SHUT_WR)，靠对端看到 EOF 来结束响应读取；以前这一调用
 * 在 SAL 路径上把 fd 整个销毁，直接导致 "error getting response: EBADF"。 */
u64 lx_unix_shutdown(u64 fd, u64 how)
{
    UnixSock *s = unix_fd_(fd);

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (how == 0ull || how == 2ull) { s->shut_rd = 1u; }
    if (how == 1ull || how == 2ull) { s->shut_wr = 1u; }
    lx_unix_wake();                    /* 让阻塞的 recv/poll 重新看到 EOF */
    return 0ull;
}

u64 lx_unix_close(u64 fd)
{
    UnixSock *s = unix_fd_(fd);

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    unix_drop_((u64)(s - g_unix));
    return 0ull;
}

/* SO_PEERCRED：x86-64 struct ucred { pid_t pid; uid_t uid; gid_t gid; } = 12B。
 * Chrome/Mojo 用它确认对端身份；以前 getsockopt 对所有查询都回 len=0，
 * socket.cc 于是报 "missing credentials" 并让 renderer 走 CHECK/ImmediateCrash。 */
u64 lx_unix_peercred(u64 fd, u64 ubuf, u64 uoptlen)
{
    UnixSock *s = unix_fd_(fd);
    UnixSock *peer;
    u32 pid;

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    if (lx_user_ok(ubuf, 12ull, C6OS_PROT_W) == 0 ||
        lx_user_ok(uoptlen, 4ull, C6OS_PROT_W) == 0) {
        return (u64)0 - LX_EFAULT;
    }
    peer = (s->peer != ~0ull) ? unix_at_(s->peer) : (UnixSock *)0;
    pid = (peer != (UnixSock *)0) ? peer->owner_pid : s->owner_pid;
    *(u32 *)ubuf = pid;
    *(u32 *)(ubuf + 4ull) = 0u;
    *(u32 *)(ubuf + 8ull) = 0u;
    *(u32 *)uoptlen = 12u;
    return 0ull;
}

/* SO_PASSCRED：开启后，每次 recvmsg 都附带发送方的 SCM_CREDENTIALS。
 * Chromium 的 mojo/进程间通道靠它校验对端身份；缺了会报
 * "socket.cc: missing credentials" 并让 IPC 建链失败。 */
u64 lx_unix_set_passcred(u64 fd, u64 on)
{
    UnixSock *s = unix_fd_(fd);

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    s->passcred = (on != 0ull) ? 1u : 0u;
    return 0ull;
}

u64 lx_unix_get_passcred(u64 fd)
{
    UnixSock *s = unix_fd_(fd);

    if (s == (UnixSock *)0) { return (u64)0 - LX_EBADF; }
    return (u64)s->passcred;
}

/* 看门狗用：把整张 unix socket 对象表打出来（卡死时看谁在等谁）。
 * 一行一个还活着的对象：id / refs / peer / owner / listening / 队列 / shut / path。 */
void lx_unix_dump_all(void)
{
    extern void port_puts(const char *);
    extern void port_putc(int);
    static const char hexd[] = "0123456789abcdef";
    u32 i;
    u32 shown = 0u;

    if (g_unix == (UnixSock *)0) {
        return;
    }
    for (i = 0u; i < g_unix_cap && shown < 24u; i++) {
        UnixSock *s = &g_unix[i];
        u64 vals[5];
        u32 vi;
        u32 k;

        if (s->used == 0u) {
            continue;
        }
        shown++;
        vals[0] = (u64)i;
        vals[1] = (u64)s->refs;
        vals[2] = s->peer;
        vals[3] = (u64)s->owner_pid;
        vals[4] = (u64)s->count;
        port_puts("[ux] id=");
        for (vi = 0u; vi < 5u; vi++) {
            int sh;

            for (sh = (vi == 2u) ? 60 : 28; sh >= 0; sh -= 4) {
                port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
            }
            port_puts((vi == 0u) ? " refs=" : (vi == 1u) ? " peer=" :
                      (vi == 2u) ? " owner=" : (vi == 3u) ? " cnt=" : " lst=");
        }
        port_puts((s->listening != 0u) ? "1" : "0");
        port_puts(" sh=");
        port_putc('0' + (int)(((s->shut_wr << 1) | s->shut_rd) & 15u));
        port_puts(" p=");
        for (k = 0u; k < UNIX_PATH_MAX && s->path[k] != '\0' && k < 28u; k++) {
            port_putc((int)s->path[k]);
        }
        port_puts("\n");
    }
}

/* 看门狗用：把某个 unix socket 对象的连接关系打出来。
 * peer/count/shut_wr/shut_rd 四个数就能判断"对端是不是已经死了却没报 HUP"。 */
void lx_unix_dbg(u64 id, u64 *peer, u64 *count, u64 *shut)
{
    UnixSock *s = unix_at_(id);

    if (peer != (u64 *)0) {
        *peer = (s != (UnixSock *)0) ? s->peer : ~0ull;
    }
    if (count != (u64 *)0) {
        *count = (s != (UnixSock *)0) ? (u64)s->count : 0ull;
    }
    if (shut != (u64 *)0) {
        *shut = (s != (UnixSock *)0) ?
                (((u64)s->shut_wr << 1) | (u64)s->shut_rd) : 0ull;
    }
}

u16 lx_unix_poll(u64 id)
{
    UnixSock *s = unix_at_(id);
    UnixSock *t;
    u16 ev = 0u;

    if (s == (UnixSock *)0) { return LX_POLLNVAL; }
    /* 监听端：有 pending 连接就算可读（Linux 语义）。以前只看队列 count，
     * 于是 accept 服务端（c6wl 的 Wayland 事件循环、Chrome 的
     * ProcessSingleton）永远看不到新连接，poll 一直超时/阻塞 —— 客户端
     * connect 已经成功、等着回包，两边就永久静默死锁。
     * 监听端也不能报 HUP：它没有 peer，下面那行 t==0 会误报。 */
    if (s->type == 1u && s->listening != 0u) {
        if (s->pcount != 0u || s->count != 0u) {
            ev = (u16)(ev | LX_POLLIN);
        }
        return ev;
    }
    if (s->count != 0u || s->shut_rd != 0u) { ev = (u16)(ev | LX_POLLIN); }
    t = (s->peer != ~0ull) ? unix_at_(s->peer) : (UnixSock *)0;
    if (t == (UnixSock *)0 || t->shut_wr != 0u) { ev = (u16)(ev | LX_POLLHUP); }
    /* 写侧：队列还有槽位才算可写（send 现在会为阻塞 fd 等空间）。 */
    if (s->shut_wr == 0u && s->count < UNIX_QDEPTH) {
        ev = (u16)(ev | LX_POLLOUT);
    }
    return ev;
}
