/*
 * wasm32-linux guest for AF_INET loopback datagram acceptance.
 *
 * This exercises the REAL musl socket wrappers (socket/bind/connect/sendto/
 * recvfrom/getsockname/getpeername/shutdown/fcntl/close), not a private shim.
 * Every assertion is on bytes and addresses that crossed the host's in-memory
 * UDP loopback, or on a real error returned by the host.  No host process is
 * spawned and no DNS/hosts table is involved.
 *
 * Every line printed on success is asserted verbatim by check-inet.mjs.
 */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static void wr(const char *s)
{
	size_t n = strlen(s);
	ssize_t ignored = write(1, s, n);
	(void)ignored;
}

static void ok(const char *tag)
{
	wr("[inet-test] ");
	wr(tag);
	wr(" ok\n");
}

static void fail(const char *tag)
{
	wr("[inet-test] FAIL: ");
	wr(tag);
	wr("\n");
}

static int fill(struct sockaddr_in *sa, unsigned short port)
{
	memset(sa, 0, sizeof *sa);
	sa->sin_family = AF_INET;
	sa->sin_port = htons(port);
	sa->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	return (int)sizeof *sa;
}

static int addr_ok(const struct sockaddr_in *sa, unsigned short port, socklen_t len)
{
	return len == (socklen_t)sizeof *sa &&
		sa->sin_family == AF_INET &&
		sa->sin_port == htons(port) &&
		sa->sin_addr.s_addr == htonl(INADDR_LOOPBACK);
}

#define CHECK(cond, tag) do { if (!(cond)) { fail(tag); return 1; } } while (0)

int main(void)
{
	struct sockaddr_in a4, b4, e4, from, peer, empty;
	struct pollfd pfd;
	socklen_t len;
	char buf[32];
	int a, b, c, d, e;

	CHECK(sizeof(struct sockaddr_in) == 16, "sockaddr_in layout");
	a = socket(AF_INET, SOCK_DGRAM, 0);
	b = socket(AF_INET, SOCK_DGRAM, 0);
	CHECK(a >= 0 && b >= 0, "socket");
	len = fill(&a4, 41001);
	CHECK(bind(a, (const struct sockaddr *)&a4, len) == 0, "bind A");
	len = fill(&b4, 41002);
	CHECK(bind(b, (const struct sockaddr *)&b4, len) == 0, "bind B");
	ok("socket+bind");

	len = sizeof from;
	CHECK(getsockname(a, (struct sockaddr *)&from, &len) == 0, "getsockname");
	CHECK(addr_ok(&from, 41001, len), "getsockname address");
	ok("getsockname");

	CHECK(sendto(a, "ping7", 5, 0, (const struct sockaddr *)&b4,
		sizeof b4) == 5, "sendto A->B");
	memset(&from, 0, sizeof from);
	len = sizeof from;
	CHECK(recvfrom(b, buf, sizeof buf, 0, (struct sockaddr *)&from, &len) == 5,
		"recvfrom B");
	CHECK(memcmp(buf, "ping7", 5) == 0, "forward bytes");
	CHECK(addr_ok(&from, 41001, len), "forward source address");
	ok("forward transfer");

	CHECK(connect(b, (const struct sockaddr *)&a4, sizeof a4) == 0, "connect B");
	len = sizeof peer;
	CHECK(getpeername(b, (struct sockaddr *)&peer, &len) == 0, "getpeername");
	CHECK(addr_ok(&peer, 41001, len), "peer address");
	ok("getpeername");

	CHECK(sendto(b, "pong9", 5, 0, NULL, 0) == 5, "connected send");
	memset(&from, 0, sizeof from);
	len = sizeof from;
	CHECK(recvfrom(a, buf, sizeof buf, 0, (struct sockaddr *)&from, &len) == 5,
		"recvfrom A");
	CHECK(memcmp(buf, "pong9", 5) == 0, "reverse bytes");
	CHECK(addr_ok(&from, 41002, len), "reverse source address");
	ok("reverse transfer");

	CHECK(write(b, "wr", 2) == 2, "connected write");
	CHECK(read(a, buf, sizeof buf) == 2 && memcmp(buf, "wr", 2) == 0,
		"connected read");
	ok("connected read/write");

	c = socket(AF_INET, SOCK_DGRAM, 0);
	CHECK(c >= 0, "socket C");
	errno = 0;
	CHECK(bind(c, (const struct sockaddr *)&a4, sizeof a4) == -1 &&
		errno == EADDRINUSE, "duplicate bind");
	close(c);
	ok("duplicate bind");

	d = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK, 0);
	CHECK(d >= 0, "socket D");
	errno = 0;
	CHECK(recvfrom(d, buf, sizeof buf, 0, NULL, NULL) == -1 && errno == EAGAIN,
		"empty nonblocking recvfrom");
	close(d);
	ok("nonblock EAGAIN");

	e = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK, 0);
	CHECK(e >= 0, "socket E");
	len = fill(&e4, 41003);
	CHECK(bind(e, (const struct sockaddr *)&e4, len) == 0, "bind E");
	pfd.fd = e;
	pfd.events = POLLIN;
	pfd.revents = 0;
	CHECK(poll(&pfd, 1, 0) == 0 && pfd.revents == 0, "idle not ready");
	CHECK(sendto(a, "rdy", 3, 0, (const struct sockaddr *)&e4,
		sizeof e4) == 3, "send to E");
	pfd.revents = 0;
	CHECK(poll(&pfd, 1, 0) == 1 && (pfd.revents & POLLIN) != 0, "POLLIN");
	CHECK(recvfrom(e, buf, sizeof buf, 0, NULL, NULL) == 3, "drain E");
	close(e);
	ok("ppoll readiness");

	errno = 0;
	CHECK(sendto(a, "x", 1, MSG_DONTWAIT, (const struct sockaddr *)&b4,
		sizeof b4) == -1 && errno == EOPNOTSUPP, "send flags");
	errno = 0;
	CHECK(recvfrom(b, buf, sizeof buf, MSG_PEEK, NULL, NULL) == -1 &&
		errno == EOPNOTSUPP, "recv flags");
	ok("unsupported flags");

	len = fill(&empty, 41999);
	errno = 0;
	CHECK(sendto(a, "x", 1, 0, (const struct sockaddr *)&empty, len) == -1 &&
		errno == ECONNREFUSED, "no receiver");
	ok("unbound dest refused");

	CHECK(shutdown(a, SHUT_WR) == 0, "shutdown WR");
	errno = 0;
	CHECK(sendto(a, "x", 1, 0, (const struct sockaddr *)&b4,
		sizeof b4) == -1 && errno == EPIPE, "EPIPE after SHUT_WR");
	CHECK(shutdown(b, SHUT_RD) == 0, "shutdown RD");
	CHECK(recvfrom(b, buf, sizeof buf, 0, NULL, NULL) == 0, "EOF after SHUT_RD");
	ok("shutdown EOF+EPIPE");

	errno = 0;
	CHECK(socket(AF_INET6, SOCK_DGRAM, 0) == -1 && errno == EAFNOSUPPORT,
		"unknown domain");
	errno = 0;
	CHECK(socket(AF_INET, SOCK_STREAM, 0) == -1 && errno == ESOCKTNOSUPPORT,
		"unsupported socket type");
	errno = 0;
	CHECK(setsockopt(b, SOL_SOCKET, SO_REUSEADDR, &(int){ 1 },
		sizeof(int)) == -1 && errno == EOPNOTSUPP, "unsupported option");
	ok("unsupported surfaces");

	close(a);
	close(b);
	wr("PASS: wasm-linux AF_INET loopback\n");
	return 0;
}
