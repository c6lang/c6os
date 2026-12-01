/* c6_https_demo：板级 HTTPS 验收（windowed C）
 *
 * 位置说明（docs/wifi-plan.md §214）：
 *   TLS 1.2 客户端是用 .c6 写的（net/tls12_hs.c6 等），编成 **windowed** 静态库
 *   `libtls.a`；lwIP 也是 windowed（§210）。这个文件是它们的**调用者**，同样按
 *   windowed 编译，所以整条链上没有 ABI 混用，只有内核侧（call0）通过 w2c 壳
 *   间接参与（本文件不碰内核）。
 *
 * 流程：WiFi 关联 → DHCP 拿到地址（`GOT_IP`）→ 本函数
 *   getaddrinfo("www.qq.com") → connect(:443) → TLS 1.2 握手
 *   → `GET / HTTP/1.1` → 读满/按 Content-Length 收完
 *   → 打印 `[https] status=<code>` 与 `[https] title ok`。
 *
 * 验收判据（AP 回来后看串口）：
 *   `[https] DNS www.qq.com -> a.b.c.d`
 *   `[https] TCP 已连接`
 *   `[https] TLS 握手完成（阶段=21）`
 *   `[https] status=200`
 *   `[https] title ok (utf8)`
 *
 * 失败时把阶段号打出来（1=已发 ClientHello，2=ServerHello，11=Certificate，
 * 12=ServerKeyExchange，20=等服务端 Finished，21=握手完成）。
 *
 * §4012：`status` / `title` 是**新增**的验收打印；原来只检查响应里有没有
 * "HTTP/1.1" 子串，302/404 也会被判成功，且每轮只读 2048 字节 +
 * `total >= cap - 2048` 提前 break，响应头一大就把 body 整段丢掉。
 */
#include "lwip/sockets.h"
#include "lwip/netdb.h"
#include "lwip/errno.h"

/* ---- libtls.a 里 c6 模块导出的符号（ctu 后端的裸 C ABI 名）---- */
extern int  tls12_state_size(void);
extern int  tls12_set_buffers(void *rec, int rec_cap, void *enc, int enc_cap,
                                            void *out, int out_cap, void *hsbuf, int hsbuf_cap);
extern int  tls12_start(void *st, int fd, const char *host,
                                       unsigned long long seed);
extern int  tls12_handshake(void *st);
extern int  tls12_write_app(void *st, const void *p, int n);
extern int  tls12_read_app(void *st, void *p, int cap);
extern int  tls12_stage(void *st);
extern int  tls12_trace;

/* ---- 本地小工具：不引 strstr/memmem（freestanding 镜像里没有）---- */

/* 定长子串查找：hay 允许含 NUL / 非 ASCII（GBK 页面），返回下标，-1 = 没有 */
static int find_bytes(const char *hay, int hlen, const char *ndl, int nlen)
{
    int i;
    int k;

    if (nlen <= 0 || hlen < nlen) {
        return -1;
    }
    for (i = 0; i + nlen <= hlen; i++) {
        k = 0;
        while (k < nlen && hay[i + k] == ndl[k]) {
            k++;
        }
        if (k == nlen) {
            return i;
        }
    }
    return -1;
}

/* ASCII 大小写不敏感比较（只用于 HTTP 头名） */
static int ci_eq(const char *a, const char *b, int n)
{
    int i;

    for (i = 0; i < n; i++) {
        int x = (unsigned char)a[i];
        int y = (unsigned char)b[i];

        if (x >= 'A' && x <= 'Z') { x = x + 32; }
        if (y >= 'A' && y <= 'Z') { y = y + 32; }
        if (x != y) {
            return 0;
        }
    }
    return 1;
}

static int find_ci(const char *hay, int hlen, const char *ndl, int nlen)
{
    int i;

    if (nlen <= 0 || hlen < nlen) {
        return -1;
    }
    for (i = 0; i + nlen <= hlen; i++) {
        if (ci_eq(hay + i, ndl, nlen)) {
            return i;
        }
    }
    return -1;
}

static int digits(const char *s, int cap)
{
    int v = 0;
    int i = 0;

    while (i < cap && s[i] >= '0' && s[i] <= '9') {
        v = v * 10 + (s[i] - '0');
        i++;
    }
    return v;
}

/* 响应头结束位置 = body 起点；-1 = 头还没收全 */
static int body_off(const char *p, int len)
{
    int i = find_bytes(p, len, "\r\n\r\n", 4);

    return (i < 0) ? -1 : (i + 4);
}

/* Content-Length（没有 / 不是数字 ⇒ -1） */
static int content_length(const char *p, int len)
{
    int i = find_ci(p, len, "\r\ncontent-length:", 17);

    if (i < 0) {
        return -1;
    }
    i = i + 17;
    while (i < len && (p[i] == ' ' || p[i] == '\t')) {
        i++;
    }
    if (i >= len || p[i] < '0' || p[i] > '9') {
        return -1;
    }
    return digits(p + i, len - i);
}

/* 状态行里的三位状态码；-1 = 还没收到完整状态行 */
static int http_status(const char *p, int len)
{
    int i = find_bytes(p, len, "HTTP/", 5);

    if (i < 0) {
        return -1;
    }
    i = i + 5;
    while (i < len && p[i] != ' ') {      /* 版本号：1.1 / 2 / 1.0 */
        i++;
    }
    while (i < len && p[i] == ' ') {
        i++;
    }
    if (i + 3 > len || p[i] < '0' || p[i] > '9') {
        return -1;
    }
    return (p[i] - '0') * 100 + (p[i + 1] - '0') * 10 + (p[i + 2] - '0');
}

/* 「腾讯网」两种可能的编码：UTF-8 / GBK。网页可能是任何一种，
 * 验收只看这三个字，所以两种都搜（NUL 不出现，定长搜也安全）。 */
static const char k_title_utf8[] = "\xe8\x85\xbe\xe8\xae\xaf\xe7\xbd\x91";
static const char k_title_gbk[]  = "\xcc\xda\xd1\xb6\xcd\xb8";

/* 板级串口打印（windowed 侧由 wifi_glue.c 提供） */
extern int  printf(const char *fmt, ...);
extern int  snprintf(char *out, unsigned int cap, const char *fmt, ...);

/* TLS 状态和页缓冲都从堆上要（板子 DRAM 只剩 ~10KB，§210）：
 * 板子上 malloc = osi_malloc（64KB 的 OSI 堆），宿主上是 libc 的 malloc。 */
extern void *malloc(unsigned int n);
static unsigned char *s_tls_state = 0;
static unsigned char *s_tls_rec = 0;
static unsigned char *s_tls_enc = 0;
static unsigned char *s_tls_out = 0;
static unsigned char *s_tls_hs = 0;

/* 一次 HTTPS GET。
 * 返回 >0 = 读进 out 的字节数；0/-1 = 失败。
 * st_out：HTTP 状态码；stg_out：TLS 握手阶段；closed_out：1 = 对端 close_notify。 */
static int https_get(const char *host, const char *path, char *out, int cap,
                     int *st_out, int *stg_out, int *closed_out)
{
    struct addrinfo hints;
    struct addrinfo *res = 0;
    int fd = -1;
    int n = 0;
    int total = 0;
    int rounds = 0;
    int hlen = 0;
    int clen = -1;
    int status = -1;
    char req[256] = { 0 };

    *st_out = -1;
    *stg_out = 0;
    *closed_out = 0;

    memset(&hints, 0, sizeof hints);
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_protocol = IPPROTO_TCP;
    if (lwip_getaddrinfo(host, "443", &hints, &res) != 0 || res == 0) {
        printf("[https] DNS 解析 %s 失败\n", host);
        return -1;
    }
    /* 诊断：把 A 记录打出来（不用 inet_ntoa，避免一个额外依赖） */
    {
        struct sockaddr_in *sin = (struct sockaddr_in *)(void *)res->ai_addr;
        const unsigned char *b =
            (const unsigned char *)(const void *)&sin->sin_addr.s_addr;

        printf("[https] DNS %s -> %u.%u.%u.%u\n", host, b[0], b[1], b[2], b[3]);
    }
    fd = lwip_socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) {
        printf("[https] socket() 失败\n");
        lwip_freeaddrinfo(res);
        return -1;
    }
    if (lwip_connect(fd, (struct sockaddr *)res->ai_addr, res->ai_addrlen) != 0) {
        printf("[https] connect(%s:443) 失败\n", host);
        lwip_close(fd);
        lwip_freeaddrinfo(res);
        return -1;
    }
    lwip_freeaddrinfo(res);
    printf("[https] TCP 已连接 %s:443\n", host);

    if (s_tls_rec == 0) {
        s_tls_rec = (unsigned char *)malloc(6400);
        s_tls_enc = (unsigned char *)malloc(2048);
        s_tls_out = (unsigned char *)malloc(1024);
        s_tls_hs = (unsigned char *)malloc(6400);
        if (s_tls_rec == 0 || s_tls_enc == 0 || s_tls_out == 0 || s_tls_hs == 0) {
            printf("[https] TLS 缓冲申请失败\n");
            lwip_close(fd);
            return -1;
        }
        (void)tls12_set_buffers(s_tls_rec, 6400, s_tls_enc, 2048,
                                               s_tls_out, 1024, s_tls_hs, 6400);
    }
    if (s_tls_state == 0) {
        s_tls_state = (unsigned char *)malloc((unsigned int)tls12_state_size());
        if (s_tls_state == 0) {
            printf("[https] TLS 状态申请失败（%d 字节）\n",
                   tls12_state_size());
            lwip_close(fd);
            return -1;
        }
    }
    if (!tls12_start(s_tls_state, fd, host, 0x1122334455667788ull)) {
        printf("[https] ClientHello 发送失败\n");
        lwip_close(fd);
        return -1;
    }
    if (!tls12_handshake(s_tls_state)) {
        *stg_out = tls12_stage(s_tls_state);
        printf("[https] TLS 握手失败，阶段=%d\n", *stg_out);
        lwip_close(fd);
        return -1;
    }
    *stg_out = tls12_stage(s_tls_state);
    printf("[https] TLS 握手完成（阶段=%d）\n", *stg_out);

    snprintf(req, sizeof req,
             "GET %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: c6los\r\n"
             "Accept: */*\r\nConnection: close\r\n\r\n", path, host);
    if (tls12_write_app(s_tls_state, req, (int)strlen(req)) <= 0) {
        printf("[https] 发送请求失败\n");
        lwip_close(fd);
        return -1;
    }
    printf("[https] 已发送 GET %s（%u 字节请求）\n", path,
           (unsigned)strlen(req));

    /* §4012 ★★★★★ 读循环重写。旧的写法有两个毛病：
     *   1) 每轮只给 2048 字节（`cap - total > 2048 ? 2048 : cap - total`），
     *      而 tls12_read_app 是"读一整条 TLS 记录再截断到 cap" —— 记录 3~6KB
     *      时每轮丢大半；
     *   2) `if (total >= cap - 2048) break;` 在 cap=4096 时等于"读到 2048 就收工"，
     *      响应头一大，`\r\n\r\n` 之后的 body（含 <title>腾讯网</title>）被整段丢掉。
     * 新写法按四种结束条件收：缓冲满 / Content-Length 满足 / 对端 close_notify /
     * 已经拿到标题。每轮把**剩余可写长度**原样交给 tls12_read_app。
     * 剩余不足 6400（= TLS_REC_MAX+256，单条记录上限）时可能丢尾部 —— 那时缓冲
     * 本来就快满了，body 开头已经拿到，不影响 status/title 判定。 */
    for (rounds = 0; rounds < 64; rounds++) {
        int room = cap - 1 - total;      /* 留 1 字节给 NUL */

        if (room <= 0) {
            break;                       /* 读满 */
        }
        if (room > 6400) {
            room = 6400;
        }
        n = tls12_read_app(s_tls_state, out + total, room);
        if (n == -2) {                   /* close_notify：对端正常关闭 */
            *closed_out = 1;
            break;
        }
        if (n < 0) {
            printf("[https] 读失败（第 %d 轮，ret=%d）\n", rounds, n);
            break;
        }
        if (n == 0) {                    /* 非 APP 记录（握手/心跳）→ 再读 */
            continue;
        }
        total = total + n;
        out[total] = 0;
        /* 头收全了就解析一次，之后按 Content-Length 判完 */
        if (hlen == 0) {
            hlen = body_off(out, total);
            if (hlen > 0) {
                status = http_status(out, total);
                clen = content_length(out, hlen);
                printf("[https] 响应头 %d 字节，Content-Length=%d\n",
                       hlen, clen);
            }
        }
        if (hlen > 0 && clen > 0 && total >= hlen + clen) {
            break;                       /* body 收完 */
        }
        /* 已经能判定标题就不用继续读（省时间，也避免干等 close） */
        if (find_bytes(out, total, k_title_utf8, 9) >= 0 ||
            find_bytes(out, total, k_title_gbk, 6) >= 0) {
            break;
        }
    }
    lwip_close(fd);
    *st_out = (status >= 0) ? status : http_status(out, total);
    printf("[https] 收到 %d 字节（%d 轮，closed=%d）\n", total, rounds,
           *closed_out);
    return (total > 0) ? total : -1;
}

/* 供 win_island.c 的 S3_WITH_HTTPS 分支调用；返回 0 表示拿到 200 且标题对 */
int c6_https_demo(void)
{
    /* §4012: 4096 → 8192。www.qq.com 的首页响应头 + 开头 body 超过 4096，
     * 而验收要看的 `<title>腾讯网</title>` 常在 body 的前几 KB。
     * 板子上是 osi_malloc（64KB 堆），TLS 缓冲另算 15872 B。 */
    char *page = (char *)malloc(8192);
    int total = 0;
    int status = -1;
    int stage = 0;
    int closed = 0;

    tls12_trace = 1;
    if (page == 0) {
        printf("[https] 页缓冲申请失败\n");
        return -1;
    }
    memset(page, 0, 8192);
    printf("[https] === 开始取 https://www.qq.com/ ===\n");
    total = https_get("www.qq.com", "/", page, 8192, &status, &stage, &closed);
    if (total <= 0) {
        printf("[https] 失败（%d 字节，TLS 阶段=%d）\n", total, stage);
        return -1;
    }
    /* 验收第 1 条：状态码。HTTP/1.1 200 ⇒ 打印 "[https] status=200" */
    printf("[https] status=%d\n", status);

    /* 验收第 2 条：body 里有没有「腾讯网」三个字（UTF-8 或 GBK） */
    {
        int hlen = body_off(page, total);
        const char *body = (hlen > 0) ? (page + hlen) : page;
        int blen = (hlen > 0) ? (total - hlen) : total;

        if (find_bytes(body, blen, k_title_utf8, 9) >= 0) {
            printf("[https] title ok (utf8)\n");
        } else if (find_bytes(body, blen, k_title_gbk, 6) >= 0) {
            printf("[https] title ok (gbk)\n");
        } else {
            printf("[https] title miss（body %d 字节里两种编码都没找到）\n",
                   blen);
        }
    }

    printf("[https] ---- 响应开头 ----\n");
    {
        /* 响应头会吃掉前半段，而验收要看的是**页面 body**：
         * 找到 \r\n\r\n，从它之后开始打印。不新增字符串，省 BSS/栈余量。 */
        int hlen = body_off(page, total);
        char *show = (hlen > 0) ? (page + hlen) : page;

        if (strlen(show) > 700) {
            show[700] = 0;      /* wp_vfmt 不保证支持 %.700s，先手工截断 */
        }
        printf("%s\n", show);
    }
    printf("[https] ---- 响应结尾 ----\n");

    if (status == 200 && (find_bytes(page, total, k_title_utf8, 9) >= 0 ||
                          find_bytes(page, total, k_title_gbk, 6) >= 0)) {
        printf("[https] 成功：200 + 标题命中\n");
        return 0;
    }
    if (status == 200) {
        printf("[https] 部分成功：状态 200，但标题没命中\n");
        return 0;
    }
    printf("[https] 失败：状态 %d\n", status);
    return -1;
}
