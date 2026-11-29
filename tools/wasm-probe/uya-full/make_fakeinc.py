#!/usr/bin/env python3
"""Generate the tiny local header stubs used by the uya-full wasm probe.

All output goes into build/wasm-probe/uya-full/fakeinc/.  We deliberately do
NOT use any system/WASI headers: the Uya C99 backend emits its own typedefs
(int64_t, size_t, struct Stat, ...) and glibc headers collide with them.
"""
import sys
from pathlib import Path

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

FILES = {
    'stdio.h': r'''#ifndef UYA_WASM_STDIO_H
#define UYA_WASM_STDIO_H
typedef struct { int _x; } FILE;
extern FILE *stdin, *stdout, *stderr;
int printf(const char *, ...);
int fprintf(FILE *, const char *, ...);
int snprintf(char *, unsigned long, const char *, ...);
int sprintf(char *, const char *, ...);
int puts(const char *);
int fputs(const char *, FILE *);
int fputc(int, FILE *);
int putchar(int);
int scanf(const char *, ...);
int sscanf(const char *, const char *, ...);
int vsnprintf(char *, unsigned long, const char *, void *);
FILE *fopen(const char *, const char *);
int fclose(FILE *);
unsigned long fread(void *, unsigned long, unsigned long, FILE *);
unsigned long fwrite(const void *, unsigned long, unsigned long, FILE *);
int fflush(FILE *);
int perror(const char *);
#endif
''',
    'errno.h': r'''#ifndef UYA_WASM_ERRNO_H
#define UYA_WASM_ERRNO_H
extern int errno;
#define EPERM 1
#define ENOENT 2
#define ESRCH 3
#define EINTR 4
#define EIO 5
#define ENXIO 6
#define E2BIG 7
#define ENOEXEC 8
#define EBADF 9
#define ECHILD 10
#define EAGAIN 11
#define ENOMEM 12
#define EACCES 13
#define EFAULT 14
#define ENOTBLK 15
#define EBUSY 16
#define EEXIST 17
#define EXDEV 18
#define ENODEV 19
#define ENOTDIR 20
#define EISDIR 21
#define EINVAL 22
#define ENFILE 23
#define EMFILE 24
#define ENOTTY 25
#define ETXTBSY 26
#define EFBIG 27
#define ENOSPC 28
#define ESPIPE 29
#define EROFS 30
#define EMLINK 31
#define EPIPE 32
#define EDOM 33
#define ERANGE 34
#define EDEADLK 35
#define ENAMETOOLONG 36
#define ENOLCK 37
#define ENOSYS 38
#define ENOTEMPTY 39
#define ELOOP 40
#define ENOMSG 42
#define EIDRM 43
#define ECHRNG 44
#define EL2NSYNC 45
#define EL3HLT 46
#define EL3RST 47
#define ELNRNG 48
#define EUNATCH 49
#define ENOCSI 50
#define EL2HLT 51
#define EBADE 52
#define EBADR 53
#define EXFULL 54
#define ENOANO 55
#define EBADRQC 56
#define EBADSLT 57
#define EBFONT 59
#define ENOSTR 60
#define ENODATA 61
#define ETIME 62
#define ENOSR 63
#define ENONET 64
#define ENOPKG 65
#define EREMOTE 66
#define ENOLINK 67
#define EADV 68
#define ESRMNT 69
#define ECOMM 70
#define EPROTO 71
#define EMULTIHOP 72
#define EDOTDOT 73
#define EBADMSG 74
#define EOVERFLOW 75
#define ENOTUNIQ 76
#define EBADFD 77
#define EREMCHG 78
#define ELIBACC 79
#define ELIBBAD 80
#define ELIBSCN 81
#define ELIBMAX 82
#define ELIBEXEC 83
#define EILSEQ 84
#define ERESTART 85
#define ESTRPIPE 86
#define EUSERS 87
#define ENOTSOCK 88
#define EDESTADDRREQ 89
#define EMSGSIZE 90
#define EPROTOTYPE 91
#define ENOPROTOOPT 92
#define EPROTONOSUPPORT 93
#define ESOCKTNOSUPPORT 94
#define EOPNOTSUPP 95
#define ENOTSUP 95
#define EPFNOSUPPORT 96
#define EAFNOSUPPORT 97
#define EADDRINUSE 98
#define EADDRNOTAVAIL 99
#define ENETDOWN 100
#define ENETUNREACH 101
#define ENETRESET 102
#define ECONNABORTED 103
#define ECONNRESET 104
#define ENOBUFS 105
#define EISCONN 106
#define ENOTCONN 107
#define ESHUTDOWN 108
#define ETOOMANYREFS 109
#define ETIMEDOUT 110
#define ECONNREFUSED 111
#define EHOSTDOWN 112
#define EHOSTUNREACH 113
#define EALREADY 114
#define EINPROGRESS 115
#define ESTALE 116
#define EUCLEAN 117
#define ENOTNAM 118
#define ENAVAIL 119
#define EISNAM 120
#define EREMOTEIO 121
#define EDQUOT 122
#define ENOMEDIUM 123
#define EMEDIUMTYPE 124
#define ECANCELED 125
#define ENOKEY 126
#define EKEYEXPIRED 127
#define EKEYREVOKED 128
#define EKEYREJECTED 129
#define EOWNERDEAD 130
#define ENOTRECOVERABLE 131
#define EHWPOISON 133
#define EWOULDBLOCK EAGAIN
#endif
''',
    'math.h': r'''#ifndef UYA_WASM_MATH_H
#define UYA_WASM_MATH_H
#define NAN (0.0/0.0)
#define INFINITY (1.0/0.0)
#define M_PI 3.14159265358979323846
#define M_E 2.7182818284590452354
#define M_LN2 0.69314718055994530942
#define M_SQRT2 1.41421356237309504880
double sqrt(double), floor(double), ceil(double), fabs(double), pow(double,double), fmod(double,double);
double sin(double), cos(double), tan(double), asin(double), acos(double), atan(double), atan2(double,double);
double log(double), log10(double), exp(double), trunc(double), round(double), fma(double,double,double);
double copysign(double,double), scalbn(double,int), ldexp(double,int), frexp(double,int*), modf(double,double*);
double hypot(double,double), fmin(double,double), fmax(double,double), fdim(double,double);
double sinh(double), cosh(double), tanh(double), asinh(double), acosh(double), atanh(double);
float sqrtf(float), floorf(float), ceilf(float), fabsf(float), powf(float,float), fmodf(float,float);
float sinf(float), cosf(float), tanf(float), logf(float), expf(float);
int isnan(double), isinf(double), isfinite(double), signbit(double);
#endif
''',
    'string.h': r'''#ifndef UYA_WASM_STRING_H
#define UYA_WASM_STRING_H
void *memcpy(void *, const void *, unsigned long);
void *memmove(void *, const void *, unsigned long);
void *memset(void *, int, unsigned long);
int memcmp(const void *, const void *, unsigned long);
void *memchr(const void *, int, unsigned long);
unsigned long strlen(const char *);
char *strcpy(char *, const char *);
char *strncpy(char *, const char *, unsigned long);
char *strcat(char *, const char *);
char *strncat(char *, const char *, unsigned long);
int strcmp(const char *, const char *);
int strncmp(const char *, const char *, unsigned long);
char *strchr(const char *, int);
char *strrchr(const char *, int);
char *strstr(const char *, const char *);
char *strerror(int);
char *strtok(char *, const char *);
unsigned long strcspn(const char *, const char *);
unsigned long strspn(const char *, const char *);
long strtol(const char *, char **, int);
unsigned long strtoul(const char *, char **, int);
double strtod(const char *, char **);
#endif
''',
    'stdlib.h': r'''#ifndef UYA_WASM_STDLIB_H
#define UYA_WASM_STDLIB_H
void *malloc(unsigned long);
void *calloc(unsigned long, unsigned long);
void *realloc(void *, unsigned long);
void free(void *);
void exit(int);
void _exit(int);
void abort(void);
int atexit(void (*)(void));
int abs(int);
long labs(long);
long strtol(const char *, char **, int);
unsigned long strtoul(const char *, char **, int);
int atoi(const char *);
long atol(const char *);
double atof(const char *);
char *getenv(const char *);
int setenv(const char *, const char *, int);
int unsetenv(const char *);
void qsort(void *, unsigned long, unsigned long, int (*)(const void *, const void *));
void *bsearch(const void *, const void *, unsigned long, unsigned long, int (*)(const void *, const void *));
#endif
''',
    'time.h': r'''#ifndef UYA_WASM_TIME_H
#define UYA_WASM_TIME_H
typedef long time_t;
struct timespec { time_t tv_sec; long tv_nsec; };
time_t time(time_t *);
int nanosleep(const struct timespec *, struct timespec *);
int clock_gettime(int, struct timespec *);
double difftime(time_t, time_t);
#endif
''',
    'sys/stat.h': r'''#ifndef UYA_WASM_SYS_STAT_H
#define UYA_WASM_SYS_STAT_H
#define S_IFMT 0170000
#define S_IFDIR 0040000
#define S_IFREG 0100000
#define S_IFLNK 0120000
#define S_IFCHR 0020000
#define S_IFBLK 0060000
#define S_IFIFO 0010000
#define S_IFSOCK 0140000
#define S_IRWXU 0700
#define S_IRUSR 0400
#define S_IWUSR 0200
#define S_IXUSR 0100
#define S_IRWXG 0070
#define S_IRGRP 0040
#define S_IWGRP 0020
#define S_IXGRP 0010
#define S_IRWXO 0007
#define S_IROTH 0004
#define S_IWOTH 0002
#define S_IXOTH 0001
struct stat {
    unsigned long st_dev;
    unsigned long st_ino;
    unsigned long st_nlink;
    unsigned int st_mode;
    unsigned int st_uid;
    unsigned int st_gid;
    unsigned long st_rdev;
    long st_size;
    unsigned long st_blksize;
    unsigned long st_blocks;
    long st_atime;
    long st_mtime;
    long st_ctime;
};
int stat(const char *, struct stat *);
int fstat(int, struct stat *);
int lstat(const char *, struct stat *);
int chmod(const char *, unsigned int);
int mkdir(const char *, unsigned int);
#endif
''',
    'sys/types.h': r'''#ifndef UYA_WASM_SYS_TYPES_H
#define UYA_WASM_SYS_TYPES_H
typedef long off_t;
typedef unsigned long size_t;
typedef long time_t;
typedef int pid_t;
typedef unsigned int mode_t;
#endif
''',
    'sys/time.h': r'''#ifndef UYA_WASM_SYS_TIME_H
#define UYA_WASM_SYS_TIME_H
typedef long time_t;
struct timeval { long tv_sec; long tv_usec; };
struct timezone { int tz_minuteswest; int tz_dsttime; };
int gettimeofday(struct timeval *, struct timezone *);
int settimeofday(const struct timeval *, const struct timezone *);
#endif
''',
    'unistd.h': r'''#ifndef UYA_WASM_UNISTD_H
#define UYA_WASM_UNISTD_H
int access(const char *, int);
int close(int);
int dup(int);
int dup2(int, int);
int execve(const char *, char *const *, char *const *);
int fork(void);
int getcwd(char *, unsigned long);
int getpid(void);
int getppid(void);
int isatty(int);
long lseek(int, long, int);
int pipe(int *);
int read(int, void *, unsigned long);
int write(int, const void *, unsigned long);
int setsid(void);
unsigned int sleep(unsigned int);
int unlink(const char *);
int chdir(const char *);
#endif
''',
    'signal.h': r'''#ifndef UYA_WASM_SIGNAL_H
#define UYA_WASM_SIGNAL_H
struct SigxAction;
int sigaction(int, const struct SigxAction *, struct SigxAction *);
int kill(int, int);
int raise(int);
#define SIGINT 2
#define SIGTERM 15
#define SIGKILL 9
#define SIGPIPE 13
#define SIGCHLD 17
#endif
''',
    'setjmp.h': r'''#ifndef UYA_WASM_SETJMP_H
#define UYA_WASM_SETJMP_H
typedef int jmp_buf[64];
int setjmp(jmp_buf);
void longjmp(jmp_buf, int);
#endif
''',
    # Generated C declares `struct DIR` / `struct Dirent` itself; do NOT add
    # a `DIR` typedef or prototypes here (that caused conflicting types).
    'dirent.h': '#ifndef UYA_WASM_DIRENT_H\n#define UYA_WASM_DIRENT_H\n#endif\n',
    'sys/socket.h': r'''#ifndef UYA_WASM_SYS_SOCKET_H
#define UYA_WASM_SYS_SOCKET_H
struct sockaddr { unsigned short sa_family; char sa_data[14]; };
int socket(int, int, int);
int bind(int, const struct sockaddr *, unsigned int);
int connect(int, const struct sockaddr *, unsigned int);
int listen(int, int);
int accept(int, struct sockaddr *, unsigned int *);
int shutdown(int, int);
int getsockopt(int, int, int, void *, unsigned int *);
int setsockopt(int, int, int, const void *, unsigned int);
int getsockname(int, struct sockaddr *, unsigned int *);
int getpeername(int, struct sockaddr *, unsigned int *);
long send(int, const void *, unsigned long, int);
long recv(int, void *, unsigned long, int);
long sendto(int, const void *, unsigned long, int, const struct sockaddr *, unsigned int);
long recvfrom(int, void *, unsigned long, int, struct sockaddr *, unsigned int *);
#endif
''',
    'poll.h': r'''#ifndef UYA_WASM_POLL_H
#define UYA_WASM_POLL_H
struct pollfd { int fd; short events; short revents; };
int poll(struct pollfd *, unsigned long, int);
#endif
''',
    'sys/uio.h': r'''#ifndef UYA_WASM_SYS_UIO_H
#define UYA_WASM_SYS_UIO_H
struct iovec { void *iov_base; unsigned long iov_len; };
long writev(int, const struct iovec *, int);
long readv(int, const struct iovec *, int);
#endif
''',
    'sys/mman.h': r'''#ifndef UYA_WASM_SYS_MMAN_H
#define UYA_WASM_SYS_MMAN_H
#define PROT_READ 1
#define PROT_WRITE 2
#define MAP_PRIVATE 2
#define MAP_ANONYMOUS 32
void *mmap(void *, unsigned long, int, int, int, long);
int munmap(void *, unsigned long);
int mprotect(void *, unsigned long, int);
#endif
''',
    'fcntl.h': r'''#ifndef UYA_WASM_FCNTL_H
#define UYA_WASM_FCNTL_H
#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_CREAT 64
#define O_TRUNC 512
#define O_APPEND 1024
#define O_NONBLOCK 2048
#define F_GETFL 3
#define F_SETFL 4
int fcntl(int, int, ...);
int open(const char *, int, ...);
#endif
''',
    'pthread.h': '#ifndef UYA_WASM_PTHREAD_H\n#define UYA_WASM_PTHREAD_H\n#endif\n',
}

# These headers are emitted by the C99 backend under UYA_TARGET_WINDOWS, but
# the generated Windows host bridge is elided; empty stubs keep any residual
# include harmless.
for name in ('io.h', 'direct.h', 'process.h', 'winsock2.h', 'ws2tcpip.h',
             'windows.h', 'netinet/in.h', 'arpa/inet.h', 'netdb.h',
             'sys/ioctl.h', 'termios.h', 'sys/select.h', 'unistd_s.h'):
    guard = 'UYA_WASM_' + name.replace('.', '_').replace('/', '_').upper()
    FILES.setdefault(name, f'#ifndef {guard}\n#define {guard}\n#endif\n')

for name, body in FILES.items():
    path = out / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body)

# Copy the agent's own prototype header (read-only source) into our build tree.
proto = Path('/home/winger/uya-agent/src/cshim/uya_agent_libc_protos.h')
if proto.exists():
    (out.parent / 'agent_libc_protos.h').write_text(proto.read_text())

print(f'make_fakeinc: wrote {len(FILES)} headers to {out}')
